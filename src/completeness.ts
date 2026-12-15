// Completeness: the "definition of done" layer. SATD density, stubs,
// empty catch blocks, placeholder returns. Evidence tier: [codeready].
import { Finding, Severity } from "./model";
import {
  LangAdapter,
  RawFunction,
  SyntaxNode,
  SyntaxTree,
  insideNestedFunction,
  makeNodeFinding,
  nodeText,
} from "./languages/adapter";

const SATD_RE = /\b(TODO|FIXME|HACK|XXX)\b/i;

/** Output of completeness analysis for a single file. */
export interface CompletenessResult {
  findings: Finding[];
  satdCount: number;
  stubCount: number;
  readiness: number;
}

type FnInfo = { raw: RawFunction; id: string; loc: number };
type EmitFn = (
  kind: Finding["kind"],
  node: SyntaxNode,
  opts: { message: string; severity: Severity; functionId?: string }
) => boolean;

/** Config-driven check options for one file (resolved by checkOptionsFor in external/config). */
export interface CompletenessOptions {
  satdAllow?: RegExp;
  off: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
  severity: Partial<Record<string, Severity>>;
}

/** A kind silenced for this file: turned off, or excluded by a path glob. */
function silenced(options: CompletenessOptions | undefined, kind: string): boolean {
  return options !== undefined && (options.off.has(kind) || options.excluded.has(kind));
}

function emitAll<T>(
  items: Iterable<T>,
  emit: EmitFn,
  build: (item: T) => { kind: Finding["kind"]; node: SyntaxNode; message: string; severity: Severity; functionId?: string } | null
): number {
  let count = 0;
  for (const item of items) {
    const spec = build(item);
    if (!spec) continue;
    if (emit(spec.kind, spec.node, spec)) count++;
  }
  return count;
}

function satdSpec(c: SyntaxNode, adapter: LangAdapter) {
  const text = nodeText(c);
  const prose = adapter.id === "rust" && /^\s*\/\/[!/]/.test(text)
    ? text.replace(/\btodo!(?=\s*[(\[{])/g, "")
    : text;
  const m = prose.match(SATD_RE);
  if (!m) return null;
  const msg = `SATD marker "${m[1].toUpperCase()}": ${nodeText(c).trim().slice(0, 80)}`;
  return { kind: "satd" as const, node: c, message: msg, severity: "info" as const };
}

function stubSpec(adapter: LangAdapter, fn: FnInfo) {
  const { stub, detail } = adapter.isStubBody(fn.raw);
  if (!stub) return null;
  const message = `stub ${fn.raw.kind} "${fn.raw.name}": ${detail}`;
  return { kind: "stub" as const, node: fn.raw.node, message, severity: "warning" as const, functionId: fn.id };
}

function catchSpec(adapter: LangAdapter, clause: SyntaxNode) {
  if (!adapter.isEmptyCatch(clause)) return null;
  return { kind: "empty_catch" as const, node: clause, message: "empty exception handler swallows errors silently", severity: "warning" as const };
}

function placeholderSpec(adapter: LangAdapter, fn: FnInfo, ret: SyntaxNode) {
  if (insideNestedFunction(ret, fn.raw.node, adapter.functionKinds)) return null;
  if (!adapter.isPlaceholderReturn(ret)) return null;
  const message = `placeholder return in "${fn.raw.name}" (${fn.loc} lines) — looks unfinished`;
  return { kind: "placeholder_return" as const, node: ret, message, severity: "info" as const, functionId: fn.id };
}

// Return values that mean "nothing here yet" when one is the entire body:
// empty collections and the null/empty-string sentinels of each language.
// Numeric and boolean literals are deliberately absent: a sole
// `return 0` / `return false` is the standard shape of a finished constant
// predicate (this codebase's own adapters implement interface methods that
// way), so it cannot be told apart from a placeholder.
const EMPTY_LITERAL_RETURNS = new Set([
  "[]", "{}", "null", "None", "nil", "undefined", "\"\"", "''",
]);

/** The function's only statement, when the body has exactly one (comments aside). */
function soleStatement(adapter: LangAdapter, fn: FnInfo): SyntaxNode | null {
  const body = adapter.bodyOf(fn.raw);
  if (!body) return null;
  const stmts = (body.namedChildren as SyntaxNode[]).filter((s) => s.type !== "comment");
  return stmts.length === 1 ? stmts[0] : null;
}

function isEmptyLiteralReturn(adapter: LangAdapter, ret: SyntaxNode): boolean {
  if (adapter.isPlaceholderReturn(ret)) return true;
  if (ret.namedChildCount === 0) return false;
  const val = ret.namedChildren[0] as SyntaxNode;
  return EMPTY_LITERAL_RETURNS.has(nodeText(val).trim());
}

function soleLiteralSpec(fn: FnInfo, ret: SyntaxNode) {
  const message =
    `placeholder return in "${fn.raw.name}" (${fn.loc} lines) — ` +
    `sole statement returns an empty literal, looks unfinished`;
  return { kind: "placeholder_return" as const, node: ret, message, severity: "info" as const, functionId: fn.id };
}

// Regardless of size, a function whose ONLY statement returns an empty
// literal is the classic unfinished shape (`return []` and nothing else).
// Multi-statement and conditional returns stay with the adapter rules, so
// guard clauses and real logic are not flagged here. Returns null when the
// general pass already reported this return.
function solePlaceholderSpec(adapter: LangAdapter, fn: FnInfo) {
  const sole = soleStatement(adapter, fn);
  if (!sole || !adapter.returnKinds.includes(sole.type as string)) return null;
  if (!isEmptyLiteralReturn(adapter, sole)) return null;
  if (fn.loc > 8 && adapter.isPlaceholderReturn(sole)) return null;
  return placeholderSpec(adapter, fn, sole) ?? soleLiteralSpec(fn, sole);
}

function collectPlaceholderReturns(adapter: LangAdapter, functions: FnInfo[], emit: EmitFn): number {
  let count = 0;
  for (const fn of functions) {
    if (fn.loc > 8) {
      const rets = fn.raw.node.descendantsOfType(adapter.returnKinds) as SyntaxNode[];
      count += emitAll(rets, emit, (ret) => placeholderSpec(adapter, fn, ret));
    }
    const sole = solePlaceholderSpec(adapter, fn);
    if (sole) count += emitAll([sole.node], emit, () => sole);
  }
  return count;
}

/** Inputs for completeness analysis on one parsed file. */
export interface CompletenessInput {
  adapter: LangAdapter;
  tree: SyntaxTree;
  file: string;
  functions: FnInfo[];
  /** Config check options for this file: allowed SATD pattern, off/excluded kinds, severity overrides. */
  checks?: CompletenessOptions;
}

/** The four completeness counts for one file, before the readiness formula is applied. */
interface CompletenessCounts {
  satdCount: number;
  stubCount: number;
  emptyCatch: number;
  placeholder: number;
}

function runCompletenessPasses(input: CompletenessInput, emit: EmitFn): CompletenessCounts {
  const root = input.tree.rootNode as SyntaxNode;
  const checks = input.checks;
  const satdCount = emitAll(
    root.descendantsOfType(input.adapter.commentKind) as SyntaxNode[],
    emit,
    (c) => (checks?.satdAllow?.test(nodeText(c)) ? null : satdSpec(c, input.adapter))
  );
  const stubCount = emitAll(input.functions, emit, (fn) => stubSpec(input.adapter, fn));
  const emptyCatch = emitAll(
    root.descendantsOfType(input.adapter.catchKinds) as SyntaxNode[],
    emit,
    (c) => catchSpec(input.adapter, c)
  );
  const placeholder = collectPlaceholderReturns(input.adapter, input.functions, emit);
  return { satdCount, stubCount, emptyCatch, placeholder };
}

/** Analyze one file for stubs, SATD markers, empty catches, and placeholder returns. */
export function analyzeCompleteness(input: CompletenessInput): CompletenessResult {
  const findings: Finding[] = [];
  const checks = input.checks;
  const emit: EmitFn = (kind, node, opts) => {
    if (silenced(checks, kind)) return false;
    const severity = checks?.severity[kind] ?? opts.severity;
    findings.push(makeNodeFinding({ kind, file: input.file, node, evidence: "codeready", ...opts, severity }));
    return true;
  };
  const counts = runCompletenessPasses(input, emit);
  const readiness = Math.max(
    0,
    100 - 12 * counts.stubCount - 4 * counts.satdCount - 6 * counts.emptyCatch - 4 * counts.placeholder
  );
  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  return { findings, satdCount: counts.satdCount, stubCount: counts.stubCount, readiness };
}
