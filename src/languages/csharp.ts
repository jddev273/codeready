// C# adapter (tree-sitter-c-sharp, via tree-sitter-wasms).
//
// Deviations from the python.ts counting policy (all forced by grammar shape,
// complexity.ts is shared and untouched):
// - tree-sitter-c-sharp has no else_clause node: `else if` parses as
//   if_statement directly inside if_statement, so else-if links score nested
//   (+1+nesting) instead of flat (+1). A final `else` adds nothing (no node).
//   Same as Java and Go.
// - switch_statement contains a switch_body of switch_section nodes (not a
//   hardcoded switch_case type), so sections score via isFlowBreak
//   (+1+nesting cognitive). Default-only sections score 0, mirroring
//   switch_default. Same shape as Java.
// - `///` doc comments are plain `comment` nodes (no documentation_comment
//   node in this grammar version); hasDocComment works via sibling position.
// - commentKind is "comment": covers //, /* */, and /// uniformly.
// - Expression-bodied members (`int N() => 42;`) carry an
//   arrow_expression_clause instead of a block; the expression IS the
//   implementation (never an "empty body"), except `=> throw new
//   NotImplementedException()`, which is the stub idiom.
// - No placeholder-return idiom: like Java, `return null` is a legitimate
//   contract (the STRICT0001 analyzer owns that rule elsewhere).
// - poor_name is deliberately disabled for C# (skipPoorName): the check was
//   questioned and the conservative set excludes it.
// - Property accessors are not discovered as functions (usually trivial);
//   operators are not discovered either. Both are future work, not gaps.
// - GRAMMAR GAP: this tree-sitter-c-sharp build cannot parse C# 11 raw string
//   literals ("""). SQL in raw strings is misparsed as C# statements, producing
//   phantom local functions. discover() skips local_function_statement nodes
//   in files containing """ (see NOTES.md).
import { LangAdapter, RawFunction, SyntaxNode, SyntaxTree, nodeText, ancestor, hasChildMatching, hasIntentComment, hasExplicitNoopComment, isInterfaceOwned, ParamInfo, DeclaredName, ExportedType, walkBody, prevSiblingIsComment } from "./adapter";

export const CSHARP_WASM = "tree-sitter-c_sharp.wasm";
export const CSHARP_EXTENSIONS = [".cs"];

const FUNCTION_KINDS = [
  "method_declaration",
  "constructor_declaration",
  "local_function_statement",
  "lambda_expression",
];
const FLOW_BREAKS = new Set([
  "if_statement",
  "for_statement",
  "for_each_statement",
  "while_statement",
  "do_statement",
  "catch_clause",
  "switch_statement",
  "switch_section", // default-only sections excluded in isFlowBreak
]);

const COMMENT_TYPES = new Set(["comment"]);

/** The operator text of a binary_expression, or "". */
function binOp(n: SyntaxNode): string {
  for (const c of n.children as SyntaxNode[]) {
    if (!c.isNamed()) {
      const t = nodeText(c).trim();
      if (t === "&&" || t === "||" || t === "??") return t;
    }
  }
  return "";
}

function isBoolExpr(n: SyntaxNode): boolean {
  return n.type === "binary_expression" && ["&&", "||", "??"].includes(binOp(n));
}

function extractAttrName(a: SyntaxNode): string | null {
  if (a.type !== "attribute") return null;
  const name = (a.namedChildren as SyntaxNode[]).find(
    (k) => k.type === "identifier" || k.type === "generic_name"
  );
  if (!name) return null;
  const id = (name.namedChildren as SyntaxNode[]).find((k) => k.type === "identifier");
  return nodeText(id ?? name);
}

/** Attribute names on a declaration, e.g. ["Fact", "Theory"] for [Fact]. */
function attributeNames(node: SyntaxNode): string[] {
  const out: string[] = [];
  for (const c of node.namedChildren as SyntaxNode[]) {
    if (c.type !== "attribute_list") continue;
    for (const a of c.namedChildren as SyntaxNode[]) {
      const n = extractAttrName(a);
      if (n) out.push(n);
    }
  }
  return out;
}

const CS_TYPE_CONTAINERS = [
  "class_declaration",
  "interface_declaration",
  "enum_declaration",
  "struct_declaration",
  "record_declaration",
];

/** True when a C# method is part of the public API surface. */
function isCSharpPublic(node: SyntaxNode): boolean {
  if (hasChildMatching(node, "modifier", /^public$/)) return true;
  if (hasChildMatching(node, "modifier", /^private$/)) return false;
  // no explicit visibility: public only inside interfaces
  return isInterfaceOwned(node, CS_TYPE_CONTAINERS);
}

/** The declared type text of a parameter node, or "". */
function paramTypeText(param: SyntaxNode): string {
  for (const c of param.namedChildren as SyntaxNode[]) {
    if (
      c.type === "predefined_type" ||
      c.type === "identifier" ||
      c.type === "generic_name" ||
      c.type === "nullable_type" ||
      c.type === "array_type"
    )
      return nodeText(c).replace(/\s+/g, "");
  }
  return "";
}

const CS_BOOL_TYPES = new Set(["bool", "Boolean", "System.Boolean", "bool?", "Boolean?"]);
const CS_REF_MODS = new Set(["ref", "out", "in"]);

function hasBoolDefault(param: SyntaxNode): boolean {
  const eq = (param.namedChildren as SyntaxNode[]).find((k) => k.type === "equals_value_clause");
  const lit = eq ? (eq.namedChildren as SyntaxNode[])[0] : undefined;
  return !!lit && lit.type === "boolean_literal";
}

function csParamNameNode(param: SyntaxNode, kids: SyntaxNode[]): SyntaxNode | null {
  const n = param.childForFieldName("name") ?? kids.find((k) => k.type === "identifier");
  return n && n.type === "identifier" ? (n as SyntaxNode) : null;
}

/** Detail for one parameter node; null when it has no assessable name. */
function csParamDetail(param: SyntaxNode, methodName: string): ParamInfo | null {
  const kids = param.namedChildren as SyntaxNode[];
  const nameNode = csParamNameNode(param, kids);
  if (!nameNode) return null;
  const byRef = kids.some((k) => k.type === "parameter_modifier" && CS_REF_MODS.has(nodeText(k)));
  const isBoolType = CS_BOOL_TYPES.has(paramTypeText(param));
  const booleanFlag =
    methodName !== "Dispose" && !byRef && (isBoolType || hasBoolDefault(param));
  return { name: nodeText(nameNode), node: nameNode, booleanFlag };
}

function paramsOfList(
  params: SyntaxNode | null,
  methodName: string
): ParamInfo[] {
  const out: ParamInfo[] = [];
  if (!params) return out;
  for (const c of params.namedChildren as SyntaxNode[]) {
    if (c.type !== "parameter") continue;
    const d = csParamDetail(c, methodName);
    if (d) out.push(d);
  }
  return out;
}

function lambdaParams(fn: RawFunction): ParamInfo[] {
  const out: ParamInfo[] = [];
  const kids = fn.node.namedChildren as SyntaxNode[];
  const list = kids.find((k) => k.type === "parameter_list");
  if (list) return paramsOfList(list as SyntaxNode, fn.name);
  // inferred single parameter: x => x + 1
  for (const k of kids) {
    if (k.type === "identifier")
      out.push({ name: nodeText(k), node: k as SyntaxNode, booleanFlag: false });
  }
  return out;
}

const CS_ALL_FN = new Set(["method_declaration", "constructor_declaration", "local_function_statement"]);
const CS_NO_LOCAL_FN = new Set(["method_declaration", "constructor_declaration"]);

function usesRawStringLiteral(tree: SyntaxTree): boolean {
  try {
    return (tree.rootNode.text as string).includes('"""');
  } catch {
    return false;
  }
}

function csChildRawFn(child: SyntaxNode, allowedKinds: Set<string>): RawFunction | null {
  const t = child.type as string;
  if (allowedKinds.has(t)) {
    const nameNode = child.childForFieldName("name");
    return {
      node: child,
      name: nameNode ? nodeText(nameNode) : "<anonymous>",
      kind: t === "local_function_statement" ? "function" : "method",
      exported: isCSharpPublic(child),
      decorators: attributeNames(child),
    };
  }
  if (t === "lambda_expression") {
    return { node: child, name: "<anonymous>", kind: "lambda", exported: false, decorators: [] };
  }
  return null;
}

const CS_EXPORTED_KINDS: Record<string, string> = {
  class_declaration: "class",
  interface_declaration: "interface",
  enum_declaration: "enum",
  struct_declaration: "struct",
  record_declaration: "record",
};

function maybeCsExportedType(c: SyntaxNode): ExportedType | null {
  const kind = CS_EXPORTED_KINDS[c.type as string];
  if (!kind || !hasChildMatching(c, "modifier", /^public$/)) return null;
  const nameNode = c.childForFieldName("name");
  return nameNode ? { name: nodeText(nameNode), node: c, kind } : null;
}

function isCsBlockStub(body: SyntaxNode): { stub: boolean; detail: string } {
  // `=> throw new NotImplementedException();` — the stub idiom
  if (/throw\s+new\s+NotImplementedException/i.test(nodeText(body))) {
    return { stub: true, detail: "throws not-implemented" };
  }
  // Expression-bodied member: the expression IS the implementation.
  if (body.type !== "block") return { stub: false, detail: "" };
  const stmts = (body.namedChildren as SyntaxNode[]).filter((s) => !COMMENT_TYPES.has(s.type));
  return stmts.length === 0 ? { stub: true, detail: "empty body" } : { stub: false, detail: "" };
}

function csConstContainer(node: SyntaxNode): { decl: SyntaxNode; parent: SyntaxNode } | null {
  const decl = ancestor(node, (n) => n.type === "variable_declarator");
  if (!decl || !decl.parent || !decl.parent.parent) return null;
  const varDecl = decl.parent as SyntaxNode;
  if (varDecl.type !== "variable_declaration") return null;
  const parent = varDecl.parent as SyntaxNode;
  if (parent.type !== "field_declaration" && parent.type !== "local_declaration_statement") return null;
  return { decl, parent };
}

function visitCSharpNode(out: RawFunction[], node: SyntaxNode, allowedKinds: Set<string>): void {
  for (const child of node.namedChildren as SyntaxNode[]) {
    const raw = csChildRawFn(child, allowedKinds);
    if (raw) out.push(raw);
    visitCSharpNode(out, child, allowedKinds);
  }
}

export const csharpAdapter: LangAdapter = {
  id: "csharp",
  functionKinds: FUNCTION_KINDS,
  // poor_name was questioned — conservative set excludes it for C#.
  skipPoorName: true,

  /**
   * P/Invoke signatures are dictated by the Win32 API — suggesting a
   * parameter object for CreateWindowExW is noise. Decorators are populated
   * by discover() via attributeNames().
   */
  isExternSignature(fn: RawFunction): boolean {
    return (fn.decorators ?? []).includes("DllImport");
  },

  discover(tree: SyntaxTree): RawFunction[] {
    const out: RawFunction[] = [];
    // Grammar gap: skip local_function_statement when raw strings (""") misparse SQL as phantom fns.
    const allowed = usesRawStringLiteral(tree) ? CS_NO_LOCAL_FN : CS_ALL_FN;
    visitCSharpNode(out, tree.rootNode, allowed);
    return out;
  },

  paramsOf(fn: RawFunction): number {
    return this.paramInfo(fn).length;
  },

  /** Per-parameter detail for many-params / flag-argument checks. */
  paramInfo(fn: RawFunction): ParamInfo[] {
    if (fn.node.type === "lambda_expression") return lambdaParams(fn);
    return paramsOfList(fn.node.childForFieldName("parameters"), fn.name);
  },

  /** Local variable_declarator names, never descending into nested functions. */
  localNames(fn: RawFunction): DeclaredName[] {
    const out: DeclaredName[] = [];
    walkBody(this, fn, (node) => {
      if (node.type !== "variable_declarator") return;
      const name =
        node.childForFieldName("name") ??
        (node.namedChildren as SyntaxNode[]).find(
          (c) => c.type === "identifier"
        );
      if (name && name.type === "identifier")
        out.push({ name: nodeText(name), node: name as SyntaxNode });
    });
    return out;
  },

  bodyOf(fn: RawFunction): SyntaxNode | null {
    const kids = fn.node.namedChildren as SyntaxNode[];
    return (
      fn.node.childForFieldName("body") ??
      kids.find(
        (c) =>
          c.type === "block" ||
          c.type === "arrow_expression_clause"
      ) ??
      null
    );
  },

  /** Public classes, interfaces, enums, structs and records. */
  exportedTypes(tree: SyntaxTree): ExportedType[] {
    const out: ExportedType[] = [];
    const rec = (node: SyntaxNode): void => {
      for (const c of node.namedChildren as SyntaxNode[]) {
        const exp = maybeCsExportedType(c);
        if (exp) out.push(exp);
        rec(c);
      }
    };
    rec(tree.rootNode);
    return out;
  },

  /** Leading /// doc comment on the declaration. */
  hasDocComment(node: SyntaxNode): boolean {
    return prevSiblingIsComment(node);
  },

  displayName(fn: RawFunction): string {
    return fn.name;
  },

  // --- complexity ---
  isFlowBreak(node: SyntaxNode): boolean {
    if (node.type === "switch_section") {
      // default-only section: no points, mirrors switch_default
      const labels = (node.namedChildren as SyntaxNode[]).filter((c) =>
        c.type.endsWith("_switch_label")
      );
      if (
        labels.length > 0 &&
        labels.every((l) => l.type === "default_switch_label")
      )
        return false;
      return true;
    }
    return FLOW_BREAKS.has(node.type);
  },
  // No else_clause in tree-sitter-c-sharp (see header).
  isFlatBreak(_node: SyntaxNode): boolean {
    return false;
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
    if (node.type === "conditional_expression") return 1;
    return 0;
  },
  isReturn(node: SyntaxNode): boolean {
    return node.type === "return_statement";
  },
  callKinds: ["invocation_expression"],
  callName(call: SyntaxNode): string | null {
    const kids = call.namedChildren as SyntaxNode[];
    const first = kids[0];
    if (!first) return null;
    if (first.type === "identifier") return nodeText(first);
    if (first.type === "member_access_expression") {
      const ids = (first.namedChildren as SyntaxNode[]).filter(
        (k) => k.type === "identifier"
      );
      const last = ids[ids.length - 1];
      return last ? nodeText(last) : null;
    }
    return null;
  },

  // --- completeness ---
  isStubBody(fn: RawFunction): { stub: boolean; detail: string } {
    const body = this.bodyOf(fn);
    if (!body || fn.node.type === "constructor_declaration") return { stub: false, detail: "" };
    if (hasExplicitNoopComment(fn.node)) return { stub: false, detail: "" };
    return isCsBlockStub(body);
  },

  catchKinds: ["catch_clause"],
  isEmptyCatch(node: SyntaxNode): boolean {
    const body = node.childForFieldName("body");
    if (!body) return true;
    if (hasIntentComment(node)) return false;
    const stmts = ((body as SyntaxNode).namedChildren as SyntaxNode[]).filter(
      (s) => !COMMENT_TYPES.has(s.type)
    );
    return stmts.length === 0;
  },

  returnKinds: ["return_statement"],
  isPlaceholderReturn(_node: SyntaxNode): boolean {
    return false; // no empty-collection literal; null is a legitimate contract
  },

  // --- smells ---
  numberKinds: ["integer_literal", "real_literal"],
  numberValue(node: SyntaxNode): number | null {
    const t = nodeText(node)
      .replace(/_/g, "")
      .replace(/[uUlLfFdDmM]+$/, "");
    const v = Number(t);
    return Number.isFinite(v) ? v : null;
  },
  isNamedConstant(node: SyntaxNode): boolean {
    const box = csConstContainer(node);
    if (!box || !hasChildMatching(box.parent, "modifier", /^const$/)) return false;
    const nameNode =
      box.decl.childForFieldName("name") ??
      (box.decl.namedChildren as SyntaxNode[]).find((c) => c.type === "identifier");
    return !!nameNode && /^[A-Z][A-Z0-9_]*$/.test(nodeText(nameNode));
  },
  blockKinds: ["block"],
  jumpKinds: [
    "return_statement",
    "throw_statement",
    "break_statement",
    "continue_statement",
  ],
  commentKind: "comment",
  identifierKinds: ["identifier"],
  attributeKind: null,
};
