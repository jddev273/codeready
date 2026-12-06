// Language adapter: everything language-specific lives here so the metric
// walkers in ../metrics, ../completeness and ../smells stay generic.
import Parser = require("web-tree-sitter");
import { Finding, FindingKind, LanguageId, Severity } from "../model";

/** Parameters for building a normalized Finding at an AST node. */
export interface NodeFindingInput {
  kind: FindingKind;
  file: string;
  node: SyntaxNode;
  message: string;
  severity: Severity;
  evidence: Finding["evidence"];
  functionId?: string;
}

/** Construct a Finding anchored at the start position of `node`. */
export function makeNodeFinding(input: NodeFindingInput): Finding {
  return {
    kind: input.kind,
    file: input.file,
    line: startLine(input.node),
    column: input.node.startPosition.column as number,
    message: input.message,
    functionId: input.functionId,
    severity: input.severity,
    evidence: input.evidence,
  };
}

/** AST node handle from web-tree-sitter. */
export type SyntaxNode = Parser.SyntaxNode;

/** A parsed tree-sitter tree, as returned by the parser. */
export type SyntaxTree = Parser.Tree;

/**
 * Stable numeric identity of a node. web-tree-sitter 0.21's bundled typings
 * omit `SyntaxNode.id`, but the runtime node carries it. Node identity must
 * always be compared by id, never by wrapper object reference: wrappers are
 * not guaranteed to be the same object across accesses.
 */
export function nodeId(node: SyntaxNode): number {
  return (node as SyntaxNode & { id: number }).id;
}

/** Discovered function, method, arrow, or lambda AST entry. */
export interface RawFunction {
  node: SyntaxNode;
  name: string;
  kind: "function" | "method" | "arrow" | "lambda";
  /**
   * Publicly visible API surface (not an internal helper). Also exempts the
   * function from dead-code checks — internal helpers are wired elsewhere.
   */
  exported: boolean;
  /** Decorator names, e.g. ["abstractmethod", "require_POST"]. */
  decorators: string[];
}

/** One exported/public type declaration (class, interface, struct, enum). */
export interface ExportedType {
  name: string;
  node: SyntaxNode;
  kind: string;
}

/** One declared parameter: its name plus whether it's a boolean flag. */
export interface ParamInfo {
  name: string;
  node: SyntaxNode;
  /** Boolean-typed (typed languages) or defaults to a true/false literal. */
  booleanFlag: boolean;
}

/** One locally declared variable name. */
export interface DeclaredName {
  name: string;
  node: SyntaxNode;
}

/** Contract implemented by each language's tree-sitter adapter. */
export interface LangAdapter {
  id: LanguageId;
  /** Node types that start a new function boundary. */
  functionKinds: string[];
  /** All top-level function-ish nodes, including class methods. */
  discover(tree: SyntaxTree): RawFunction[];
  paramsOf(fn: RawFunction): number;
  /** Per-parameter detail for many-params / flag-argument checks. */
  paramInfo(fn: RawFunction): ParamInfo[];
  /** Locally declared variable names: direct declarators only, never nested functions. */
  localNames(fn: RawFunction): DeclaredName[];
  /** Exported/public type declarations: classes, interfaces, structs, enums. */
  exportedTypes(tree: SyntaxTree): ExportedType[];
  /** Leading doc comment (JSDoc, docstring, ///, # ...) on a declaration. */
  hasDocComment(node: SyntaxNode): boolean;
  /** The block/statement_block body node, or null. */
  bodyOf(fn: RawFunction): SyntaxNode | null;
  displayName(fn: RawFunction): string;

  // --- complexity ---
  /** +1 +nesting, and children are walked one level deeper. */
  isFlowBreak(node: SyntaxNode): boolean;
  /** elif / else: +1 flat, no deeper nesting for children. */
  isFlatBreak(node: SyntaxNode): boolean;
  /** Boolean operator chains get special flattening treatment. */
  isBoolChain(node: SyntaxNode): boolean;
  /** Flattened operator list for a bool chain, e.g. ["&&","&&","||"]. */
  boolOps(node: SyntaxNode): string[];
  /** Extra McCabe points for nodes that aren't flow breaks (rare). */
  extraCyclomatic(node: SyntaxNode): number;
  isReturn(node: SyntaxNode): boolean;
  callKinds: string[];
  /** The called name for a call node (identifier or attribute property). */
  callName(call: SyntaxNode): string | null;

  // --- completeness ---
  /** Function body is a stub: pass-only, ..., raise NotImplementedError, empty {}. */
  isStubBody(fn: RawFunction): { stub: boolean; detail: string };
  catchKinds: string[];
  /** Catch/except clause with an empty (or pass-only) body. */
  isEmptyCatch(node: SyntaxNode): boolean;
  returnKinds: string[];
  /** Return statement yielding an "empty" placeholder value. */
  isPlaceholderReturn(node: SyntaxNode): boolean;

  // --- smells ---
  numberKinds: string[];
  numberValue(node: SyntaxNode): number | null;
  /** True if this number literal is a named constant declaration. */
  isNamedConstant(node: SyntaxNode): boolean;
  blockKinds: string[];
  jumpKinds: string[];
  commentKind: string;
  /** identifier-ish node kinds used for unused-function reference counting. */
  identifierKinds: string[];
  attributeKind: string | null;
  /**
   * Opt out of the poor_name check (questioned check; conservative adapters
   * exclude it). Default false — the check runs unless an adapter opts out.
   */
  skipPoorName?: boolean;
  /**
   * True when a function's signature is dictated by the platform and cannot
   * be refactored (C# [DllImport] P/Invoke, Rust extern "C", Java native).
   * many_params skips these — suggesting a parameter object for a Win32 API
   * signature is noise. Default: false.
   */
  isExternSignature?(fn: RawFunction): boolean;
}

/** Return raw source text of an AST node. */
export function nodeText(node: SyntaxNode): string {
  return node.text as string;
}

/** Return 1-based start line of an AST node. */
export function startLine(node: SyntaxNode): number {
  return (node.startPosition.row as number) + 1;
}

/** Return 1-based end line of an AST node. */
export function endLine(node: SyntaxNode): number {
  return (node.endPosition.row as number) + 1;
}

/** Strip surrounding quotes (and Python r/b/f/u prefixes) from a string literal. */
export function unquoteLiteral(t: string): string {
  const m = t.match(/^[rRbBfFuU]*('''|"""|'|")/);
  if (!m) return t;
  const q = m[1];
  let inner = t.slice(m[0].length);
  if (inner.endsWith(q)) inner = inner.slice(0, -q.length);
  return inner;
}

const INFER_TARGET_FIELDS: Record<string, string[]> = {
  variable_declarator: ["name", "left"],
  assignment_expression: ["name", "left"],
  assignment: ["left"],
  pair: ["key"],
};

/** Name anonymous functions from their assignment target, e.g. `const f = () => {}`. */
export function inferredName(child: SyntaxNode): string {
  const parent = child.parent as SyntaxNode | null;
  if (!parent) return "<anonymous>";
  const fields = INFER_TARGET_FIELDS[parent.type as string];
  if (!fields) return "<anonymous>";
  for (const f of fields) {
    const n = parent.childForFieldName(f);
    if (n) return nodeText(n as SyntaxNode);
  }
  return "<anonymous>";
}
/** Walk up ancestors until predicate matches. */
export function ancestor(
  node: SyntaxNode,
  pred: (n: SyntaxNode) => boolean
): SyntaxNode | null {
  let cur = node.parent;
  while (cur) {
    if (pred(cur)) return cur;
    cur = cur.parent;
  }
  return null;
}

const GUARD_CONTAINERS = new Set([
  "if_statement",
  "catch_clause",
  "except_clause",
  "except_group_clause",
]);

/**
 * True when `node` (a return statement) sits inside an `if` or a
 * catch/except handler — i.e. it is a guard-clause early return, not a
 * placeholder. Stops at function boundaries.
 */
export function insideGuardIf(
  node: SyntaxNode,
  functionKinds: string[]
): boolean {
  let cur = node.parent as SyntaxNode | null;
  while (cur) {
    const t = cur.type as string;
    if (functionKinds.includes(t)) return false;
    if (GUARD_CONTAINERS.has(t)) return true;
    cur = cur.parent as SyntaxNode | null;
  }
  return false;
}

const SATD_COMMENT_RE = /\b(TODO|FIXME|HACK|XXX)\b/i;

function hasDirectCommentMatching(node: SyntaxNode, pred: (text: string) => boolean): boolean {
  for (const c of node.children as SyntaxNode[]) {
    const t = c.type as string;
    if (t === "comment" || t === "line_comment" || t === "block_comment") {
      if (pred(nodeText(c))) return true;
    }
  }
  return false;
}

function hasCommentMatching(owner: SyntaxNode, pred: (text: string) => boolean): boolean {
  if (hasDirectCommentMatching(owner, pred)) return true;
  for (const c of owner.namedChildren as SyntaxNode[]) {
    if (hasDirectCommentMatching(c, pred)) return true;
  }
  return false;
}

/** True when a function/clause carries an intent comment rather than a SATD marker. */
export function hasIntentComment(owner: SyntaxNode): boolean {
  return hasCommentMatching(owner, (text) => !SATD_COMMENT_RE.test(text));
}

// A comment documents an intentional no-op only when it says so explicitly.
// An ordinary descriptive comment ("// Handle payment processing.") describes
// work the function was supposed to do — it is not evidence the empty body
// is deliberate, and must not exempt the function from stub detection.
const INTENT_NOOP_RE =
  /\b(deliberate(ly)?|intentional(ly)?|no[-\s]?op|by\s+design|does\s+nothing|on\s+purpose|left\s+(blank|empty)|empty\s+by\s+design)\b/i;

/** True when a function carries a comment explicitly documenting it as an intentional no-op (e.g. "deliberately empty", "deliberate no-op"). */
export function hasExplicitNoopComment(owner: SyntaxNode): boolean {
  return hasCommentMatching(owner, (text) => !SATD_COMMENT_RE.test(text) && INTENT_NOOP_RE.test(text));
}

/** True if the named sibling directly before `node` is a comment. */
export function prevSiblingIsComment(node: SyntaxNode): boolean {
  const parent = node.parent as SyntaxNode | null;
  if (!parent) return false;
  const sibs = parent.namedChildren as SyntaxNode[];
  const idx = sibs.findIndex((s) => nodeId(s) === nodeId(node));
  const prev = sibs[idx - 1] as SyntaxNode | undefined;
  if (!prev) return false;
  const t = prev.type as string;
  return t === "comment" || t.endsWith("_comment");
}

/** Walk a function body without descending into nested function boundaries. */
export function walkBody(
  adapter: LangAdapter,
  fn: RawFunction,
  visit: (node: SyntaxNode) => void
): void {
  const body = adapter.bodyOf(fn);
  if (!body) return;
  const rec = (node: SyntaxNode): void => {
    visit(node);
    for (const c of node.namedChildren as SyntaxNode[]) {
      if (adapter.functionKinds.includes(c.type)) continue;
      rec(c);
    }
  };
  rec(body);
}

/** True if `node` is inside a function other than `root`.
 *  Node wrappers are fresh objects per access — compare by id. */
export function insideNestedFunction(
  node: SyntaxNode,
  root: SyntaxNode,
  functionKinds: string[]
): boolean {
  const rootId = nodeId(root);
  let cur = node.parent;
  while (cur && nodeId(cur) !== rootId) {
    if (functionKinds.includes(cur.type)) return true;
    cur = cur.parent;
  }
  return false;
}

/** True if any named child of `node` has type `childType` matching `textMatch`. */
export function hasChildMatching(
  node: SyntaxNode,
  childType: string,
  textMatch: RegExp
): boolean {
  for (const c of node.namedChildren as SyntaxNode[]) {
    if (c.type === childType && textMatch.test(nodeText(c).trim())) return true;
  }
  return false;
}

/** True when `node` sits directly inside an `interface_declaration` rather than a class/struct. */
export function isInterfaceOwned(node: SyntaxNode, containerTypes: readonly string[]): boolean {
  const owner = ancestor(node, (n) => containerTypes.includes(n.type as string));
  return !!owner && owner.type === "interface_declaration";
}
