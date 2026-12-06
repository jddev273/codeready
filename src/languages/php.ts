// PHP adapter (tree-sitter-php).
//
// Deviations from the shared counting policy (all forced by grammar shape;
// complexity.ts is shared and untouched except one documented regex widening
// for the elif cyclomatic rule, see below):
// - `elseif` (one word) parses as `else_if_clause` — a flat break (+1
//   cognitive, +1 cyclomatic via the widened elif regex). `else if` (two
//   words) parses as else_clause > if_statement and takes the shared
//   hardcoded flat-elif path in complexity.ts.
// - `throw` is an expression in PHP (throw_expression), not a statement, so
//   unreachable-code-after-throw is not detected (jumpKinds can't see it at
//   statement level) and the stub idiom is `throw new X("not implemented")`
//   inside an expression_statement.
// - `??` parses as binary_expression; counted in bool chains per the
//   TypeScript-adapter policy.
// - `match` arms (match_conditional_expression) score like switch cases
//   (+1+nesting each); match_expression itself scores like switch_statement.
// - Calls come in three shapes: function_call_expression (function field),
//   member_call_expression ($this->m(), name field), scoped_call_expression
//   (A::m(), name field).
// - No export concept for functions: top-level functions are exported=false
//   so the unused-function check (info severity) applies; methods are exempt
//   like in every other adapter.
// - `__construct` with an empty body is idiomatic (property promotion does
//   the work), never a stub — mirrors the TS constructor exemption.
import { LangAdapter, RawFunction, SyntaxNode, SyntaxTree, nodeText, ancestor, hasChildMatching, hasIntentComment, hasExplicitNoopComment, ParamInfo, DeclaredName, ExportedType, walkBody, prevSiblingIsComment } from "./adapter";

/** True when a PHP parameter carries a bool type hint or boolean default. */
function isPhpBoolParam(param: SyntaxNode, varName: SyntaxNode): boolean {
  for (const k of param.namedChildren as SyntaxNode[]) {
    if (k === varName) continue;
    // `bool $x` type hint, or `= true` / `= false` default
    if (k.type === "primitive_type" && nodeText(k) === "bool") return true;
    if (k.type === "boolean") return true;
  }
  return false;
}

/** Detail for one parameter node; null when it has no variable name. */
function phpParamDetail(param: SyntaxNode): ParamInfo | null {
  const varName = (param.namedChildren as SyntaxNode[]).find(
    (k) => k.type === "variable_name"
  );
  if (!varName) return null;
  const name = nodeText(varName).replace(/^\$/, "");
  if (!name) return null;
  return { name, node: varName as SyntaxNode, booleanFlag: isPhpBoolParam(param, varName) };
}

/** PHP methods are public unless marked private/protected (default is public). */
function isPhpPublic(node: SyntaxNode): boolean {
  return !hasChildMatching(node, "visibility_modifier", /^(private|protected)$/);
}

const PHP_EXPORTED_KINDS: Record<string, string> = {
  class_declaration: "class",
  interface_declaration: "interface",
  trait_declaration: "trait",
  enum_declaration: "enum",
};

function maybePhpExportedType(c: SyntaxNode): ExportedType | null {
  const kind = PHP_EXPORTED_KINDS[c.type as string];
  if (!kind) return null;
  const nameNode = c.childForFieldName("name");
  const name = nameNode ? nodeText(nameNode) : "";
  return name ? { name, node: c, kind } : null;
}

function isPhpStubStatement(stmts: SyntaxNode[]): boolean {
  if (stmts.length !== 1) return false;
  const s = stmts[0];
  return (
    s.type === "expression_statement" &&
    (s.descendantsOfType(["throw_expression"]) as SyntaxNode[]).length > 0 &&
    /not implemented/i.test(nodeText(s))
  );
}

export const PHP_WASM = "tree-sitter-php.wasm";
export const PHP_EXTENSIONS = [".php"];

const FUNCTION_KINDS = [
  "function_definition",
  "method_declaration",
  "anonymous_function_creation_expression",
  "arrow_function",
];
const FLOW_BREAKS = new Set([
  "if_statement",
  "for_statement",
  "foreach_statement",
  "while_statement",
  "do_statement",
  "switch_statement",
  "match_expression",
  "case_statement",
  "match_conditional_expression",
  "catch_clause",
  // default_statement / match_default_expression: no points, mirrors switch_default
]);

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
  return n.type === "binary_expression" && (binOp(n) === "&&" || binOp(n) === "||" || binOp(n) === "??");
}

/** Name an anonymous function from its assignment target: `$f = function () {...}`. */
function phpInferredName(child: SyntaxNode): string {
  const parent = child.parent as SyntaxNode | null;
  if (!parent) return "<anonymous>";
  // PHP assignments are assignment_expression with a `left` field.
  if (parent.type === "assignment_expression") {
    const left = parent.childForFieldName("left");
    if (left) return nodeText(left as SyntaxNode).replace(/^\$/, "");
  }
  return "<anonymous>";
}

function phpDeclFunction(child: SyntaxNode): RawFunction {
  const nameNode = child.childForFieldName("name");
  const name = nameNode ? nodeText(nameNode as SyntaxNode) : "<anonymous>";
  const isMethod = child.type === "method_declaration";
  return {
    node: child,
    name,
    kind: isMethod ? "method" : "function",
    exported: isMethod ? isPhpPublic(child) : false,
    decorators: [],
  };
}

/** Build a RawFunction record for an anonymous or arrow PHP function. */
function phpLambdaFunction(child: SyntaxNode): RawFunction {
  return {
    node: child,
    name: phpInferredName(child),
    kind: child.type === "arrow_function" ? "arrow" : "lambda",
    exported: false,
    decorators: [],
  };
}

function phpFnCallName(call: SyntaxNode): string | null {
  const fn = call.childForFieldName("function");
  if (!fn) return null;
  if (fn.type === "name") return nodeText(fn);
  if (fn.type !== "qualified_name") return null;
  // \strlen("x") — the callee is the last `name` segment.
  const names = (fn.namedChildren as SyntaxNode[]).filter((c) => c.type === "name");
  const last = names[names.length - 1];
  return last ? nodeText(last as SyntaxNode) : null;
}

export const phpAdapter: LangAdapter = {
  id: "php",
  functionKinds: FUNCTION_KINDS,

  discover(tree: SyntaxTree): RawFunction[] {
    const out: RawFunction[] = [];
    const visit = (node: SyntaxNode) => {
      for (const child of node.namedChildren as SyntaxNode[]) {
        if (child.type === "function_definition" || child.type === "method_declaration") {
          out.push(phpDeclFunction(child));
        } else if (
          child.type === "anonymous_function_creation_expression" ||
          child.type === "arrow_function"
        ) {
          out.push(phpLambdaFunction(child));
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
      if (
        c.type === "simple_parameter" ||
        c.type === "variadic_parameter" ||
        c.type === "property_promotion_parameter"
      ) {
        count++;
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
      if (
        c.type !== "simple_parameter" &&
        c.type !== "variadic_parameter" &&
        c.type !== "property_promotion_parameter"
      )
        continue;
      const detail = phpParamDetail(c);
      if (detail) out.push(detail);
    }
    return out;
  },

  /** Plain `$x = ...` assignments; `$a->b` and `$a[0]` targets are skipped. */
  localNames(fn: RawFunction): DeclaredName[] {
    const out: DeclaredName[] = [];
    walkBody(this, fn, (node) => {
      // `$x = ...`: left side must be a plain variable, not `$a->b` or `$a[0]`
      if (node.type !== "assignment_expression") return;
      const left = node.childForFieldName("left");
      if (left && left.type === "variable_name") {
        const name = nodeText(left).replace(/^\$/, "");
        if (name) out.push({ name, node: left as SyntaxNode });
      }
    });
    return out;
  },

  bodyOf(fn: RawFunction): SyntaxNode | null {
    return fn.node.childForFieldName("body") ?? null;
  },

  /** Named classes, interfaces, traits and enums (anonymous skipped). */
  exportedTypes(tree: SyntaxTree): ExportedType[] {
    const out: ExportedType[] = [];
    const rec = (node: SyntaxNode): void => {
      for (const c of node.namedChildren as SyntaxNode[]) {
        const exp = maybePhpExportedType(c);
        if (exp) out.push(exp);
        rec(c);
      }
    };
    rec(tree.rootNode);
    return out;
  },

  /** Leading docblock on the declaration. */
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
  // `elseif` (one word) is else_if_clause; `else if` (two words) is handled
  // by the shared hardcoded else_clause branch in complexity.ts.
  isFlatBreak(node: SyntaxNode): boolean {
    return node.type === "else_if_clause";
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
  callKinds: ["function_call_expression", "member_call_expression", "scoped_call_expression"],
  callName(call: SyntaxNode): string | null {
    if (call.type === "function_call_expression") return phpFnCallName(call);
    // member_call_expression ($this->m()) and scoped_call_expression (A::m())
    // both carry the callee in the `name` field.
    const nameNode = call.childForFieldName("name");
    return nameNode ? nodeText(nameNode as SyntaxNode) : null;
  },

  // --- completeness ---
  isStubBody(fn: RawFunction): { stub: boolean; detail: string } {
    const body = this.bodyOf(fn);
    if (!body || body.type !== "compound_statement" || fn.name === "__construct") {
      return { stub: false, detail: "" };
    }
    if (hasExplicitNoopComment(fn.node)) return { stub: false, detail: "" };
    const stmts = (body.namedChildren as SyntaxNode[]).filter((s) => s.type !== "comment");
    if (stmts.length === 0) return { stub: true, detail: "empty body" };
    if (isPhpStubStatement(stmts)) return { stub: true, detail: "throws not-implemented" };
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
    // `return null`, `return false`, `return []` in a non-trivial function
    // read as unfinished placeholder code. Only `[]` mirrors the TS/Go
    // empty-collection policy; null/false are included per the PHP track
    // spec (info severity, functions > 8 lines only).
    if (node.namedChildCount === 0) return false;
    const t = nodeText(node.namedChildren[0] as SyntaxNode).trim();
    return t === "null" || t === "false" || t === "[]";
  },

  // --- smells ---
  numberKinds: ["integer", "float"],
  numberValue(node: SyntaxNode): number | null {
    const t = nodeText(node).replace(/_/g, "");
    const v = Number(t); // handles 0x/0b/0o via Number
    return Number.isFinite(v) ? v : null;
  },
  isNamedConstant(node: SyntaxNode): boolean {
    // const MAX_RETRIES = 5  (also class constants: const_element under const_declaration)
    const el = ancestor(node, (n) => n.type === "const_element");
    if (!el) return false;
    const nameNode = (el.namedChildren as SyntaxNode[]).find((c) => c.type === "name");
    return !!nameNode && /^[A-Z][A-Z0-9_]*$/.test(nodeText(nameNode));
  },
  blockKinds: ["compound_statement"],
  // throw is an expression in PHP, invisible at statement level — see header.
  jumpKinds: ["return_statement", "break_statement", "continue_statement"],
  commentKind: "comment",
  // `name` covers function names, call callees, method names, and the inner
  // name of $variables; member_access_expression properties are `name` nodes
  // too, so attributeKind stays null.
  identifierKinds: ["name"],
  attributeKind: null,
};
