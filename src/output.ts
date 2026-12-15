// Human-readable and JSON output formatting.
import {
  AnalysisResult,
  FileResult,
  Finding,
  FunctionMetrics,
  functionComplexityKey,
  GateVerdict,
  CodeReadyConfig,
  ToolMode,
} from "./model";
import { CompareResult } from "./compare";
import {
  complexityThresholds,
  ComplexityThresholds,
  loadConfig,
  readinessWarnBelow,
  resolveMode,
  ToolName,
} from "./external/config";
import { computeRiskHotspots } from "./git/risk";

const CC_WARN = 10;
const CC_FAIL = 15;
const COG_WARN = 15;

function isNative(x: { source?: string }): boolean {
  return !x.source || x.source === "codeready" || x.source === "coverage";
}

function nativeFindingVerdict(x: Finding): GateVerdict {
  if (!isNative(x)) return "pass";
  if (x.severity === "fail") {
    return x.evidence === "lore" ? "warning" : "fail";
  }
  return x.severity === "warning" ? "warning" : "pass";
}

const DEFAULT_THRESHOLDS: ComplexityThresholds = complexityThresholds({});

/** Gate level of a complexity pair: 0 pass, 1 warning, 2 fail. */
function complexityLevel(cyclomatic: number, cognitive: number, t: ComplexityThresholds): 0 | 1 | 2 {
  if (cyclomatic > t.cyclomaticFail || cognitive > t.cognitiveFail) return 2;
  return cyclomatic > t.cyclomaticWarn || cognitive > t.cognitiveWarn ? 1 : 0;
}

function levelVerdict(level: 0 | 1 | 2): GateVerdict {
  return level === 2 ? "fail" : level === 1 ? "warning" : "pass";
}

function functionGateVerdict(fn: FunctionMetrics, t: ComplexityThresholds = DEFAULT_THRESHOLDS): GateVerdict {
  return levelVerdict(complexityLevel(fn.cyclomatic, fn.cognitive, t));
}

/**
 * New-only complexity verdict for diff-scoped runs, comparing one
 * function against its HEAD counterpart. A function gates only when it
 * is new, or when a metric increased and its gate level did not improve:
 * crossing a threshold by growing gates, growing while already past the
 * fail threshold gates (worsened), and a function already over a
 * threshold at HEAD whose metrics are unchanged or lower does not gate
 * at all — the change did not make it worse.
 */
export function scopedFunctionVerdict(
  fn: FunctionMetrics,
  head: { cyclomatic: number; cognitive: number } | undefined,
  t: ComplexityThresholds = DEFAULT_THRESHOLDS
): GateVerdict {
  const cur = complexityLevel(fn.cyclomatic, fn.cognitive, t);
  if (cur === 0) return "pass";
  if (!head) return levelVerdict(cur);
  if (fn.cyclomatic <= head.cyclomatic && fn.cognitive <= head.cognitive) return "pass";
  return cur < complexityLevel(head.cyclomatic, head.cognitive, t) ? "pass" : levelVerdict(cur);
}

/**
 * Functions that fail the complexity gate in this result — under the
 * new-only rules when the run is diff-scoped and HEAD complexity was
 * recorded, under the raw thresholds otherwise. The hook lists these in
 * its block reason; the verdict paths below judge by the same rules.
 */
export function complexityGateFailures(r: AnalysisResult, t: ComplexityThresholds): FunctionMetrics[] {
  const head = r.scope ? r.headComplexity : undefined;
  const failures = r.files.flatMap((f) =>
    f.functions.filter((fn) =>
      head
        ? scopedFunctionVerdict(fn, head[functionComplexityKey(f.file, f.functions, fn)], t) === "fail"
        : functionGateVerdict(fn, t) === "fail"
    )
  );
  return failures.sort((a, b) => b.cyclomatic + b.cognitive - (a.cyclomatic + a.cognitive));
}

/** Combine per-item verdicts into one: any fail fails fast, warnings accumulate, else pass. */
export function combineVerdicts<T>(items: Iterable<T>, judge: (item: T) => GateVerdict): GateVerdict {
  let verdict: GateVerdict = "pass";
  for (const item of items) {
    const g = judge(item);
    if (g === "fail") return "fail";
    if (g === "warning") verdict = "warning";
  }
  return verdict;
}

/**
 * Evaluate the pass/warning/fail gate verdict for a single file. A
 * finding marked preExisting never gates (the mark exists only in
 * diff-scoped runs, where the gate judges the change, not the file's
 * history). When HEAD complexity is supplied, functions are judged by
 * the new-only rules instead of the raw thresholds.
 */
export function gateForFile(
  f: FileResult,
  t: ComplexityThresholds = DEFAULT_THRESHOLDS,
  head?: Record<string, { cyclomatic: number; cognitive: number }>
): GateVerdict {
  const fromFunctions = combineVerdicts(f.functions, (fn) =>
    head
      ? scopedFunctionVerdict(fn, head[functionComplexityKey(f.file, f.functions, fn)], t)
      : functionGateVerdict(fn, t)
  );
  if (fromFunctions === "fail") return "fail";
  const fromFindings = combineVerdicts(f.findings, (x) =>
    x.preExisting ? "pass" : nativeFindingVerdict(x)
  );
  if (fromFindings === "fail") return "fail";
  return fromFunctions === "warning" || fromFindings === "warning" ? "warning" : "pass";
}

/**
 * A new suppression, skipped test or test weakening inside a diff-scoped
 * run is a turn-local bypass of the gate: it fails the run even at
 * warning severity. Full-tree runs report the same findings without
 * failing on them (they may be long-standing); rule-specific (info)
 * suppressions never fail any run. Test-weakening findings are computed
 * from the diff itself, so they are new by construction and never carry
 * the preExisting mark.
 */
export function bypassGateFailure(r: AnalysisResult): boolean {
  if (!r.scope) return false;
  return r.files.some((f) =>
    f.findings.some(
      (x) =>
        (x.kind === "suppression" || x.kind === "skipped_test" || x.kind === "test_weakening") &&
        x.severity !== "info" &&
        !x.preExisting
    )
  );
}

/** A parse failure anywhere in the run (partial parses warn instead of failing, and never reach this check). */
function hasParseFailure(r: AnalysisResult): boolean {
  return r.files.some((f) =>
    f.findings.some((x) => x.kind === "parse_error" && x.severity === "fail")
  );
}

/**
 * Gate readiness for a diff-scoped run: the reported readiness stays as
 * computed, but the gate recomputes it from the findings the change
 * actually added — the same per-file formula, counting only findings
 * not marked preExisting, LOC-weighted like the summary.
 */
function scopedGateReadiness(r: AnalysisResult): number {
  let loc = 0;
  let sum = 0;
  for (const f of r.files) {
    const count = (kind: string) =>
      f.findings.filter((x) => x.kind === kind && !x.preExisting).length;
    const readiness = Math.max(
      0,
      100 - 12 * count("stub") - 4 * count("satd") - 6 * count("empty_catch") - 4 * count("placeholder_return")
    );
    loc += f.loc;
    sum += readiness * f.loc;
  }
  return loc ? Math.round(sum / loc) : r.summary.readiness;
}

/** The audit gate for a diff-scoped run: only what the change added can fail it. */
function scopedAuditGate(r: AnalysisResult, cfg: CodeReadyConfig): GateVerdict {
  const blocking = r.files.some((f) =>
    f.findings.some(
      (x) =>
        !x.preExisting &&
        (x.kind === "stub" ||
          x.kind === "no_analyzable_files" ||
          (x.kind === "parse_error" && x.severity === "fail"))
    )
  );
  if (blocking) return "fail";
  if (bypassGateFailure(r)) return "fail";
  return scopedGateReadiness(r) < readinessWarnBelow(cfg) ? "warning" : "pass";
}

/**
 * The audit gate, shared by the CLI and the MCP server so the two can
 * never drift: unfinished or unanalyzable code fails, a new bypass in a
 * diff-scoped run fails, readiness below the config threshold warns.
 * Diff-scoped runs gate on the change alone: findings that already
 * existed at HEAD are reported (and count in the printed readiness)
 * but cannot fail or warn the run.
 */
export function auditGate(r: AnalysisResult, cfg: CodeReadyConfig): GateVerdict {
  if (r.scope) return scopedAuditGate(r, cfg);
  const fc = r.summary.findings;
  if (fc.stub > 0 || hasParseFailure(r) || fc.no_analyzable_files > 0) return "fail";
  if (bypassGateFailure(r)) return "fail";
  return r.summary.readiness < readinessWarnBelow(cfg) ? "warning" : "pass";
}

function externalFindingVerdict(x: Finding, mode: ToolMode): GateVerdict {
  if (mode === "off") return "pass";
  if (x.severity === "fail") return mode === "required" ? "fail" : "warning";
  return x.severity === "warning" && mode === "required" ? "warning" : "pass";
}

function externalFindingsOf(r: AnalysisResult): Finding[] {
  return r.files.flatMap((f) => f.findings).filter((x) => !isNative(x) && !!x.source);
}

/** A required external tool that failed to run (missing, crashed) fails the gate. */
function requiredToolFailed(r: AnalysisResult): boolean {
  return (r.externalTools ?? []).some((t) => t.mode === "required" && !!t.error);
}

/** Gate verdict from external findings alone, judged by each tool's resolved mode. */
export function gateForExternal(r: AnalysisResult, task?: string, config?: CodeReadyConfig): GateVerdict {
  if (requiredToolFailed(r)) return "fail";
  const recorded = new Map<string, ToolMode>((r.externalTools ?? []).map((t) => [t.tool, t.mode]));
  const cfg = config ?? loadConfig(r.root);
  return combineVerdicts(externalFindingsOf(r), (x) =>
    externalFindingVerdict(x, recorded.get(x.source!) ?? resolveMode(x.source as ToolName, task, cfg))
  );
}

/** Evaluate the overall repository gate verdict across native and external findings. */
export function gateForRepo(
  r: AnalysisResult,
  task?: string,
  config?: CodeReadyConfig
): GateVerdict {
  const cfg = config ?? loadConfig(r.root);
  const thresholds = complexityThresholds(cfg);
  const head = r.scope ? r.headComplexity : undefined;
  const byFile = combineVerdicts(r.files, (f) => gateForFile(f, thresholds, head));
  if (byFile === "fail") return "fail";
  if (bypassGateFailure(r)) return "fail";
  const ext = gateForExternal(r, task, cfg);
  return ext === "fail" ? "fail" : ext === "warning" || byFile === "warning" ? "warning" : "pass";
}

function verdictLabel(v: GateVerdict): string {
  return v === "pass" ? "PASS" : v === "warning" ? "WARNING" : "FAIL";
}

function hotspotFlag(f: FunctionMetrics): string {
  if (f.cyclomatic > CC_FAIL || f.cognitive > COG_WARN) return " [FAIL]";
  return f.cyclomatic > CC_WARN ? " [warn]" : "";
}

function appendExternalAndSecurityLines(L: string[], r: AnalysisResult): void {
  if (r.externalTools?.length) {
    const et = r.externalTools.map(
      (t) =>
        `${t.tool} ${t.version} (${t.findings} findings, ${t.durationMs}ms) [${t.mode}]` +
        (t.error ? ` ERROR: ${t.error}` : "") +
        (t.note ? ` NOTE: ${t.note}` : "")
    );
    L.push(`external: ${et.join("; ")}`);
  }
  const secKinds = ["hardcoded_secret", "dangerous_call", "sql_injection", "bare_except"] as const;
  const fc = r.summary.findings;
  const secActive = secKinds.filter((k) => (fc[k] ?? 0) > 0);
  if (secActive.length > 0) L.push(`security: ${secActive.map((k) => `${k}=${fc[k]}`).join(", ")}`);
  L.push("");
}

function appendSummaryHeader(L: string[], r: AnalysisResult, gate: GateVerdict): void {
  const s = r.summary;
  L.push(`codeready analyze ${r.root}`, `gate: ${verdictLabel(gate)}   input: ${r.inputHash}`);
  L.push(`files: ${s.files}   loc: ${s.loc}   functions: ${s.functions}`);
  L.push(
    `cyclomatic: avg ${s.avgCyclomatic}, max ${s.maxCyclomatic}   ` +
      `cognitive: avg ${s.avgCognitive}, max ${s.maxCognitive}`
  );
  L.push(`readiness: ${s.readiness}/100   worst file: ${s.minReadiness}/100 (${s.minReadinessFile})`);
  if (s.cloneClasses > 0) {
    L.push(`duplication: ${s.duplicationRate}% of lines in ${s.cloneClasses} clone class(es)`);
  }
  const parts = Object.entries(s.findings).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`);
  L.push(`findings: ${parts.length ? parts.join(", ") : "none"}`);
  appendExternalAndSecurityLines(L, r);
}

function appendHotspotsSection(L: string[], r: AnalysisResult, top: number): void {
  const all = r.files.flatMap((f) => f.functions);
  all.sort((a, b) => b.cognitive - a.cognitive || b.cyclomatic - a.cyclomatic);
  const hot = all.slice(0, top).filter((f) => f.cognitive > 5 || f.cyclomatic > 5);
  if (!hot.length) return;
  L.push("top hotspots (cognitive / cyclomatic):");
  for (const f of hot) {
    L.push(`  ${f.file}:${f.line} ${f.name}  cog=${f.cognitive} cc=${f.cyclomatic} loc=${f.loc}${hotspotFlag(f)}`);
  }
  L.push("");
}

/** Copy of an analysis result for JSON output, with runtime timing metadata removed so repeated runs of the same tree serialize byte-identically. */
export function toJsonResult(r: AnalysisResult): unknown {
  if (!r.externalTools) return r;
  return {
    ...r,
    externalTools: r.externalTools.map((t) => {
      const { durationMs, ...rest } = t;
      void durationMs;
      return rest;
    }),
  };
}

/** Format an analysis result as human-readable terminal text. */
export function formatAnalyze(
  r: AnalysisResult,
  top: number,
  opts?: { task?: string; config?: CodeReadyConfig }
): string {
  const L: string[] = [];
  appendSummaryHeader(L, r, gateForRepo(r, opts?.task, opts?.config));
  appendHotspotsSection(L, r, top);
  const bad = r.files.flatMap((f) => f.findings).filter((x) => x.severity !== "info").slice(0, 20);
  if (bad.length) {
    L.push(`findings (top ${bad.length}):`);
    for (const x of bad) {
      L.push(`  [${x.severity}] ${x.file}:${x.line} ${x.kind} — ${x.message} [${x.evidence}]`);
    }
  }
  return L.join("\n");
}

function appendAuditByFile(L: string[], r: AnalysisResult, items: Finding[]): void {
  const byFile = new Map<string, Finding[]>();
  for (const x of items) {
    const arr = byFile.get(x.file) ?? [];
    arr.push(x);
    byFile.set(x.file, arr);
  }
  for (const [file, arr] of [...byFile.entries()].sort()) {
    const fr = r.files.find((f) => f.file === file)!;
    L.push(`${file}  (readiness ${fr.readiness})`);
    for (const x of arr) L.push(`  line ${x.line} [${x.kind}] ${x.message}`);
  }
}

/** Format a completeness audit report as human-readable terminal text. */
export function formatAudit(r: AnalysisResult): string {
  const fc = r.summary.findings;
  const L = [
    `codeready audit ${r.root}`,
    `readiness: ${r.summary.readiness}/100   input: ${r.inputHash}`,
    `stubs: ${fc.stub}   satd: ${fc.satd}   empty_catch: ${fc.empty_catch}   placeholder_return: ${fc.placeholder_return}`,
    "",
  ];
  const items = r.files
    .flatMap((f) => f.findings)
    .filter((x) =>
      ["stub", "satd", "empty_catch", "placeholder_return", "suppression", "skipped_test", "test_weakening", "parse_error", "no_analyzable_files"].includes(x.kind)
    );
  if (!items.length) {
    L.push("complete: no stubs, SATD markers, empty handlers, placeholder returns, suppressions, or skipped tests found.");
  } else {
    appendAuditByFile(L, r, items);
  }
  return L.join("\n");
}

/** Format complexity / risk hotspots as human-readable terminal text. */
export function formatHotspots(r: AnalysisResult, top: number): string {
  if (r.files.some((f) => (f.churn ?? 0) > 0)) {
    const risks = computeRiskHotspots(r.files).slice(0, top);
    return [
      `top ${risks.length} risk hotspots in ${r.root} (cognitive x churn):`,
      ...risks.map(
        (h) => `  ${h.file}:${h.line} ${h.name}  risk=${h.risk} cognitive=${h.cognitive} cyclomatic=${h.cyclomatic} churn=${h.churn}`
      ),
    ].join("\n");
  }
  const all = r.files.flatMap((f) => f.functions);
  all.sort((a, b) => b.cognitive - a.cognitive || b.cyclomatic - a.cyclomatic);
  return [
    `top ${top} hotspots in ${r.root}:`,
    ...all.slice(0, top).map(
      (f) => `  ${f.file}:${f.line} ${f.name}  cognitive=${f.cognitive} cyclomatic=${f.cyclomatic} nesting=${f.nestingDepth} loc=${f.loc} params=${f.params}`
    ),
  ].join("\n");
}

function signed(n: number): string {
  return (n >= 0 ? "+" : "") + n;
}

/** Format a before/after compare verdict as human-readable terminal text. */
export function formatCompare(c: CompareResult): string {
  const L = [
    `codeready compare --task ${c.task}`,
    `gate: ${verdictLabel(c.gate.verdict)}`,
    ...c.gate.reasons.map((r) => `  - ${r}`),
    `complexity Δ: cyclomatic ${signed(c.complexityDelta)}, cognitive ${signed(c.cognitiveDelta)}`,
    `completeness Δ: stubs ${signed(c.completenessDelta.stubs)}, satd ${signed(c.completenessDelta.satd)}`,
  ];
  if (c.newFindings.length) {
    L.push(`new findings (${c.newFindings.length}):`);
    for (const f of c.newFindings.slice(0, 20)) {
      L.push(`  [${f.severity}] ${f.file}:${f.line} ${f.kind} — ${f.message}`);
    }
  }
  if (c.resolvedFindings.length) L.push(`resolved (${c.resolvedFindings.length})`);
  return L.join("\n");
}
