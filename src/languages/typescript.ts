// TypeScript/JavaScript adapter (tree-sitter-typescript / tree-sitter-javascript 0.20.x).
import { LangAdapter, RawFunction, SyntaxNode, SyntaxTree, nodeId, nodeText, ancestor, hasIntentComment, hasExplicitNoopComment, inferredName, ParamInfo, DeclaredName, ExportedType, walkBody, prevSiblingIsComment, insideGuardIf } from "./adapter";

export const TYPESCRIPT_WASM = "tree-sitter-typescript.wasm";
// The adapter also serves JavaScript (parsers.ts maps .js/.jsx/.mjs/.cjs to it).
export const TYPESCRIPT_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

const FUNCTION_KINDS = [
  "function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
  "generator_function_declaration",
];
const FLOW_BREAKS = new Set([
  "if_statement",
  "for_statement",
  "for_in_statement",
  "while_statement",
  "do_statement",
  "catch_clause",
  "switch_statement",
  // switch_case handled explicitly in complexity.ts (flat at switch level)
]);

function hasExportModifier(node: SyntaxNode): boolean {
  let cur: SyntaxNode | null = node.parent;
  while (cur) {
    if (cur.type === "export_statement") return true;
    // stop at program/statement boundaries that aren't exports
    if (cur.type === "program") return false;
    cur = cur.parent;
  }
  return false;
}

/** The operator text of a binary_expression, or "". */
function binOp(n: SyntaxNode): string {
  for (const c of n.children as SyntaxNode[]) {
    if (!c.isNamed()) {
      const t = (c.text as string).trim();
      if (["&&", "||", "??"].includes(t)) return t;
    }
  }
  return "";
}

function isBoolExpr(n: SyntaxNode): boolean {
  return n.type === "binary_expression" && ["&&", "||", "??"].includes(binOp(n));
}

function decoratorTargetName(s: SyntaxNode): string | null {
  if (s.type !== "decorator") return null;
  const first = (s.namedChildren as SyntaxNode[])[0];
  if (!first) return null;
  const target = first.type === "call_expression" ? (first.namedChildren as SyntaxNode[])[0] : first;
  if (!target) return null;
  const text = nodeText(target);
  return text.split("(")[0].split(".").pop() ?? text;
}

/** Decorator names for a declaration, e.g. ["Test"] for @Test(). */
function tsDecoratorNames(node: SyntaxNode): string[] {
  const parent = node.parent as SyntaxNode | null;
  if (!parent) return [];
  const sibs = parent.namedChildren as SyntaxNode[];
  const idx = sibs.findIndex((s) => nodeId(s) === nodeId(node));
  const names: string[] = [];
  for (let i = idx - 1; i >= 0; i--) {
    const s = sibs[i] as SyntaxNode;
    if (s.type === "comment") continue;
    const name = decoratorTargetName(s);
    if (!name) break;
    names.unshift(name);
  }
  return names;
}

/** Class members are public unless marked private/protected or #private. */
function isPublicMember(node: SyntaxNode): boolean {
  const kids = node.namedChildren as SyntaxNode[];
  const privChild = kids.some(
    (c) =>
      c.type === "private_property_identifier" ||
      (c.type === "accessibility_modifier" && /^(private|protected)$/.test(nodeText(c)))
  );
  if (privChild) return false;
  const name = node.childForFieldName("name");
  return !(name && name.type === "private_property_identifier");
}

/** True when the parameter is boolean-typed or defaults to true/false. */
function isTsBooleanParam(kids: SyntaxNode[]): boolean {
  for (const k of kids) {
    // type_annotation text carries the colon (": boolean"); require an exact
    // match so predicate callbacks ("=> boolean") don't false-positive
    if (k.type === "type_annotation") {
      const annText = nodeText(k).replace(/^:\s*/, "").trim();
      if (annText === "boolean") return true;
    }
    if (k.type === "true" || k.type === "false") return true;
  }
  return false;
}

/**
 * True for an explicit `this: Foo` receiver parameter: it declares the
 * calling context, not an argument — it must not count toward many_params
 * (the TS analogue of Python's self-skip). Shape: required_parameter whose
 * children include the anonymous `this` token; it has no name field.
 */
function isThisParam(param: SyntaxNode): boolean {
  return (param.children as SyntaxNode[]).some((c) => c.type === "this");
}

/** Detail for one parameter node; null when it has no assessable name. */
function tsParamDetail(param: SyntaxNode): ParamInfo | null {
  // `this` and destructured patterns have no assessable name — skip, can't
  // assess honestly
  if (isThisParam(param)) return null;
  const kids = param.namedChildren as SyntaxNode[];
  const nameNode =
    param.childForFieldName("name") ?? kids.find((k) => k.type === "identifier");
  if (!nameNode || nameNode.type !== "identifier") return null;
  return {
    name: nodeText(nameNode),
    node: nameNode as SyntaxNode,
    booleanFlag: isTsBooleanParam(kids),
  };
}

/**
 * Single-identifier arrow params (`x => x`): no formal_parameters node —
 * the parameter is a bare identifier child alongside the body. Mirrors the
 * C# adapter's inferred-lambda-param handling.
 */
function arrowInferredParam(fn: RawFunction): ParamInfo | null {
  if (fn.node.type !== "arrow_function") return null;
  if (fn.node.childForFieldName("parameters")) return null;
  const body = fn.node.childForFieldName("body") as SyntaxNode | null;
  const bodyId = body ? nodeId(body) : -1;
  const param = (fn.node.namedChildren as SyntaxNode[]).find(
    (c) => c.type === "identifier" && nodeId(c) !== bodyId
  );
  if (!param) return null;
  return {
    name: nodeText(param),
    node: param as SyntaxNode,
    booleanFlag: false,
  };
}

function paramCount(params: SyntaxNode | null): number {
  if (!params) return 0;
  let count = 0;
  for (const c of params.namedChildren as SyntaxNode[]) {
    if (isThisParam(c)) continue; // receiver, not an argument
    if (
      ["required_parameter", "optional_parameter", "rest_parameter"].includes(c.type)
    )
      count++;
    else if (c.type === "assignment_pattern") count++;
  }
  return count;
}

interface TsScope {
  inClass: boolean;
  inObject: boolean;
  classPub: boolean;
}

function tsBuildFn(child: SyntaxNode, scope: TsScope): RawFunction {
  const nameNode = child.childForFieldName("name");
  const name = nameNode ? nodeText(nameNode) : inferredName(child);
  const isMethod = scope.inClass || child.type === "method_definition";
  const kind: RawFunction["kind"] = isMethod
    ? "method"
    : child.type === "arrow_function"
      ? "arrow"
      : "function";
  const exported = isMethod
    ? !scope.inObject && isPublicMember(child) && scope.classPub
    : hasExportModifier(child);
  return { node: child, name, kind, exported, decorators: tsDecoratorNames(child) };
}

function isTsClassNode(t: string): boolean {
  return t === "class_declaration" || t === "abstract_class_declaration" || t === "class";
}

function tsNextScope(child: SyntaxNode, scope: TsScope): TsScope {
  if (isTsClassNode(child.type)) {
    return { inClass: true, inObject: false, classPub: scope.classPub && hasExportModifier(child) };
  }
  return { ...scope, inObject: scope.inObject || child.type === "object" };
}

export const typescriptAdapter: LangAdapter = {
  id: "typescript",
  functionKinds: FUNCTION_KINDS,
  skipPoorName: true,

  discover(tree: SyntaxTree): RawFunction[] {
    const out: RawFunction[] = [];
    const visit = (node: SyntaxNode, scope: TsScope) => {
      for (const child of node.namedChildren as SyntaxNode[]) {
        if (FUNCTION_KINDS.includes(child.type)) {
          out.push(tsBuildFn(child, scope));
          visit(child, { inClass: false, inObject: false, classPub: true });
        } else {
          visit(child, tsNextScope(child, scope));
        }
      }
    };
    visit(tree.rootNode, { inClass: false, inObject: false, classPub: true });
    return out;
  },

  paramsOf(fn: RawFunction): number {
    const inferred = arrowInferredParam(fn);
    if (inferred) return 1;
    return paramCount(fn.node.childForFieldName("parameters"));
  },

  /** Per-parameter detail for many-params / flag-argument checks. */
  paramInfo(fn: RawFunction): ParamInfo[] {
    const inferred = arrowInferredParam(fn);
    if (inferred) return [inferred];
    const out: ParamInfo[] = [];
    const params = fn.node.childForFieldName("parameters");
    if (!params) return out;
    for (const c of params.namedChildren as SyntaxNode[]) {
      if (
        !["required_parameter", "optional_parameter", "rest_parameter"].includes(
          c.type
        )
      )
        continue;
      const detail = tsParamDetail(c);
      if (detail) out.push(detail);
    }
    return out;
  },

  /** Local variable_declarator names, never descending into nested functions. */
  localNames(fn: RawFunction): DeclaredName[] {
    const out: DeclaredName[] = [];
    walkBody(this, fn, (node) => {
      if (node.type !== "variable_declarator") return;
      const name = node.childForFieldName("name");
      if (name && name.type === "identifier")
        out.push({ name: nodeText(name), node: name as SyntaxNode });
    });
    return out;
  },

  bodyOf(fn: RawFunction): SyntaxNode | null {
    return fn.node.childForFieldName("body") ?? null;
  },

  /** Exported classes, interfaces, types and enums. */
  exportedTypes(tree: SyntaxTree): ExportedType[] {
    const out: ExportedType[] = [];
    const kinds: Record<string, string> = {
      class_declaration: "class",
      abstract_class_declaration: "class",
      interface_declaration: "interface",
      type_alias_declaration: "type",
      enum_declaration: "enum",
    };
    const rec = (node: SyntaxNode): void => {
      const kind = kinds[node.type as string];
      if (kind && hasExportModifier(node)) {
        const nameNode = node.childForFieldName("name");
        if (nameNode) out.push({ name: nodeText(nameNode), node, kind });
      }
      for (const c of node.namedChildren as SyntaxNode[]) rec(c);
    };
    rec(tree.rootNode);
    return out;
  },

  /** Leading doc comment on a declaration (outside export_statement). */
  hasDocComment(node: SyntaxNode): boolean {
    // doc comments sit outside export_statement
    let cur: SyntaxNode = node;
    let parent = cur.parent as SyntaxNode | null;
    while (parent && parent.type === "export_statement") {
      cur = parent;
      parent = cur.parent as SyntaxNode | null;
    }
    return prevSiblingIsComment(cur);
  },

  displayName(fn: RawFunction): string {
    return fn.name;
  },

  // --- complexity ---
  // Note: else-if parses as else_clause > if_statement. The walker treats an
  // if_statement directly inside an else_clause as a flat elif (see complexity.ts).
  isFlowBreak(node: SyntaxNode): boolean {
    return FLOW_BREAKS.has(node.type);
  },
  isFlatBreak(node: SyntaxNode): boolean {
    return node.type === "else_clause";
  },
  isBoolChain(node: SyntaxNode): boolean {
    return isBoolExpr(node);
  },
  boolOps(node: SyntaxNode): string[] {
    const ops: string[] = [];
    let cur: SyntaxNode | null = node;
    while (cur && isBoolExpr(cur)) {
      ops.unshift(binOp(cur));
      const named = cur.namedChildren as SyntaxNode[];
      cur = named[0] && isBoolExpr(named[0]) ? named[0] : null;
    }
    return ops;
  },
  extraCyclomatic(node: SyntaxNode): number {
    if (node.type === "ternary_expression") return 1;
    return 0;
  },
  isReturn(node: SyntaxNode): boolean {
    return node.type === "return_statement";
  },
  callKinds: ["call_expression"],
  callName(call: SyntaxNode): string | null {
    const fn = call.childForFieldName("function");
    if (!fn) return null;
    if (fn.type === "identifier") return nodeText(fn);
    if (fn.type === "member_expression") {
      const prop = fn.childForFieldName("property");
      return prop ? nodeText(prop) : null;
    }
    return null;
  },

  // --- completeness ---
  isStubBody(fn: RawFunction): { stub: boolean; detail: string } {
    const body = this.bodyOf(fn);
    if (!body || body.type !== "statement_block" || fn.name === "constructor") {
      return { stub: false, detail: "" };
    }
    if (hasExplicitNoopComment(fn.node)) return { stub: false, detail: "" };
    const stmts = (body.namedChildren as SyntaxNode[]).filter((s) => s.type !== "comment");
    if (stmts.length === 0) return { stub: true, detail: "empty body" };
    if (stmts.length === 1 && stmts[0].type === "throw_statement" && /not implemented/i.test(nodeText(stmts[0]))) {
      return { stub: true, detail: "throws not-implemented" };
    }
    return { stub: false, detail: "" };
  },

  catchKinds: ["catch_clause"],
  isEmptyCatch(node: SyntaxNode): boolean {
    const body = node.childForFieldName("body");
    if (!body) return true;
    if (hasIntentComment(node)) return false;
    const stmts = ((body as SyntaxNode).namedChildren as SyntaxNode[]).filter(
      (s) => s.type !== "comment"
    );
    return stmts.length === 0;
  },

  returnKinds: ["return_statement"],
  isPlaceholderReturn(node: SyntaxNode): boolean {
    // Only empty-collection returns: `return null` is usually a legitimate
    // nullable contract, not an unfinished function.
    if (node.namedChildCount === 0) return false;
    const val = node.namedChildren[0] as SyntaxNode;
    const t = nodeText(val).trim();
    if (t !== "{}" && t !== "[]") return false;
    // `if (!x) return []` is a guard clause — a legitimate early return,
    // not an unfinished function. Same for catch handlers.
    if (insideGuardIf(node, FUNCTION_KINDS)) return false;
    return true;
  },

  // --- smells ---
  numberKinds: ["number"],
  numberValue(node: SyntaxNode): number | null {
    const t = nodeText(node).replace(/_/g, "");
    // skip hex/binary/octal — parse via Number handles 0x etc.
    const v = Number(t);
    return Number.isFinite(v) ? v : null;
  },
  isNamedConstant(node: SyntaxNode): boolean {
    // const MAX_X = 5  (UPPER_SNAKE declarator)
    const decl = ancestor(node, (n) => n.type === "variable_declarator");
    if (!decl) return false;
    const nameNode = decl.childForFieldName("name");
    if (!nameNode) return false;
    return /^[A-Z][A-Z0-9_]*$/.test(nodeText(nameNode));
  },
  blockKinds: ["statement_block", "switch_body"],
  jumpKinds: ["return_statement", "throw_statement", "break_statement", "continue_statement"],
  commentKind: "comment",
  identifierKinds: ["identifier", "property_identifier", "shorthand_property_identifier"],
  attributeKind: "member_expression",
};
