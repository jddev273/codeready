// Go adapter (tree-sitter-go).
//
// Deviations from the python.ts counting policy (all forced by grammar shape,
// complexity.ts is shared and untouched):
// - tree-sitter-go has no else_clause node: `else if` parses as if_statement
//   directly inside if_statement, so else-if links score nested (+1+nesting)
//   instead of flat (+1). A final `else` adds nothing (no node). Net effect:
//   `if/else if/else` totals match the flat policy (cog 3, cc 3); chains of
//   2+ else-ifs cost +1 cognitive per extra link vs TS/Python.
// - Case nodes (expression_case, communication_case, type_case) are not the
//   hardcoded `switch_case` type, so they score via isFlowBreak (+1+nesting
//   cognitive) instead of the switch-level flattening (+1+max(0,nesting-1)).
//   Cyclomatic matches TS exactly; cognitive is +1 per case.
// - `panic("not implemented")` is the Go stub idiom (mirrors Python's
//   raise NotImplementedError).
// - Placeholder returns: empty slice/map composites (`[]T{}`, `map[K]V{}`).
//   `return nil` is an idiomatic nullable contract, not a placeholder.
import { LangAdapter, RawFunction, SyntaxNode, SyntaxTree, nodeText, ancestor, hasIntentComment, hasExplicitNoopComment, ParamInfo, DeclaredName, ExportedType, walkBody, prevSiblingIsComment } from "./adapter";

export const GO_WASM = "tree-sitter-go.wasm";
export const GO_EXTENSIONS = [".go"];

const FUNCTION_KINDS = ["function_declaration", "method_declaration", "function_literal"];
const FLOW_BREAKS = new Set([
  "if_statement",
  "for_statement",
  "expression_switch_statement",
  "type_switch_statement",
  "select_statement",
  "expression_case",
  "communication_case",
  "type_case",
  // default_case: no points, mirrors switch_default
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

/** Name an anonymous func literal from its declaration target, e.g. `f := func() {}`. */
function goInferredName(child: SyntaxNode): string {
  const parent = child.parent as SyntaxNode | null;
  if (!parent) return "<anonymous>";
  if (parent.type === "short_var_declaration" || parent.type === "var_spec") {
    const id = (parent.namedChildren as SyntaxNode[]).find((c) => c.type === "identifier");
    if (id) return nodeText(id);
  }
  return "<anonymous>";
}

/** Push one type_spec to out when its name is exported (Uppercase). */
function goTypeSpec(spec: SyntaxNode, out: ExportedType[]): void {
  const nameNode = spec.childForFieldName("name");
  const name = nameNode ? nodeText(nameNode) : "";
  if (!name || !/^[A-Z]/.test(name)) return;
  const typeNode = spec.childForFieldName("type");
  const tt = typeNode ? nodeText(typeNode) : "";
  const kind = tt.startsWith("struct")
    ? "struct"
    : tt.startsWith("interface")
      ? "interface"
      : "type";
  // node pushed is the type_declaration: doc comments are its siblings
  out.push({ name, node: spec.parent as SyntaxNode, kind });
}

/** Walk for exported type declarations. */
function goExportedTypes(node: SyntaxNode, out: ExportedType[]): void {
  for (const c of node.namedChildren as SyntaxNode[]) {
    if (c.type === "type_spec") goTypeSpec(c, out);
    goExportedTypes(c, out);
  }
}

function goDeclFunction(child: SyntaxNode): RawFunction {
  const nameNode =
    child.childForFieldName("name") ??
    (child.namedChildren as SyntaxNode[]).find(
      (c) => c.type === "identifier" || c.type === "field_identifier"
    ) ??
    null;
  const name = nameNode ? nodeText(nameNode as SyntaxNode) : "<anonymous>";
  return {
    node: child,
    name,
    kind: child.type === "method_declaration" ? "method" : "function",
    exported: /^[A-Z]/.test(name),
    decorators: [],
  };
}

function goShortVarNames(node: SyntaxNode, out: DeclaredName[]): void {
  const first = (node.namedChildren as SyntaxNode[])[0];
  if (first?.type !== "expression_list") return;
  for (const id of first.namedChildren as SyntaxNode[]) {
    if (id.type === "identifier" && nodeText(id) !== "_") {
      out.push({ name: nodeText(id), node: id as SyntaxNode });
    }
  }
}

export const goAdapter: LangAdapter = {
  id: "go",
  functionKinds: FUNCTION_KINDS,

  discover(tree: SyntaxTree): RawFunction[] {
    const out: RawFunction[] = [];
    const visit = (node: SyntaxNode) => {
      for (const child of node.namedChildren as SyntaxNode[]) {
        if (child.type === "function_declaration" || child.type === "method_declaration") {
          out.push(goDeclFunction(child));
        } else if (child.type === "function_literal") {
          out.push({ node: child, name: goInferredName(child), kind: "lambda", exported: false, decorators: [] });
        }
        visit(child);
      }
    };
    visit(tree.rootNode);
    return out;
  },

  paramsOf(fn: RawFunction): number {
    const params = fn.node.childForFieldName("parameters");
    if (!params) return 0;
    let count = 0;
    for (const c of params.namedChildren as SyntaxNode[]) {
      if (c.type === "parameter_declaration" || c.type === "variadic_parameter_declaration") {
        // `func f(a, b int)` is ONE parameter_declaration with two names
        const ids = (c.namedChildren as SyntaxNode[]).filter((k) => k.type === "identifier");
        count += ids.length > 0 ? ids.length : 1;
      }
    }
    return count;
  },

  /** Per-parameter detail for many-params / flag-argument checks. */
  paramInfo(fn: RawFunction): ParamInfo[] {
    const out: ParamInfo[] = [];
    const params = fn.node.childForFieldName("parameters");
    if (!params) return out;
    for (const c of params.namedChildren as SyntaxNode[]) {
      if (c.type !== "parameter_declaration" && c.type !== "variadic_parameter_declaration")
        continue;
      const kids = c.namedChildren as SyntaxNode[];
      // `func f(a, b int)`: identifiers share one trailing type node
      const ids = kids.filter((k) => k.type === "identifier");
      const typeNode = [...kids].reverse().find((k) => k.type !== "identifier");
      const booleanFlag = !!typeNode && nodeText(typeNode) === "bool";
      for (const id of ids)
        out.push({ name: nodeText(id), node: id as SyntaxNode, booleanFlag });
    }
    return out;
  },

  /** `:=` and `var` declarators, never descending into nested functions. */
  localNames(fn: RawFunction): DeclaredName[] {
    const out: DeclaredName[] = [];
    walkBody(this, fn, (node) => {
      if (node.type === "short_var_declaration") {
        goShortVarNames(node, out);
      } else if (node.type === "var_spec") {
        for (const id of node.namedChildren as SyntaxNode[]) {
          if (id.type === "identifier") out.push({ name: nodeText(id), node: id as SyntaxNode });
        }
      }
    });
    return out;
  },

  bodyOf(fn: RawFunction): SyntaxNode | null {
    return (
      fn.node.childForFieldName("body") ??
      (fn.node.namedChildren as SyntaxNode[]).find((c) => c.type === "block") ??
      null
    );
  },

  /** Exported (Uppercase) type declarations. */
  exportedTypes(tree: SyntaxTree): ExportedType[] {
    const out: ExportedType[] = [];
    goExportedTypes(tree.rootNode as SyntaxNode, out);
    return out;
  },

  /** Leading `//` comment on the declaration. */
  hasDocComment(node: SyntaxNode): boolean {
    return prevSiblingIsComment(node);
  },

  displayName(fn: RawFunction): string {
    return fn.name;
  },

  // --- complexity ---
  isFlowBreak(node: SyntaxNode): boolean {
    return FLOW_BREAKS.has(node.type);
  },
  // No else_clause / elif_clause in tree-sitter-go (see header).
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
  extraCyclomatic(_node: SyntaxNode): number {
    return 0; // Go has no ternary
  },
  isReturn(node: SyntaxNode): boolean {
    return node.type === "return_statement";
  },
  callKinds: ["call_expression"],
  callName(call: SyntaxNode): string | null {
    const fn = call.childForFieldName("function");
    if (!fn) return null;
    if (fn.type === "identifier") return nodeText(fn);
    if (fn.type === "selector_expression") {
      const field =
        fn.childForFieldName("field") ??
        (fn.namedChildren as SyntaxNode[]).find((c) => c.type === "field_identifier");
      return field ? nodeText(field as SyntaxNode) : null;
    }
    return null;
  },

  // --- completeness ---
  isStubBody(fn: RawFunction): { stub: boolean; detail: string } {
    const body = this.bodyOf(fn);
    if (!body) return { stub: false, detail: "" };
    if (hasExplicitNoopComment(fn.node)) return { stub: false, detail: "" };
    const stmts = (body.namedChildren as SyntaxNode[]).filter((s) => s.type !== "comment");
    if (stmts.length === 0) return { stub: true, detail: "empty body" };
    if (stmts.length === 1) {
      const s = stmts[0];
      // panic("not implemented") is the Go stub idiom
      if (s.type === "expression_statement") {
        const t = nodeText(s);
        if (/panic\s*\(\s*"not implemented/i.test(t))
          return { stub: true, detail: 'panics "not implemented"' };
      }
    }
    return { stub: false, detail: "" };
  },

  catchKinds: [], // Go has no exceptions
  isEmptyCatch(_node: SyntaxNode): boolean {
    return false;
  },

  returnKinds: ["return_statement"],
  isPlaceholderReturn(node: SyntaxNode): boolean {
    // Empty slice/map composite: []T{} / map[K]V{}. `return nil` is an
    // idiomatic nullable contract, not a placeholder.
    if (node.namedChildCount === 0) return false;
    const t = nodeText(node.namedChildren[0] as SyntaxNode).replace(/\s+/g, "");
    // []T{} or map[K]V{} — note the value type sits between ] and {}
    return /^\[\].*\{\}$/.test(t) || /^map\[.*\].*\{\}$/.test(t);
  },

  // --- smells ---
  numberKinds: ["int_literal", "float_literal", "imaginary_literal"],
  numberValue(node: SyntaxNode): number | null {
    const t = nodeText(node).replace(/_/g, "");
    const v = Number(t);
    return Number.isFinite(v) ? v : null;
  },
  isNamedConstant(node: SyntaxNode): boolean {
    // Matches an UPPER_SNAKE const_spec binding.
    const spec = ancestor(node, (n) => n.type === "const_spec");
    if (!spec) return false;
    const id = (spec.namedChildren as SyntaxNode[]).find((c) => c.type === "identifier");
    return !!id && /^[A-Z][A-Z0-9_]*$/.test(nodeText(id));
  },
  blockKinds: ["block"],
  jumpKinds: ["return_statement", "break_statement", "continue_statement"],
  commentKind: "comment",
  identifierKinds: ["identifier", "field_identifier"],
  attributeKind: "selector_expression",
};
