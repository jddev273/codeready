// Compare gate: before/after analysis with task-aware verdicts.
import { AnalysisResult, FunctionMetrics, GateResult, GateVerdict, Finding } from "./model";

/** Supported task profiles controlling `compare` gate strictness. */
export type CompareTask =
  | "feature_addition"
  | "refactor"
  | "bugfix"
  | "ai_generated_review";

/** Structured diff and verdict produced by comparing two AnalysisResults. */
export interface CompareResult {
  task: CompareTask;
  before: { files: number; loc: number; functions: number; readiness: number };
  after: { files: number; loc: number; functions: number; readiness: number };
  complexityDelta: number;
  cognitiveDelta: number;
  newFindings: Finding[];
  resolvedFindings: Finding[];
  completenessDelta: { stubs: number; satd: number };
  gate: GateResult;
}

function fnKey(f: FunctionMetrics): string {
  return `${f.file}::${f.className ?? ""}::${f.name}`;
}

/** Group functions by key, retaining duplicates (overloads, duplicate declarations) in source order. */
function indexFunctions(r: AnalysisResult): Map<string, FunctionMetrics[]> {
  const map = new Map<string, FunctionMetrics[]>();
  for (const file of r.files) {
    for (const fn of file.functions) {
      const arr = map.get(fnKey(fn)) ?? [];
      arr.push(fn);
      map.set(fnKey(fn), arr);
    }
  }
  return map;
}

function afterKeyDeltas(
  bList: FunctionMetrics[],
  aList: FunctionMetrics[]
): { cc: number; cog: number } {
  let cc = 0;
  let cog = 0;
  aList.forEach((a, i) => {
    const b = bList[i];
    cc += b ? a.cyclomatic - b.cyclomatic : a.cyclomatic - 1;
    cog += b ? a.cognitive - b.cognitive : a.cognitive;
  });
  return { cc, cog };
}

function removedKeyDeltas(
  bList: FunctionMetrics[],
  aCount: number
): { cc: number; cog: number } {
  let cc = 0;
  let cog = 0;
  bList.forEach((b, i) => {
    if (i >= aCount) {
      cc -= b.cyclomatic - 1;
      cog -= b.cognitive;
    }
  });
  return { cc, cog };
}

function computeComplexityDeltas(
  beforeFns: Map<string, FunctionMetrics[]>,
  afterFns: Map<string, FunctionMetrics[]>
): { complexityDelta: number; cognitiveDelta: number } {
  let cc = 0;
  let cog = 0;
  for (const [key, aList] of afterFns) {
    const d = afterKeyDeltas(beforeFns.get(key) ?? [], aList);
    cc += d.cc;
    cog += d.cog;
  }
  for (const [key, bList] of beforeFns) {
    const d = removedKeyDeltas(bList, afterFns.get(key)?.length ?? 0);
    cc += d.cc;
    cog += d.cog;
  }
  return { complexityDelta: cc, cognitiveDelta: cog };
}

interface BucketEntry {
  finding: Finding;
  matched: boolean;
}

function nearestByMessage(bucket: BucketEntry[], target: Finding): BucketEntry | undefined {
  let best: BucketEntry | undefined;
  let bestDist = Infinity;
  for (const e of bucket) {
    if (e.matched || e.finding.message !== target.message) continue;
    const dist = Math.abs(e.finding.line - target.line);
    if (dist < bestDist) {
      bestDist = dist;
      best = e;
    }
  }
  return best;
}

function findMatchingEntry(
  bucket: BucketEntry[] | undefined,
  target: Finding
): BucketEntry | undefined {
  if (!bucket) return undefined;
  const exact = bucket.find(
    (e) => !e.matched && e.finding.line === target.line && e.finding.message === target.message
  );
  return exact ?? nearestByMessage(bucket, target);
}

function bucketBeforeFindings(before: AnalysisResult): Map<string, BucketEntry[]> {
  const buckets = new Map<string, BucketEntry[]>();
  for (const file of before.files) {
    for (const f of file.findings) {
      const k = `${f.file}::${f.kind}`;
      const arr = buckets.get(k) ?? [];
      arr.push({ finding: f, matched: false });
      buckets.set(k, arr);
    }
  }
  return buckets;
}

function unmatchedEntries(buckets: Map<string, BucketEntry[]>): Finding[] {
  const out: Finding[] = [];
  for (const arr of buckets.values()) {
    for (const e of arr) if (!e.matched) out.push(e.finding);
  }
  return out;
}

function diffFindings(
  before: AnalysisResult,
  after: AnalysisResult
): { newFindings: Finding[]; resolvedFindings: Finding[] } {
  const buckets = bucketBeforeFindings(before);
  const newFindings: Finding[] = [];
  for (const file of after.files) {
    for (const f of file.findings) {
      const match = findMatchingEntry(buckets.get(`${f.file}::${f.kind}`), f);
      if (match) match.matched = true;
      else newFindings.push(f);
    }
  }
  const resolvedFindings = unmatchedEntries(buckets);
  const cmp = (a: Finding, b: Finding) =>
    a.file.localeCompare(b.file) || a.line - b.line || a.kind.localeCompare(b.kind);
  newFindings.sort(cmp);
  resolvedFindings.sort(cmp);
  return { newFindings, resolvedFindings };
}

function deltaStr(n: number): string {
  return n >= 0 ? `+${n}` : `${n}`;
}

interface GateEvalCtx {
  task: CompareTask;
  after: AnalysisResult;
  afterMissingRequired: number;
  afterParseErrors: number;
  afterNoAnalyzable: number;
  newSevereCount: number;
  complexityDelta: number;
  cognitiveDelta: number;
  completenessDelta: { stubs: number; satd: number };
  resolvedCount: number;
}

function evalFeatureTask(
  ctx: GateEvalCtx,
  fail: (r: string) => void,
  warn: (r: string) => void
): void {
  if (ctx.newSevereCount > 0) fail(`${ctx.newSevereCount} new warning/fail-level finding(s) introduced`);
  if (ctx.completenessDelta.stubs > 0 || ctx.completenessDelta.satd > 0) {
    fail(`completeness regressed: +${ctx.completenessDelta.stubs} stubs, +${ctx.completenessDelta.satd} SATD`);
  }
  if (ctx.complexityDelta > 20) warn(`net cyclomatic complexity +${ctx.complexityDelta} — large for one change`);
}

function evalRefactorTask(ctx: GateEvalCtx, fail: (r: string) => void): void {
  if (ctx.complexityDelta > 0) fail(`refactor increased total cyclomatic complexity by +${ctx.complexityDelta}`);
  if (ctx.cognitiveDelta > 0) fail(`refactor increased total cognitive complexity by +${ctx.cognitiveDelta}`);
  if (ctx.newSevereCount > 0) fail(`${ctx.newSevereCount} new warning/fail-level finding(s) introduced`);
}

function evaluateAiReview(after: AnalysisResult, newSevereCount: number, fail: (r: string) => void): void {
  const f = after.summary.findings;
  if (f.stub > 0) fail(`${f.stub} stub(s) remain — generated code must be complete`);
  if (f.satd > 0) fail(`${f.satd} SATD marker(s) remain`);
  if (f.unused_function + f.unreachable_code > 0) {
    fail(`${f.unused_function + f.unreachable_code} dead-code finding(s) — generated code must be clean`);
  }
  if (f.duplication > 0) {
    fail(`${f.duplication} duplicated block(s) (${after.summary.duplicationRate}% of lines) — generated code must not copy-paste`);
  }
  const sec = f.hardcoded_secret + f.dangerous_call + f.sql_injection;
  if (sec > 0) fail(`${sec} security finding(s) — generated code must be clean`);
  if (newSevereCount > 0) fail(`${newSevereCount} new warning/fail-level finding(s)`);
}

// A missing required tool in the after snapshot is a fail state, not a
// regression delta: it fails even when it was equally missing before.
function failOnMissingRequired(ctx: GateEvalCtx, fail: (r: string) => void): void {
  if (ctx.afterMissingRequired <= 0) return;
  fail(
    `${ctx.afterMissingRequired} required tool(s) not installed in the after snapshot ` +
      `(missing_required_tool) — required-tool state fails the gate regardless of the diff`
  );
}

// Analysis validity is not a regression delta either: an after snapshot
// that could not be parsed, or contains nothing analyzable, was never
// actually verified — it fails even when the before snapshot was identical.
function failOnInvalidAfter(ctx: GateEvalCtx, fail: (r: string) => void): void {
  failOnMissingRequired(ctx, fail);
  if (ctx.afterParseErrors > 0) {
    fail(
      `${ctx.afterParseErrors} parse error(s) in the after snapshot (parse_error) — ` +
        `an unparseable tree fails the comparison regardless of the diff`
    );
  }
  if (ctx.afterNoAnalyzable > 0) {
    fail(
      `the after snapshot contains no analyzable files (no_analyzable_files) — ` +
        `an empty tree fails the comparison regardless of the diff`
    );
  }
}

function evaluateTaskGate(ctx: GateEvalCtx): GateResult {
  const reasons: string[] = [];
  let verdict: GateVerdict = "pass";
  const fail = (r: string) => { verdict = "fail"; reasons.push(r); };
  const warn = (r: string) => { if (verdict === "pass") verdict = "warning"; reasons.push(r); };

  failOnInvalidAfter(ctx, fail);
  if (ctx.task === "feature_addition") evalFeatureTask(ctx, fail, warn);
  else if (ctx.task === "refactor") evalRefactorTask(ctx, fail);
  else if (ctx.task === "bugfix" && ctx.newSevereCount > 0) {
    fail(`${ctx.newSevereCount} new warning/fail-level finding(s) in touched code`);
  } else if (ctx.task === "ai_generated_review") evaluateAiReview(ctx.after, ctx.newSevereCount, fail);

  if (verdict === "pass" && reasons.length === 0) {
    reasons.push(`clean: ΔCC ${deltaStr(ctx.complexityDelta)}, Δcognitive ${deltaStr(ctx.cognitiveDelta)}, ${ctx.resolvedCount} finding(s) resolved`);
  }
  return { verdict, reasons };
}

function slimSummary(r: AnalysisResult) {
  return {
    files: r.summary.files,
    loc: r.summary.loc,
    functions: r.summary.functions,
    readiness: r.summary.readiness,
  };
}

function buildGateInput(ctx: {
  before: AnalysisResult;
  after: AnalysisResult;
  task: CompareTask;
  deltas: ReturnType<typeof computeComplexityDeltas>;
}) {
  const { before, after, task, deltas } = ctx;
  const { newFindings, resolvedFindings } = diffFindings(before, after);
  const newSevere = newFindings.filter((f) => f.severity === "warning" || f.severity === "fail");
  const completenessDelta = {
    stubs: after.summary.findings.stub - before.summary.findings.stub,
    satd: after.summary.findings.satd - before.summary.findings.satd,
  };
  const gate = evaluateGate({
    after, task, deltas, newSevereCount: newSevere.length, completenessDelta,
    resolvedCount: resolvedFindings.length,
  });
  return { newFindings, resolvedFindings, completenessDelta, gate };
}

/** Parse failures in the after snapshot (partial parses warn; they are not failures and do not count). */
function failParseErrors(after: AnalysisResult): number {
  return after.files.reduce(
    (n, f) => n + f.findings.filter((x) => x.kind === "parse_error" && x.severity === "fail").length,
    0
  );
}

function evaluateGate(ctx: {
  after: AnalysisResult;
  task: CompareTask;
  deltas: ReturnType<typeof computeComplexityDeltas>;
  newSevereCount: number;
  completenessDelta: { stubs: number; satd: number };
  resolvedCount: number;
}): GateResult {
  const { after, task, deltas } = ctx;
  return evaluateTaskGate({
    task, after,
    afterMissingRequired: after.summary.findings.missing_required_tool,
    afterParseErrors: failParseErrors(after),
    afterNoAnalyzable: after.summary.findings.no_analyzable_files,
    newSevereCount: ctx.newSevereCount, ...deltas,
    completenessDelta: ctx.completenessDelta, resolvedCount: ctx.resolvedCount,
  });
}

/** Compare before/after analyses and compute the task-aware gate verdict. */
export function compareAnalyses(
  before: AnalysisResult,
  after: AnalysisResult,
  task: CompareTask
): CompareResult {
  const deltas = computeComplexityDeltas(indexFunctions(before), indexFunctions(after));
  const extra = buildGateInput({ before, after, task, deltas });
  return {
    task,
    before: slimSummary(before),
    after: slimSummary(after),
    ...deltas,
    ...extra,
  };
}
