// Java adapter (tree-sitter-java).
//
// Deviations from the python.ts counting policy (all forced by grammar shape,
// complexity.ts is shared and untouched):
// - tree-sitter-java has no else_clause node: `else if` parses as if_statement
//   directly inside if_statement (the `alternative` field), so else-if links
//   score nested (+1+nesting) instead of flat (+1). A final `else` adds
//   nothing (no node). Net effect: `if/else if/else` totals match the flat
//   policy (cog 3, cc 3); chains of 2+ else-ifs cost +1 cognitive per extra
//   link vs TS/Python. Same as Go.
// - This grammar version parses statement switches as `switch_expression`
//   with a `switch_block` of `switch_block_statement_group` nodes (not the
//   hardcoded `switch_case` type), so groups score via isFlowBreak
//   (+1+nesting cognitive) instead of the switch-level flattening
//   (+1+max(0,nesting-1)). Cyclomatic matches TS exactly; cognitive is +1
//   per case group. Default-only groups score 0, mirroring switch_default.
// - commentKind is "line_comment": the adapter interface holds a single
//   comment kind, so `/* */` block comments are not SATD-scanned and their
//   text can leak into duplication token streams. hasIntentComment still
//   sees both kinds.
// - Empty constructors are exempt from stub detection (idiomatic, mirrors
//   the TS constructor exemption); `throw new UnsupportedOperationException`
//   is the Java stub idiom (mirrors TS throws-not-implemented).
// - No placeholder-return idiom: Java has no empty-collection literal and
//   `return null` is a legitimate contract.
import { LangAdapter, RawFunction, SyntaxNode, SyntaxTree, nodeText, ancestor, hasIntentComment, hasExplicitNoopComment, isInterfaceOwned, ParamInfo, DeclaredName, ExportedType, walkBody, prevSiblingIsComment } from "./adapter";

export const JAVA_WASM = "tree-sitter-java.wasm";
export const JAVA_EXTENSIONS = [".java"];

const FUNCTION_KINDS = ["method_declaration", "constructor_declaration", "lambda_expression"];
const FLOW_BREAKS = new Set([
  "if_statement",
  "for_statement",
  "enhanced_for_statement",
  "while_statement",
  "do_statement",
  "catch_clause",
  "switch_statement",
  "switch_expression",
  "switch_block_statement_group", // default-only groups excluded in isFlowBreak
]);

/** The operator text of a binary_expression, or "". */
function binOp(n: SyntaxNode): string {
  for (const c of n.children as SyntaxNode[]) {
    if (!c.isNamed()) {
      const t = nodeText(c).trim();
      if (t === "&&" || t === "||") return t;
    }
  }
  return "";
}

function isBoolExpr(n: SyntaxNode): boolean {
  return n.type === "binary_expression" && (binOp(n) === "&&" || binOp(n) === "||");
}

function countFormal(params: SyntaxNode | null): number {
  if (!params) return 0;
  let count = 0;
  for (const c of params.namedChildren as SyntaxNode[]) {
    if (c.type === "formal_parameter" || c.type === "spread_parameter") count++;
  }
  return count;
}

const COMMENT_TYPES = new Set(["comment", "line_comment", "block_comment"]);

const JAVA_TYPE_CONTAINERS = [
  "class_declaration",
  "interface_declaration",
  "enum_declaration",
  "annotation_type_declaration",
  "record_declaration",
];

/** True when a Java method is part of the public API surface. */
function isJavaPublic(node: SyntaxNode): boolean {
  const mods = (node.namedChildren as SyntaxNode[]).find((c) => c.type === "modifiers");
  const modText = mods ? nodeText(mods) : "";
  if (/\bpublic\b/.test(modText)) return true;
  if (/\b(private|protected)\b/.test(modText)) return false;
  // no explicit visibility: public only inside interfaces
  return isInterfaceOwned(node, JAVA_TYPE_CONTAINERS);
}

function javaMethodRaw(child: SyntaxNode): RawFunction {
  const nameNode = child.childForFieldName("name");
  return {
    node: child,
    name: nameNode ? nodeText(nameNode) : "<anonymous>",
    kind: "method",
    exported: isJavaPublic(child),
    decorators: [],
  };
}

function javaParamEntry(c: SyntaxNode): ParamInfo | null {
  if (c.type !== "formal_parameter" && c.type !== "spread_parameter") return null;
  const nameNode = c.childForFieldName("name");
  if (!nameNode || nameNode.type !== "identifier") return null;
  const typeNode = c.childForFieldName("type");
  return {
    name: nodeText(nameNode),
    node: nameNode as SyntaxNode,
    booleanFlag: !!typeNode && nodeText(typeNode) === "boolean",
  };
}

const JAVA_EXPORTED_TYPES: Record<string, string> = {
  class_declaration: "class",
  interface_declaration: "interface",
  enum_declaration: "enum",
  annotation_type_declaration: "annotation",
  record_declaration: "record",
};

function maybeJavaExportedType(c: SyntaxNode, out: ExportedType[]): void {
  const kind = JAVA_EXPORTED_TYPES[c.type as string];
  if (!kind) return;
  const mods = (c.namedChildren as SyntaxNode[]).find((k) => k.type === "modifiers");
  if (!mods || !/\bpublic\b/.test(nodeText(mods))) return;
  const nameNode = c.childForFieldName("name");
  if (nameNode) out.push({ name: nodeText(nameNode), node: c, kind });
}

export const javaAdapter: LangAdapter = {
  id: "java",
  functionKinds: FUNCTION_KINDS,

  discover(tree: SyntaxTree): RawFunction[] {
    const out: RawFunction[] = [];
    const visit = (node: SyntaxNode) => {
      for (const child of node.namedChildren as SyntaxNode[]) {
        if (child.type === "method_declaration" || child.type === "constructor_declaration") {
          out.push(javaMethodRaw(child));
        } else if (child.type === "lambda_expression") {
          out.push({ node: child, name: "<anonymous>", kind: "lambda", exported: false, decorators: [] });
        }
        visit(child);
      }
    };
    visit(tree.rootNode);
    return out;
  },

  paramsOf(fn: RawFunction): number {
    if (fn.node.type === "lambda_expression") {
      const params = fn.node.childForFieldName("parameters");
      if (params && params.type === "formal_parameters") return countFormal(params as SyntaxNode);
      return (fn.node.namedChildren as SyntaxNode[]).filter((c) => c.type === "identifier").length;
    }
    return countFormal(fn.node.childForFieldName("parameters"));
  },

  /** Per-parameter detail for many-params / flag-argument checks. */
  paramInfo(fn: RawFunction): ParamInfo[] {
    const params = fn.node.childForFieldName("parameters");
    if (!params) return [];
    const list =
      params.type === "formal_parameters"
        ? params
        : (params.namedChildren as SyntaxNode[]).find((c) => c.type === "formal_parameters");
    if (!list) return [];
    return (list.namedChildren as SyntaxNode[]).map(javaParamEntry).filter((x): x is ParamInfo => x !== null);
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
    return (
      fn.node.childForFieldName("body") ??
      (fn.node.namedChildren as SyntaxNode[]).find(
        (c) => c.type === "block" || c.type === "constructor_body"
      ) ??
      null
    );
  },

  /** Public classes, interfaces, enums, annotations and records. */
  exportedTypes(tree: SyntaxTree): ExportedType[] {
    const out: ExportedType[] = [];
    const rec = (node: SyntaxNode): void => {
      for (const c of node.namedChildren as SyntaxNode[]) {
        maybeJavaExportedType(c, out);
        rec(c);
      }
    };
    rec(tree.rootNode);
    return out;
  },

  /** Leading JSDoc comment on the declaration. */
  hasDocComment(node: SyntaxNode): boolean {
    return prevSiblingIsComment(node);
  },

  displayName(fn: RawFunction): string {
    return fn.name;
  },

  // --- complexity ---
  isFlowBreak(node: SyntaxNode): boolean {
    if (node.type === "switch_block_statement_group") {
      // default-only group: no points, mirrors switch_default
      const labels = (node.namedChildren as SyntaxNode[]).filter(
        (c) => c.type === "switch_label"
      );
      if (labels.length > 0 && labels.every((l) => nodeText(l).trimStart().startsWith("default")))
        return false;
      return true;
    }
    return FLOW_BREAKS.has(node.type);
  },
  // No else_clause / elif_clause in tree-sitter-java (see header).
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
    if (node.type === "ternary_expression") return 1;
    return 0;
  },
  isReturn(node: SyntaxNode): boolean {
    return node.type === "return_statement";
  },
  callKinds: ["method_invocation"],
  callName(call: SyntaxNode): string | null {
    const name = call.childForFieldName("name");
    return name ? nodeText(name) : null;
  },

  // --- completeness ---
  isStubBody(fn: RawFunction): { stub: boolean; detail: string } {
    const body = this.bodyOf(fn);
    // abstract / native methods have no body: a design pattern, not a stub
    if (!body) return { stub: false, detail: "" };
    // idiomatic empty constructor, mirrors the TS constructor exemption
    if (fn.node.type === "constructor_declaration") return { stub: false, detail: "" };
    if (hasExplicitNoopComment(fn.node)) return { stub: false, detail: "" };
    // Expression-bodied lambda (e.g. `x -> x + 1`): the expression IS the
    // implementation, never an "empty body".
    if (body.type !== "block") return { stub: false, detail: "" };
    const stmts = (body.namedChildren as SyntaxNode[]).filter((s) => !COMMENT_TYPES.has(s.type));
    if (stmts.length === 0) return { stub: true, detail: "empty body" };
    if (stmts.length === 1 && stmts[0].type === "throw_statement") {
      const t = nodeText(stmts[0] as SyntaxNode);
      if (/not implemented|unsupportedoperation/i.test(t))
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
      (s) => !COMMENT_TYPES.has(s.type)
    );
    return stmts.length === 0;
  },

  returnKinds: ["return_statement"],
  isPlaceholderReturn(_node: SyntaxNode): boolean {
    return false; // no empty-collection literal; null is a legitimate contract
  },

  // --- smells ---
  numberKinds: [
    "decimal_integer_literal",
    "hex_integer_literal",
    "octal_integer_literal",
    "binary_integer_literal",
    "decimal_floating_point_literal",
    "hex_floating_point_literal",
  ],
  numberValue(node: SyntaxNode): number | null {
    const t = nodeText(node)
      .replace(/_/g, "")
      .replace(/[lLfFdD]$/, "");
    const v = Number(t);
    return Number.isFinite(v) ? v : null;
  },
  isNamedConstant(node: SyntaxNode): boolean {
    // private static final int MAX = 5;   final int Q = 1;
    const decl = ancestor(node, (n) => n.type === "variable_declarator");
    if (!decl || !decl.parent) return false;
    const parent = decl.parent as SyntaxNode;
    if (parent.type !== "field_declaration" && parent.type !== "local_variable_declaration")
      return false;
    const mods = (parent.namedChildren as SyntaxNode[]).find((c) => c.type === "modifiers");
    if (!mods || !/\bfinal\b/.test(nodeText(mods))) return false;
    const nameNode = decl.childForFieldName("name");
    return !!nameNode && /^[A-Z][A-Z0-9_]*$/.test(nodeText(nameNode));
  },
  blockKinds: ["block", "constructor_body"],
  jumpKinds: ["return_statement", "throw_statement", "break_statement", "continue_statement"],
  commentKind: "line_comment",
  identifierKinds: ["identifier"],
  attributeKind: null,
};
