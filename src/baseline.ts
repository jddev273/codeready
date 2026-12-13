// Baseline ratchet: existing debt is recorded once and stops blocking;
// new or worsened findings still fail the gate.
import * as fs from "fs";
import * as path from "path";
import { AnalysisResult, CodeReadyConfig, FileResult, Finding, FunctionMetrics, GateVerdict } from "./model";
import { combineVerdicts, gateForExternal } from "./output";
import { complexityThresholds, ComplexityThresholds, loadConfig, readinessWarnBelow } from "./external/config";
import { summarizeRepo } from "./postPasses";

/** Default baseline filename, committed next to the code it describes. */
export const DEFAULT_BASELINE = ".codeready-baseline.json";

const CC_WARN = 10;
const CC_FAIL = 15;
const COG_WARN = 10;
const COG_FAIL = 15;
/** Below this readiness a run warns even when no single finding does. */
const READINESS_WARN = 90;

/** On-disk baseline format (version 1). */
export interface Baseline {
  version: 1;
  tool: "codeready";
  createdWith: string;
  /** Stable finding key -> how many were accepted. */
  findings: Record<string, number>;
  /** Function id -> complexity accepted at baseline time. */
  functions: Record<string, { cyclomatic: number; cognitive: number }>;
}

function normalizeMessage(message: string): string {
  // Numbers move as code grows; identity should not. The metric values
  // themselves are ratcheted separately through the functions table.
  return message.replace(/\d+(\.\d+)?/g, "#");
}

/**
 * Stable identity for a finding: kind, file, enclosing function, source and
 * normalized message. Deliberately no line number, so moving code up or
 * down a file does not resurrect accepted debt.
 */
export function findingKey(f: Finding): string {
  return [f.kind, f.file, f.functionId ?? "", f.source ?? "", f.ruleId ?? "", normalizeMessage(f.message)].join("|");
}

/** Key order is fixed so a regenerated baseline diffs only where debt moved. */
function sortedRecord<T>(obj: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
}

function acceptedFindings(files: FileResult[]): Record<string, number> {
  const findings: Record<string, number> = {};
  // An empty tree is a broken run, not debt anyone can accept on purpose,
  // so no_analyzable_files never enters the baseline.
  const real = files.flatMap((file) => file.findings).filter((f) => f.kind !== "no_analyzable_files");
  for (const f of real) {
    const key = findingKey(f);
    findings[key] = (findings[key] ?? 0) + 1;
  }
  return sortedRecord(findings);
}

function acceptedFunctions(files: FileResult[]): Baseline["functions"] {
  const functions: Baseline["functions"] = {};
  for (const fn of files.flatMap((file) => file.functions)) {
    functions[fn.id] = { cyclomatic: fn.cyclomatic, cognitive: fn.cognitive };
  }
  return sortedRecord(functions);
}

/** Build a baseline record from a full analysis result. */
export function createBaseline(result: AnalysisResult): Baseline {
  return {
    version: 1,
    tool: "codeready",
    createdWith: result.version,
    findings: acceptedFindings(result.files),
    functions: acceptedFunctions(result.files),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readBaselineText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    throw new Error(
      `baseline file not found: ${file}. Create one with \`codeready baseline <path>\`, ` +
        `or run without --baseline.`
    );
  }
}

function parseBaselineJson(file: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`baseline file is not valid JSON: ${file} (${(err as Error).message})`);
  }
}

function isBaselineShape(parsed: unknown): boolean {
  if (!isRecord(parsed)) return false;
  return (
    parsed.version === 1 &&
    parsed.tool === "codeready" &&
    isRecord(parsed.findings) &&
    isRecord(parsed.functions)
  );
}

/** Load and validate a baseline file. Missing or corrupt input throws. */
export function loadBaseline(file: string): Baseline {
  const parsed = parseBaselineJson(file, readBaselineText(file));
  if (!isBaselineShape(parsed)) {
    throw new Error(
      `baseline file has an unrecognized shape: ${file}. ` +
        `Expected a version 1 CodeReady baseline; regenerate it with \`codeready baseline <path> --force\`.`
    );
  }
  return parsed as Baseline;
}

function overWarnThreshold(fn: FunctionMetrics, t: ComplexityThresholds): boolean {
  return fn.cyclomatic > t.cyclomaticWarn || fn.cognitive > t.cognitiveWarn;
}

function complexityFinding(fn: FunctionMetrics, message: string, t: ComplexityThresholds): Finding {
  // Severity comes from where the function sits now, not from how it got
  // there: past the fail threshold blocks, past warn only warns.
  const overFail = fn.cyclomatic > t.cyclomaticFail || fn.cognitive > t.cognitiveFail;
  return {
    kind: "complexity_regression",
    file: fn.file,
    line: fn.line,
    column: 0,
    message,
    functionId: fn.id,
    severity: overFail ? "fail" : "warning",
    evidence: "codeready",
    source: "codeready",
  };
}

type AcceptedComplexity = Baseline["functions"][string];

function grownRegression(fn: FunctionMetrics, before: AcceptedComplexity, t: ComplexityThresholds): Finding | null {
  if (fn.cyclomatic <= before.cyclomatic && fn.cognitive <= before.cognitive) return null;
  return complexityFinding(
    fn,
    `"${fn.name}" got more complex since the baseline: cyclomatic ${before.cyclomatic} -> ${fn.cyclomatic}, ` +
      `cognitive ${before.cognitive} -> ${fn.cognitive}`,
    t
  );
}

function regressionFor(fn: FunctionMetrics, baseline: Baseline, t: ComplexityThresholds): Finding | null {
  // Under the warn threshold nothing ratchets: small functions are free to
  // grow into the space the gate allows everyone.
  if (!overWarnThreshold(fn, t)) return null;
  const before = baseline.functions[fn.id];
  if (before) return grownRegression(fn, before, t);
  return complexityFinding(
    fn,
    `new function "${fn.name}" is already complex: cyclomatic ${fn.cyclomatic}, cognitive ${fn.cognitive}`,
    t
  );
}

function complexityRegressions(file: FileResult, baseline: Baseline, t: ComplexityThresholds): Finding[] {
  return file.functions
    .map((fn) => regressionFor(fn, baseline, t))
    .filter((f): f is Finding => f !== null);
}

function refreshFileCounts(file: FileResult): void {
  const count = (kind: string) => file.findings.filter((f) => f.kind === kind).length;
  file.stubCount = count("stub");
  file.satdCount = count("satd");
  file.readiness = Math.max(
    0,
    100 - 12 * file.stubCount - 4 * file.satdCount - 6 * count("empty_catch") - 4 * count("placeholder_return")
  );
}

/**
 * Apply the ratchet in place: accepted findings are removed, excess counts
 * stay, and complexity regressions are added. Summary and readiness are
 * recomputed from what remains, so reports show only new debt.
 */
export function applyBaseline(result: AnalysisResult, baseline: Baseline, config?: CodeReadyConfig): AnalysisResult {
  const thresholds = complexityThresholds(config ?? loadConfig(result.root));
  const accepted = { ...baseline.findings };
  for (const file of result.files) {
    file.findings = file.findings.filter((f) => {
      const key = findingKey(f);
      if ((accepted[key] ?? 0) > 0) {
        accepted[key]--;
        return false;
      }
      return true;
    });
    file.findings.push(...complexityRegressions(file, baseline, thresholds));
    refreshFileCounts(file);
  }
  result.summary = summarizeRepo(result.files, result.summary.duplicationRate, result.summary.cloneClasses);
  return result;
}

/** Unfinished or unanalyzable code blocks whatever severity it was filed at. */
const ALWAYS_FAIL: ReadonlySet<Finding["kind"]> = new Set([
  "stub",
  "no_analyzable_files",
]);

function findingVerdict(f: Finding): GateVerdict {
  // A partial parse (warning severity) warns; only a parse failure fails.
  if (f.kind === "parse_error") return f.severity === "fail" ? "fail" : "warning";
  if (ALWAYS_FAIL.has(f.kind)) return "fail";
  // Lore-tier rules are rules of thumb, so their fails only ever warn.
  if (f.severity === "fail" && f.evidence !== "lore") return "fail";
  return f.severity === "info" ? "pass" : "warning";
}

function readinessWarns(result: AnalysisResult, config?: CodeReadyConfig): boolean {
  const warnBelow = config ? readinessWarnBelow(config) : readinessWarnBelow(loadConfig(result.root));
  return result.files.length > 0 && result.summary.readiness < warnBelow;
}

/** External findings carry a tool source; native ones are CodeReady's own (or coverage's). */
function isExternalFinding(f: Finding): boolean {
  return !!f.source && f.source !== "codeready" && f.source !== "coverage";
}

/** Verdict from native findings only; external findings are judged separately, by mode. */
function nativeBaselineVerdict(result: AnalysisResult): GateVerdict {
  const all = result.files.flatMap((file) => file.findings);
  return combineVerdicts(all, (f) => (isExternalFinding(f) ? "pass" : findingVerdict(f)));
}

/**
 * Gate for a baselined run. Function complexity is judged through
 * complexity_regression findings, not raw metrics, so accepted complexity
 * cannot fail the run a second time. External findings are judged by the
 * same mode-aware rules as the unbaselined gate (gateForExternal), so an
 * advisory tool's findings warn rather than fail, and a required tool that
 * failed to run still fails even if its finding was baselined away.
 */
export function baselineGate(result: AnalysisResult, config?: CodeReadyConfig): GateVerdict {
  const native = nativeBaselineVerdict(result);
  if (native === "fail") return "fail";
  const external = gateForExternal(result, undefined, config);
  if (external === "fail") return "fail";
  if (native === "warning" || external === "warning") return "warning";
  return readinessWarns(result, config) ? "warning" : "pass";
}

/** Resolve a --baseline flag value against the target root. */
export function baselinePath(root: string, value?: string): string {
  if (!value) return path.join(path.resolve(root), DEFAULT_BASELINE);
  return path.isAbsolute(value) ? value : path.join(process.cwd(), value);
}
