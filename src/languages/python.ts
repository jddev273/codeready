// Python adapter (tree-sitter-python 0.20.x).
import { LangAdapter, RawFunction, SyntaxNode, SyntaxTree, nodeText, ancestor, hasIntentComment, hasExplicitNoopComment, inferredName, ParamInfo, DeclaredName, ExportedType, walkBody, prevSiblingIsComment, insideGuardIf } from "./adapter";

export const PYTHON_WASM = "tree-sitter-python.wasm";
export const PYTHON_EXTENSIONS = [".py"];

const FUNCTION_KINDS = ["function_definition", "lambda"];
const FLOW_BREAKS = new Set([
  "if_statement",
  "for_statement",
  "while_statement",
  "except_clause",
  "for_in_clause", // comprehensions
  "if_clause", // comprehension filters
]);
const FLAT_BREAKS = new Set(["elif_clause", "else_clause"]);

function isParamNode(n: SyntaxNode): boolean {
  // NOTE: the grammar names splats *_splat_pattern (verified 2026-10-11
  // against the bundled wasm) — the older *_splat_parameter spelling never
  // matches and would silently drop *args/**kwargs from param counts.
  return [
    "identifier",
    "typed_parameter",
    "default_parameter",
    "typed_default_parameter",
    "list_splat_pattern",
    "dictionary_splat_pattern",
  ].includes(n.type);
}

function isPyBoolDefaultOrType(k: SyntaxNode): boolean {
  const kt = nodeText(k);
  return kt === "True" || kt === "False" || (k.type === "type" && kt === "bool");
}

/** Detail for one parameter node; null when it has no assessable name. */
function pyParamDetail(param: SyntaxNode): ParamInfo | null {
  if (param.type === "identifier") {
    return { name: nodeText(param), node: param as SyntaxNode, booleanFlag: false };
  }
  const kids = param.namedChildren as SyntaxNode[];
  const nameNode = kids.find((k) => k.type === "identifier");
  if (!nameNode) return null;
  const booleanFlag = kids.some((k) => k !== nameNode && isPyBoolDefaultOrType(k));
  return { name: nodeText(nameNode), node: nameNode as SyntaxNode, booleanFlag };
}

/** True when the parameter is the method's own self/cls (mirrors paramsOf). */
function isPySelfParam(fn: RawFunction, text: string, seen: number): boolean {
  return (
    seen === 0 &&
    fn.kind === "method" &&
    (text === "self" ||
      text === "cls" ||
      text.startsWith("self:") ||
      text.startsWith("cls:"))
  );
}

function pySingleStmtStub(s: SyntaxNode): { stub: boolean; detail: string } {
  if (s.type === "pass_statement") return { stub: true, detail: "pass-only body" };
  if (s.type === "raise_statement" && /NotImplementedError/.test(nodeText(s))) {
    return { stub: true, detail: "raises NotImplementedError" };
  }
  if (s.type === "expression_statement" && s.namedChildren.length > 0) {
    const inner = (s.namedChildren[0] as SyntaxNode).type;
    if (inner === "ellipsis") return { stub: true, detail: "... body" };
    if (inner === "string") return { stub: true, detail: "docstring-only body" };
  }
  return { stub: false, detail: "" };
}

interface PyScope {
  inClass: boolean;
  decorators: string[];
  classPub: boolean;
}

function pyDecoratorNames(dec: SyntaxNode): string[] {
  const names: string[] = [];
  for (const d of dec.namedChildren as SyntaxNode[]) {
    if (d.type !== "decorator") continue;
    const first = (d.namedChildren as SyntaxNode[])[0];
    if (!first) continue;
    const t = nodeText(first);
    names.push(t.split("(")[0].split(".").pop() ?? t);
  }
  return names;
}

function pyBuildFn(child: SyntaxNode, scope: PyScope): RawFunction {
  const nameNode = child.childForFieldName("name");
  const name = nameNode ? nodeText(nameNode) : "<anonymous>";
  const exported = scope.inClass
    ? !name.startsWith("_") && scope.classPub
    : scope.decorators.length > 0 || !name.startsWith("_");
  return {
    node: child,
    name,
    kind: scope.inClass ? "method" : "function",
    exported,
    decorators: scope.decorators,
  };
}

function pyNextScope(child: SyntaxNode, scope: PyScope): PyScope {
  if (child.type === "decorated_definition") {
    return { ...scope, decorators: pyDecoratorNames(child) };
  }
  if (child.type === "class_definition") {
    const cn = child.childForFieldName("name");
    return { inClass: true, decorators: scope.decorators, classPub: scope.classPub && (!cn || !nodeText(cn).startsWith("_")) };
  }
  return scope;
}

export const pythonAdapter: LangAdapter = {
  id: "python",
  functionKinds: FUNCTION_KINDS,
  skipPoorName: true,

  discover(tree: SyntaxTree): RawFunction[] {
    const out: RawFunction[] = [];
    const visit = (node: SyntaxNode, scope: PyScope) => {
      for (const child of node.namedChildren as SyntaxNode[]) {
        if (child.type === "function_definition") {
          out.push(pyBuildFn(child, scope));
          visit(child, { inClass: false, decorators: [], classPub: true });
        } else if (child.type === "lambda") {
          out.push({ node: child, name: inferredName(child), kind: "lambda", exported: false, decorators: [] });
        } else {
          visit(child, pyNextScope(child, scope));
        }
      }
    };
    visit(tree.rootNode, { inClass: false, decorators: [], classPub: true });
    return out;
  },

  paramsOf(fn: RawFunction): number {
    const params = fn.node.childForFieldName("parameters");
    if (!params) return 0;
    let count = 0;
    for (const c of params.namedChildren as SyntaxNode[]) {
      if (!isParamNode(c)) continue;
      const t = nodeText(c);
      if (t === "/" || t === "*" || isPySelfParam(fn, t, count)) continue;
      count++;
    }
    return count;
  },

  /** Per-parameter detail for many-params / flag-argument checks. */
  paramInfo(fn: RawFunction): ParamInfo[] {
    const params = fn.node.childForFieldName("parameters");
    if (!params) return [];
    const out: ParamInfo[] = [];
    for (const c of params.namedChildren as SyntaxNode[]) {
      if (!isParamNode(c)) continue;
      const text = nodeText(c);
      if (text === "/" || text === "*" || isPySelfParam(fn, text, out.length)) continue;
      const detail = pyParamDetail(c);
      if (detail) out.push(detail);
    }
    return out;
  },

  /** Plain `x = ...` targets; attribute/tuple targets are skipped. */
  localNames(fn: RawFunction): DeclaredName[] {
    const out: DeclaredName[] = [];
    walkBody(this, fn, (node) => {
      // plain `x = ...` assignments; attribute/tuple targets are skipped
      if (node.type !== "assignment") return;
      const left = (node.namedChildren as SyntaxNode[])[0];
      if (left && left.type === "identifier")
        out.push({ name: nodeText(left), node: left as SyntaxNode });
    });
    return out;
  },

  bodyOf(fn: RawFunction): SyntaxNode | null {
    if (fn.kind === "lambda") return null;
    return fn.node.childForFieldName("body") ?? null;
  },

  /** Public class definitions (no leading underscore). */
  exportedTypes(tree: SyntaxTree): ExportedType[] {
    const out: ExportedType[] = [];
    const rec = (node: SyntaxNode): void => {
      for (const c of node.namedChildren as SyntaxNode[]) {
        const nameNode = c.type === "class_definition" ? c.childForFieldName("name") : null;
        const name = nameNode ? nodeText(nameNode) : "";
        if (name && !name.startsWith("_")) out.push({ name, node: c, kind: "class" });
        rec(c);
      }
    };
    rec(tree.rootNode);
    return out;
  },

  /** Leading `#` comment or a docstring as the first statement. */
  hasDocComment(node: SyntaxNode): boolean {
    // doc comments sit above decorators
    let cur: SyntaxNode = node;
    let parent = cur.parent as SyntaxNode | null;
    while (parent && parent.type === "decorated_definition") {
      cur = parent;
      parent = cur.parent as SyntaxNode | null;
    }
    if (prevSiblingIsComment(cur)) return true;
    // or a docstring as the first statement
    const body = node.childForFieldName("body");
    const first = (body?.namedChildren as SyntaxNode[] | undefined)?.[0];
    if (first && first.type === "expression_statement") {
      const expr = (first.namedChildren as SyntaxNode[])[0];
      if (expr && expr.type === "string") return true;
    }
    return false;
  },

  displayName(fn: RawFunction): string {
    return fn.name;
  },

  // --- complexity ---
  isFlowBreak(node: SyntaxNode): boolean {
    return FLOW_BREAKS.has(node.type);
  },
  isFlatBreak(node: SyntaxNode): boolean {
    return FLAT_BREAKS.has(node.type);
  },
  isBoolChain(node: SyntaxNode): boolean {
    return node.type === "boolean_operator";
  },
  boolOps(node: SyntaxNode): string[] {
    // boolean_operator is binary: flatten left spine
    const ops: string[] = [];
    let cur: SyntaxNode | null = node;
    while (cur && cur.type === "boolean_operator") {
      const opNode = cur.childForFieldName("operator");
      if (opNode) ops.unshift(nodeText(opNode).trim());
      const children = cur.namedChildren as SyntaxNode[];
      cur = children[0] && children[0].type === "boolean_operator" ? children[0] : null;
    }
    return ops;
  },
  extraCyclomatic(node: SyntaxNode): number {
    if (node.type === "conditional_expression") return 1;
    if (node.type === "case_clause") return 1; // match/case, if grammar has it
    return 0;
  },
  isReturn(node: SyntaxNode): boolean {
    return node.type === "return_statement";
  },
  callKinds: ["call"],
  callName(call: SyntaxNode): string | null {
    const fn = call.childForFieldName("function");
    if (!fn) return null;
    if (fn.type === "identifier") return nodeText(fn);
    if (fn.type === "attribute") {
      const prop = fn.childForFieldName("attribute");
      return prop ? nodeText(prop) : null;
    }
    return null;
  },

  // --- completeness ---
  isStubBody(fn: RawFunction): { stub: boolean; detail: string } {
    const body = this.bodyOf(fn);
    if (!body || fn.decorators.some((name) => name === "abstractmethod" || name === "overload") || hasExplicitNoopComment(fn.node)) {
      return { stub: false, detail: "" };
    }
    const stmts = (body.namedChildren as SyntaxNode[]).filter((s) => s.type !== "comment");
    if (stmts.length === 0) return { stub: true, detail: "empty body" };
    return stmts.length === 1 ? pySingleStmtStub(stmts[0]) : { stub: false, detail: "" };
  },

  // except_group_clause is 3.11's `except*` — same empty-body rule applies.
  catchKinds: ["except_clause", "except_group_clause"],
  isEmptyCatch(node: SyntaxNode): boolean {
    // tree-sitter-python 0.20.x: the block has no field name on except_clause
    const body =
      node.childForFieldName("body") ??
      (node.namedChildren as SyntaxNode[]).find((c) => c.type === "block") ??
      null;
    if (!body) return true;
    if (hasIntentComment(node)) return false;
    const stmts = ((body as SyntaxNode).namedChildren as SyntaxNode[]).filter(
      (s) => s.type !== "comment"
    );
    return (
      stmts.length === 0 ||
      (stmts.length === 1 && (stmts[0] as SyntaxNode).type === "pass_statement")
    );
  },

  returnKinds: ["return_statement"],
  isPlaceholderReturn(node: SyntaxNode): boolean {
    if (node.namedChildCount === 0) return false;
    const t = nodeText(node.namedChildren[0] as SyntaxNode).trim();
    if (t !== "{}" && t !== "[]") return false;
    // Exempt guard-clause early returns and exception fallback branches.
    return !insideGuardIf(node, FUNCTION_KINDS);
  },

  // --- smells ---
  numberKinds: ["integer", "float"],
  numberValue(node: SyntaxNode): number | null {
    const t = nodeText(node).replace(/_/g, "");
    const v = Number(t);
    return Number.isFinite(v) ? v : null;
  },
  isNamedConstant(node: SyntaxNode): boolean {
    // assignment to an UPPER_SNAKE target:  MAX_RETRIES = 5
    const assign = ancestor(
      node,
      (n) => n.type === "assignment" || n.type === "annotated_assignment"
    );
    if (!assign) return false;
    const left = assign.childForFieldName("left");
    if (!left) return false;
    const t = nodeText(left);
    return /^[A-Z][A-Z0-9_]*$/.test(t);
  },
  blockKinds: ["block"],
  jumpKinds: ["return_statement", "raise_statement", "break_statement", "continue_statement"],
  commentKind: "comment",
  identifierKinds: ["identifier"],
  attributeKind: "attribute",
};
