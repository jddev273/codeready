// Post-parse repository passes: classes, duplication, coupling, coverage, churn, external tools.
import {
  CloneClass,
  CodeReadyConfig,
  ExternalToolRun,
  FileResult,
  Finding,
  FindingKind,
  LanguageId,
  RepoSummary,
} from "./model";
import { analyzeClasses } from "./metrics/classes";
import { extractTokens, findClones, Token } from "./metrics/duplication";
import { analyzeCoupling } from "./coupling";
import { loadCoverage } from "./coverage";
import { isGitRepo, getFileChurn } from "./git/churn";
import { runCustomToolsPass, runExternalTools } from "./external/orchestrate";
import { ExternalToolId } from "./model";
import { LangAdapter, SyntaxTree } from "./languages/adapter";

/** Sort findings deterministically by source position and kind. */
export function sortFindings(f: Finding[]): void {
  f.sort(
    (a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind)
  );
}

/** Merge file-targeted findings into the corresponding FileResult entries. */
export function appendFindings(
  byFile: Map<string, FileResult>,
  findings: Finding[]
): void {
  const touched = new Set<FileResult>();
  for (const f of findings) {
    const fr = byFile.get(f.file);
    if (!fr) continue;
    fr.findings.push(f);
    touched.add(fr);
  }
  for (const file of touched) sortFindings(file.findings);
}

/** Extract normalized clone tokens using the file's adapter. */
export function tokensForTree(adapter: LangAdapter, tree: SyntaxTree): Token[] {
  return extractTokens(adapter, tree);
}

/** Compute CK class metrics and map methods to their enclosing classes. */
export function applyClassPass(params: {
  language: LanguageId;
  tree: SyntaxTree;
  result: FileResult;
}): void {
  const ck = analyzeClasses({
    language: params.language,
    tree: params.tree,
    rel: params.result.file,
    functions: params.result.functions,
  });
  for (const fn of params.result.functions) {
    const cls = ck.methodClass.get(fn.id);
    if (cls) fn.className = cls;
  }
  params.result.classes = ck.classes;
  params.result.findings.push(...ck.findings);
  sortFindings(params.result.findings);
}

/** Run cross-file clone detection and attach duplication findings. */
export function applyDuplicationPass(params: {
  streams: { file: string; tokens: Token[] }[];
  totalLoc: number;
  byFile: Map<string, FileResult>;
}): { classes: CloneClass[]; duplicationRate: number } {
  const dup = findClones(params.streams, params.totalLoc);
  appendFindings(params.byFile, dup.findings);
  return { classes: dup.classes, duplicationRate: dup.duplicationRate };
}

function flagHighFanOut(r: FileResult, warnAt: number, failAt: number): void {
  if ((r.fanOut ?? 0) < warnAt) return;
  r.findings.push({
    kind: "high_coupling",
    file: r.file,
    line: 1,
    column: 0,
    message: `module imports ${r.fanOut} local modules (fan-out) — consider splitting`,
    severity: (r.fanOut ?? 0) >= failAt ? "fail" : "warning",
    evidence: "moderate",
    source: "codeready",
  });
  sortFindings(r.findings);
}

/** Compute local import fan-in/fan-out and flag modules exceeding fan-out limits. */
export function applyCouplingPass(
  results: FileResult[],
  kept: { rel: string; language: LanguageId; source: string; tree: SyntaxTree }[],
  config: CodeReadyConfig
): void {
  const coupling = analyzeCoupling(kept);
  const warnAt = config.coupling?.fanOutWarn ?? 10;
  const failAt = config.coupling?.fanOutFail ?? 20;
  for (const r of results) {
    r.fanOut = coupling.fanOut.get(r.file) ?? 0;
    r.fanIn = coupling.fanIn.get(r.file) ?? 0;
    flagHighFanOut(r, warnAt, failAt);
  }
}

function pushUncoveredFinding(r: FileResult, fn: FileResult["functions"][number], pct: number): void {
  r.findings.push({
    kind: "uncovered_complex",
    file: r.file,
    line: fn.line,
    column: 0,
    message: `"${fn.name}" has cyclomatic ${fn.cyclomatic} with ${pct}% line coverage — complex and under-tested`,
    functionId: fn.id,
    severity: "warning",
    evidence: "strong",
    source: "coverage",
  });
}

function flagUncoveredComplex(r: FileResult, cov: { functionCoverage: Map<string, number> }): void {
  for (const fn of r.functions) {
    const pct = cov.functionCoverage.get(fn.id);
    if (pct === undefined) continue;
    fn.coverage = pct;
    if (fn.cyclomatic > 10 && pct < 50) pushUncoveredFinding(r, fn, pct);
  }
  sortFindings(r.findings);
}

/** Map ingested line coverage onto files and flag under-tested complex functions. */
export function applyCoveragePass(absRoot: string, results: FileResult[]): void {
  const cov = loadCoverage(absRoot, results);
  if (!cov) return;
  for (const r of results) {
    r.coverage = cov.fileCoverage.get(r.file);
    flagUncoveredComplex(r, cov);
  }
}

/** Populate per-file and per-function commit churn when inside a git repo. */
export async function applyChurnPass(
  absRoot: string,
  results: FileResult[],
  days?: number
): Promise<void> {
  if (!isGitRepo(absRoot)) return;
  const rels = results.map((r) => r.file);
  const churn = await getFileChurn(absRoot, rels, days);
  for (const r of results) {
    const c = churn.get(r.file) ?? 0;
    r.churn = c;
    for (const fn of r.functions) fn.churn = c;
  }
}

/** Run enabled external linters and fold normalized findings into `byFile`. */
export async function applyExternalPass(params: {
  absRoot: string;
  results: FileResult[];
  byFile: Map<string, FileResult>;
  task?: string;
  config: CodeReadyConfig;
  allowLocalTools?: boolean;
  allowCustomTools?: boolean;
  /** Hook profile: restrict built-ins to this set (already language-filtered downstream). */
  onlyTools?: ExternalToolId[];
  /** Hook profile: per-tool timeout ceiling in milliseconds. */
  timeoutCapMs?: number;
}): Promise<ExternalToolRun[]> {
  const { runs, findings } = await collectExternal(params);
  appendFindings(params.byFile, findings);
  placeOrphanFindings(params.byFile, params.results, findings);
  return runs;
}

/** Run the built-in and custom tool sets over the same inputs and merge their output. */
async function collectExternal(params: Parameters<typeof applyExternalPass>[0]) {
  const shared = {
    root: params.absRoot,
    files: params.results.map((r) => r.file),
    config: params.config,
    timeoutCapMs: params.timeoutCapMs,
  };
  const builtins = await runExternalTools({
    ...shared,
    task: params.task,
    allowLocalTools: params.allowLocalTools,
    onlyTools: params.onlyTools,
  });
  const custom = await runCustomToolsPass({ ...shared, allowCustomTools: params.allowCustomTools });
  return {
    runs: [...builtins.runs, ...custom.runs].sort((a, b) => a.tool.localeCompare(b.tool)),
    findings: [...builtins.findings, ...custom.findings],
  };
}

/** Repo-level findings (e.g. a missing required tool) name no analyzed file; anchor them to the first result so they are counted, displayed, and gated. */
function placeOrphanFindings(
  byFile: Map<string, FileResult>,
  results: FileResult[],
  findings: Finding[]
): void {
  const anchor = results[0];
  if (!anchor) return;
  let placed = false;
  for (const f of findings) {
    if (byFile.has(f.file)) continue;
    anchor.findings.push(f);
    placed = true;
  }
  if (placed) sortFindings(anchor.findings);
}

const ALL_KINDS: FindingKind[] = [
  "satd", "stub", "empty_catch", "placeholder_return",
  "long_method", "magic_number", "unreachable_code", "unused_function",
  "duplication", "external", "missing_required_tool", "parse_error", "no_analyzable_files",
  "hardcoded_secret", "dangerous_call",
  "sql_injection", "bare_except", "high_coupling", "uncovered_complex",
  "missing_docstring", "dead_code", "god_class", "deep_hierarchy",
  "long_function", "many_params", "flag_argument", "commented_out_code",
  "redundant_comment", "poor_name", "missing_doc_comment", "unexplained_complexity", "complexity_regression",
  "suppression", "skipped_test", "test_weakening",
];

function countFindings(files: FileResult[]): Record<FindingKind, number> {
  const findings = {} as Record<FindingKind, number>;
  for (const k of ALL_KINDS) findings[k] = 0;
  for (const f of files) for (const fi of f.findings) findings[fi.kind]++;
  return findings;
}

function collectFunctionStats(files: FileResult[]) {
  let fnCount = 0, ccSum = 0, cogSum = 0, maxCyclomatic = 0, maxCognitive = 0;
  for (const f of files) {
    for (const fn of f.functions) {
      fnCount++;
      ccSum += fn.cyclomatic;
      cogSum += fn.cognitive;
      maxCyclomatic = Math.max(maxCyclomatic, fn.cyclomatic);
      maxCognitive = Math.max(maxCognitive, fn.cognitive);
    }
  }
  return { fnCount, ccSum, cogSum, maxCyclomatic, maxCognitive };
}

function collectSummaryStats(files: FileResult[]) {
  const findings = countFindings(files);
  const fnStats = collectFunctionStats(files);
  let loc = 0, readinessSum = 0;
  let minReadiness = Infinity, minReadinessFile = "";
  for (const f of files) {
    loc += f.loc;
    readinessSum += f.readiness * f.loc;
    if (f.readiness < minReadiness) {
      minReadiness = f.readiness;
      minReadinessFile = f.file;
    }
  }
  return { loc, ...fnStats, readinessSum, findings, minReadiness, minReadinessFile };
}

/** Aggregate per-file metrics and findings into a repository-level summary. */
export function summarizeRepo(
  files: FileResult[],
  duplicationRate: number,
  cloneClasses: number
): RepoSummary {
  const s = collectSummaryStats(files);
  return {
    files: files.length, loc: s.loc, functions: s.fnCount,
    avgCyclomatic: s.fnCount ? Math.round((s.ccSum / s.fnCount) * 100) / 100 : 0,
    maxCyclomatic: s.maxCyclomatic,
    avgCognitive: s.fnCount ? Math.round((s.cogSum / s.fnCount) * 100) / 100 : 0,
    maxCognitive: s.maxCognitive,
    readiness: s.loc ? Math.round(s.readinessSum / s.loc) : 0,
    minReadiness: files.length ? s.minReadiness : 0,
    minReadinessFile: s.minReadinessFile,
    duplicationRate, cloneClasses, findings: s.findings,
  };
}
