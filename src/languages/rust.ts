// Rust adapter (tree-sitter-rust).
//
// Deviations from the python.ts counting policy (all forced by grammar shape,
// complexity.ts is shared and untouched):
// - `else if` parses as else_clause > if_expression, but complexity.ts's
//   flat-elif path keys on `if_statement`. So a Rust else-if link scores the
//   else_clause (+1) plus a nested if_expression (+1+nesting): +2 cognitive
//   per else-if link vs the flat policy. Cyclomatic is unaffected.
// - match_arm is not the hardcoded `switch_case` type, so it scores via
//   isFlowBreak (+1+nesting cognitive) instead of the switch-level
//   flattening (+1+max(0,nesting-1)). Cyclomatic matches TS exactly.
// - `?` (try_expression) scores +1 cyclomatic / +(1+nesting) cognitive via
//   extraCyclomatic, mirroring python's ternary policy.
// - commentKind is "line_comment": the adapter interface holds a single
//   comment kind, so `/* */` block comments are not SATD-scanned and their
//   text can leak into duplication token streams. hasIntentComment still
//   sees both kinds.
// - Rust's unimplemented! macro and empty bodies are stub idioms.
// - No placeholder-return idiom: isPlaceholderReturn always returns false
//   (`None` / `Default::default()` are legitimate contracts).
import { LangAdapter, RawFunction, SyntaxNode, SyntaxTree, nodeText, ancestor, hasIntentComment, hasExplicitNoopComment, ParamInfo, DeclaredName, ExportedType, walkBody, prevSiblingIsComment } from "./adapter";

export const RUST_WASM = "tree-sitter-rust.wasm";
export const RUST_EXTENSIONS = [".rs"];

const FUNCTION_KINDS = ["function_item", "closure_expression"];
const FLOW_BREAKS = new Set([
  "if_expression",
  "for_expression",
  "while_expression",
  "loop_expression",
  "match_expression",
  "match_arm",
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

/** Attribute names on an attribute_item, e.g. ["test"] for #[test]. */
function attributeNames(attr: SyntaxNode): string[] {
  const names: string[] = [];
  for (const d of attr.descendantsOfType("identifier") as SyntaxNode[]) {
    const t = nodeText(d);
    const last = t.split("::").pop() ?? t;
    if (last && !names.includes(last)) names.push(last);
  }
  return names;
}

/** Name a closure from its let-binding, e.g. `let f = |a| ...`. */
function closureName(child: SyntaxNode): string {
  const parent = child.parent as SyntaxNode | null;
  if (parent && parent.type === "let_declaration") {
    const pat = parent.childForFieldName("pattern");
    if (pat) return nodeText(pat);
  }
  return "<anonymous>";
}

/** Detail for one parameter node; null for self/destructured patterns. */
function rsParamDetail(param: SyntaxNode): ParamInfo | null {
  if (param.type !== "parameter") return null;
  const kids = param.namedChildren as SyntaxNode[];
  const nameNode = kids.find((k) => k.type === "identifier");
  if (!nameNode) return null;
  const typeNode = kids.find((k) => k !== nameNode);
  return {
    name: nodeText(nameNode),
    node: nameNode as SyntaxNode,
    booleanFlag: !!typeNode && nodeText(typeNode) === "bool",
  };
}

function isRustStubMacro(node: SyntaxNode): boolean {
  return node.type === "macro_invocation" && /^(todo|unimplemented)!/.test(nodeText(node));
}

function isRustStubStmt(s: SyntaxNode): boolean {
  const inner =
    s.type === "expression_statement" && s.namedChildren.length > 0
      ? (s.namedChildren[0] as SyntaxNode)
      : s;
  return isRustStubMacro(inner);
}

interface RustScope {
  fnKind: "function" | "method";
  pending: string[];
}

function pushRustFnItem(out: RawFunction[], child: SyntaxNode, scope: RustScope): void {
  const nameNode = child.childForFieldName("name");
  const name = nameNode ? nodeText(nameNode) : "<anonymous>";
  const hasPub = (child.namedChildren as SyntaxNode[]).some(
    (c) => c.type === "visibility_modifier"
  );
  out.push({
    node: child,
    name,
    kind: scope.fnKind,
    exported: scope.fnKind === "method" ? hasPub : hasPub || scope.pending.length > 0,
    decorators: scope.pending,
  });
}

function nextRustFnKind(child: SyntaxNode, current: "function" | "method"): "function" | "method" {
  if (child.type === "function_item" || child.type === "closure_expression") return "function";
  return child.type === "impl_item" || child.type === "trait_item" ? "method" : current;
}

function rustParamsNode(fn: RawFunction): SyntaxNode | null {
  if (fn.node.type !== "closure_expression") return fn.node.childForFieldName("parameters");
  return (
    fn.node.childForFieldName("parameters") ??
    (fn.node.namedChildren as SyntaxNode[]).find((c) => c.type === "closure_parameters") ??
    null
  );
}

function rustNonSelfParams(fn: RawFunction): SyntaxNode[] {
  const params = rustParamsNode(fn);
  if (!params) return [];
  const children = params.namedChildren as SyntaxNode[];
  const first = children[0];
  const skipFirst =
    first &&
    fn.kind === "method" &&
    (first.type === "self_parameter" || first.type === "self");
  return skipFirst ? children.slice(1) : children;
}

const RUST_EXPORTED_KINDS: Record<string, string> = {
  struct_item: "struct",
  enum_item: "enum",
  union_item: "union",
  trait_item: "trait",
  type_item: "type",
};

function maybeRustExportedType(c: SyntaxNode): ExportedType | null {
  const kind = RUST_EXPORTED_KINDS[c.type as string];
  if (!kind) return null;
  const isPub = (c.namedChildren as SyntaxNode[]).some((k) => k.type === "visibility_modifier");
  if (!isPub) return null;
  const nameNode = c.childForFieldName("name");
  return nameNode ? { name: nodeText(nameNode), node: c, kind } : null;
}

export const rustAdapter: LangAdapter = {
  id: "rust",
  functionKinds: FUNCTION_KINDS,

  discover(tree: SyntaxTree): RawFunction[] {
    const out: RawFunction[] = [];
    const visit = (node: SyntaxNode, fnKind: "function" | "method") => {
      let pending: string[] = [];
      for (const child of node.namedChildren as SyntaxNode[]) {
        if (child.type === "attribute_item") {
          pending = pending.concat(attributeNames(child));
          continue;
        }
        if (child.type === "function_item") pushRustFnItem(out, child, { fnKind, pending });
        else if (child.type === "closure_expression") {
          out.push({ node: child, name: closureName(child), kind: "lambda", exported: false, decorators: [] });
        }
        pending = [];
        visit(child, nextRustFnKind(child, fnKind));
      }
    };
    visit(tree.rootNode, "function");
    return out;
  },

  paramsOf(fn: RawFunction): number {
    return rustNonSelfParams(fn).filter((c) => c.type === "parameter").length;
  },

  /** Per-parameter detail for many-params / flag-argument checks. */
  paramInfo(fn: RawFunction): ParamInfo[] {
    const out: ParamInfo[] = [];
    for (const c of rustNonSelfParams(fn)) {
      const detail = rsParamDetail(c);
      if (detail) out.push(detail);
    }
    return out;
  },

  /** Simple `let x = ...` patterns; destructuring is skipped. */
  localNames(fn: RawFunction): DeclaredName[] {
    const out: DeclaredName[] = [];
    walkBody(this, fn, (node) => {
      // `let x = ...`: only simple identifier patterns, never destructuring
      if (node.type !== "let_declaration") return;
      const id = (node.namedChildren as SyntaxNode[]).find((k) => k.type === "identifier");
      if (id) out.push({ name: nodeText(id), node: id as SyntaxNode });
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

  /** `pub` structs, enums, unions, traits and type aliases. */
  exportedTypes(tree: SyntaxTree): ExportedType[] {
    const out: ExportedType[] = [];
    const rec = (node: SyntaxNode): void => {
      for (const c of node.namedChildren as SyntaxNode[]) {
        const exp = maybeRustExportedType(c);
        if (exp) out.push(exp);
        rec(c);
      }
    };
    rec(tree.rootNode);
    return out;
  },

  /** Leading `///` (or `//`) doc comment on the item. */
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
  // else_clause is special-cased in complexity.ts; no elif_clause in Rust.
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
    // `?` is a branch: Ok path vs early-return path. Mirrors python's
    // ternary policy (+1 cyclomatic, +(1+nesting) cognitive).
    if (node.type === "try_expression") return 1;
    return 0;
  },
  isReturn(node: SyntaxNode): boolean {
    return node.type === "return_expression";
  },
  callKinds: ["call_expression"],
  callName(call: SyntaxNode): string | null {
    const fn = call.childForFieldName("function");
    if (!fn) return null;
    if (fn.type === "identifier") return nodeText(fn);
    if (fn.type === "field_expression") {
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
    if (!body || hasExplicitNoopComment(fn.node)) return { stub: false, detail: "" };
    if (body.type !== "block") {
      return isRustStubMacro(body)
        ? { stub: true, detail: "todo!/unimplemented! macro" }
        : { stub: false, detail: "" };
    }
    const stmts = (body.namedChildren as SyntaxNode[]).filter(
      (s) => s.type !== "line_comment" && s.type !== "block_comment"
    );
    if (stmts.length === 0) return { stub: true, detail: "empty body" };
    if (stmts.length === 1 && isRustStubStmt(stmts[0])) {
      return { stub: true, detail: "todo!/unimplemented! macro" };
    }
    return { stub: false, detail: "" };
  },

  catchKinds: [], // Rust has no exceptions
  isEmptyCatch(_node: SyntaxNode): boolean {
    return false;
  },

  returnKinds: ["return_expression"],
  isPlaceholderReturn(_node: SyntaxNode): boolean {
    return false; // no strong idiom; None/Default are legitimate contracts
  },

  // --- smells ---
  numberKinds: ["integer_literal", "float_literal"],
  numberValue(node: SyntaxNode): number | null {
    const t = nodeText(node)
      .replace(/_/g, "")
      .replace(/(i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize|f32|f64)$/, "");
    const v = Number(t);
    return Number.isFinite(v) ? v : null;
  },
  isNamedConstant(node: SyntaxNode): boolean {
    // const MAX: i32 = 5;   static MAX: i32 = 5;
    const item = ancestor(node, (n) => n.type === "const_item" || n.type === "static_item");
    if (!item) return false;
    const nameNode = item.childForFieldName("name");
    return !!nameNode && /^[A-Z][A-Z0-9_]*$/.test(nodeText(nameNode));
  },
  blockKinds: ["block"],
  jumpKinds: ["return_expression", "break_expression", "continue_expression"],
  commentKind: "line_comment",
  identifierKinds: ["identifier", "field_identifier"],
  attributeKind: "field_expression",
};
