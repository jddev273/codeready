// The commands that run the gate over a tree: analyze, audit and hotspots,
// with their diff scope and baseline ratchet, plus recording a baseline.
import * as fs from "fs";
import * as path from "path";
import { analyzeRoot, VERSION, AnalyzeOptions } from "../engine";
import { bypassGateFailure, formatAnalyze, formatAudit, formatHotspots, gateForRepo, toJsonResult } from "../output";
import { toSarif } from "../sarif";
import { loadConfig, readinessWarnBelow, validateConfig } from "../external/config";
import { AnalysisResult, CodeReadyConfig, GateVerdict } from "../model";
import { DiffSelection, selectDiffFiles } from "../git/changed";
import { applyBaseline, baselineGate, baselinePath, Baseline, createBaseline, loadBaseline } from "../baseline";
import { CliFlags, exitFor, flagVal, isMissingPath } from "./args";

/** Commands that differ only in how a finished analysis is reported and gated. */
export type AnalyzeCmd = "analyze" | "audit" | "hotspots";

interface AnalyzeRun {
  cmd: AnalyzeCmd;
  target: string;
  flags: CliFlags;
}

/** Engine options for one run, and the scope to stamp on its result. */
interface ScopedOptions {
  opts: AnalyzeOptions;
  scope?: AnalysisResult["scope"];
}

function renderAnalyzeOutput(ctx: {
  cmd: AnalyzeCmd;
  result: AnalysisResult;
  flags: CliFlags;
  cfg: CodeReadyConfig;
}): void {
  if (ctx.flags.sarif) console.log(JSON.stringify(toSarif(ctx.result), null, 2));
  else if (ctx.flags.json) console.log(JSON.stringify(toJsonResult(ctx.result), null, 2));
  else if (ctx.cmd === "analyze") {
    console.log(formatAnalyze(ctx.result, ctx.flags.top, { task: ctx.flags.task, config: ctx.cfg }));
  } else if (ctx.cmd === "audit") console.log(formatAudit(ctx.result));
  else console.log(formatHotspots(ctx.result, ctx.flags.top));
}

function auditGateVerdict(result: AnalysisResult, cfg: CodeReadyConfig): GateVerdict {
  const fc = result.summary.findings;
  if (fc.stub > 0 || fc.parse_error > 0 || fc.no_analyzable_files > 0) return "fail";
  if (bypassGateFailure(result)) return "fail";
  return result.summary.readiness < readinessWarnBelow(cfg) ? "warning" : "pass";
}

function printEmptyDiff(run: AnalyzeRun, selection: DiffSelection): void {
  const scope = { mode: selection.mode, files: selection.files.length };
  if (run.flags.json) {
    console.log(JSON.stringify({ tool: "codeready", version: VERSION, scope, gate: "pass", files: [] }, null, 2));
    return;
  }
  console.log(
    `codeready ${run.cmd} ${path.resolve(run.target)}\n` +
      `scope: ${selection.mode} files (0 supported files)\n` +
      `pass: nothing ${selection.mode === "staged" ? "staged" : "changed"} to check.`
  );
}

/** Diff-scoped options, or null when the diff is empty and already reported. */
function diffScope(run: AnalyzeRun): ScopedOptions | null {
  const selection = selectDiffFiles(run.target, run.flags.diff!);
  if (selection.files.length === 0) {
    printEmptyDiff(run, selection);
    return null;
  }
  return {
    opts: {
      ...run.flags.opts,
      onlyFiles: selection.files,
      fileContents: selection.contents,
      allowEmpty: true,
    },
    scope: { mode: selection.mode, files: selection.files.length },
  };
}

function scopedOptions(run: AnalyzeRun): ScopedOptions | null {
  // Hotspots rank a whole tree against itself, so a diff scope would leave
  // them nothing to rank; the flags are ignored there rather than refused.
  if (run.flags.diff && run.cmd !== "hotspots") return diffScope(run);
  return { opts: { ...run.flags.opts } };
}

function applyBaselineFlag(result: AnalysisResult, flags: CliFlags): void {
  const file = baselinePath(result.root, flags.baselineValue);
  applyBaseline(result, loadBaseline(file), loadConfig(result.root));
  result.baseline = file;
}

async function analyzeScoped(run: AnalyzeRun, scoped: ScopedOptions): Promise<AnalysisResult> {
  const result = await analyzeRoot(run.target, scoped.opts);
  if (scoped.scope) result.scope = scoped.scope;
  if (run.flags.baseline) applyBaselineFlag(result, run.flags);
  return result;
}

function printScopeNotes(run: AnalyzeRun, result: AnalysisResult): void {
  // Machine-readable output carries scope and baseline as fields already;
  // a prose line in front of it would only break the parser reading it.
  if (run.flags.json || run.flags.sarif) return;
  const scope = result.scope;
  if (scope) {
    console.log(`scope: ${scope.mode} files (${scope.files} supported file${scope.files === 1 ? "" : "s"})`);
  }
  if (result.baseline) {
    console.log(`baseline: ${result.baseline} (only new or worsened debt is reported)`);
  }
}

function analyzeExit(run: AnalyzeRun, result: AnalysisResult, cfg: CodeReadyConfig): number {
  // A baselined run is gated on new debt alone, which is a different
  // question from the raw tree verdict the other commands answer.
  if (result.baseline && run.cmd !== "hotspots") return exitFor(baselineGate(result, cfg));
  if (run.flags.sarif || run.cmd === "analyze") return exitFor(gateForRepo(result, run.flags.task, cfg));
  return run.cmd === "audit" ? exitFor(auditGateVerdict(result, cfg)) : 0;
}

function reportAnalysis(run: AnalyzeRun, result: AnalysisResult): number {
  const cfg = loadConfig(result.root);
  printScopeNotes(run, result);
  renderAnalyzeOutput({ cmd: run.cmd, result, flags: run.flags, cfg });
  return analyzeExit(run, result, cfg);
}

/** Print config problems and return the exit code, or null when the config is usable. */
function configErrorExit(target: string): number | null {
  const errors = validateConfig(loadConfig(path.resolve(target)));
  if (errors.length === 0) return null;
  for (const e of errors) console.error(`codeready: invalid codeready.json: ${e}`);
  return 2;
}

/** Run analyze, audit or hotspots, honoring --changed/--staged and --baseline. */
export async function runAnalyzeLikeCmd(
  cmd: AnalyzeCmd,
  target: string | undefined,
  flags: CliFlags
): Promise<number> {
  if (isMissingPath(target)) return 2;
  const invalid = configErrorExit(target);
  if (invalid !== null) return invalid;
  const run: AnalyzeRun = { cmd, target, flags };
  const scoped = scopedOptions(run);
  if (!scoped) return 0;
  return reportAnalysis(run, await analyzeScoped(run, scoped));
}

function writeBaselineFile(result: AnalysisResult, out: string): Baseline {
  const baseline = createBaseline(result);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(baseline, null, 2)}\n`);
  return baseline;
}

function printBaselineWritten(out: string, baseline: Baseline): void {
  const accepted = Object.values(baseline.findings).reduce((a, b) => a + b, 0);
  console.log(
    `baseline written: ${out}\n` +
      `accepted: ${accepted} finding(s), ${Object.keys(baseline.functions).length} function(s). ` +
      `Commit this file; runs with --baseline now block only new or worsened debt.`
  );
}

/** Record the tree's existing debt as a baseline, refusing to overwrite one. */
export async function runBaselineCmd(
  target: string | undefined,
  args: string[],
  flags: CliFlags
): Promise<number> {
  if (isMissingPath(target)) return 2;
  const invalid = configErrorExit(target);
  if (invalid !== null) return invalid;
  const result = await analyzeRoot(target, flags.opts);
  const out = baselinePath(result.root, flagVal(args, "--output"));
  if (fs.existsSync(out) && !args.includes("--force")) {
    console.error(
      `baseline already exists: ${out}. Rerun with --force to accept the current tree as the new baseline.`
    );
    return 2;
  }
  printBaselineWritten(out, writeBaselineFile(result, out));
  return 0;
}
