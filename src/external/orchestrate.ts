// Orchestration: detect installed external linters, run enabled ones in parallel.
import { CodeReadyConfig, ExternalToolId, ExternalToolRun, Finding, Severity } from "../model";
import { DetectedTool, DetectionResult, SkippedLocalBinary, detectTools } from "./detect";
import { filesForTool, runTool, ToolRunOutput } from "./adapters";
import { customToolsAllowed, localBinariesAllowed, repoRequestsLocalBinaries, resolveMode, toolExtraArgs, toolTimeout } from "./config";
import { customToolsSkippedRuns, runCustomTools } from "./custom";

/** Advisory note recorded when a project-local binary exists but policy did not execute it. */
export function localSkippedNote(binary: string, opts?: { configRequested?: boolean }): string {
  return (
    `project-local binary found at ${binary} but not executed — local binaries are off by default; ` +
    `pass --allow-local-tools or set CODEREADY_ALLOW_LOCAL_TOOLS=1 to use them` +
    (opts?.configRequested
      ? ` (the tree's codeready.json requested local binaries via "allowLocalBinaries"; ` +
        `a tree cannot authorize its own binaries, so the request was ignored)`
      : ``)
  );
}

/** Aggregated output of running all enabled external tools on a repo. */
export interface ExternalToolsResult {
  runs: ExternalToolRun[];
  findings: Finding[];
}

interface Settled {
  run: ExternalToolRun;
  findings: Finding[];
}

interface OneCtx {
  detected: DetectedTool;
  root: string;
  files: string[];
  task: string | undefined;
  config: CodeReadyConfig;
  timeoutCapMs?: number;
}

async function execDetectedTool(ctx: OneCtx, base: ExternalToolRun, mode: ExternalToolRun["mode"]): Promise<Settled> {
  const configured = toolTimeout(ctx.detected.tool, ctx.config);
  const out = await runTool({
    tool: ctx.detected.tool,
    binary: ctx.detected.binary,
    root: ctx.root,
    files: ctx.files,
    extraArgs: toolExtraArgs(ctx.detected.tool, ctx.config),
    timeoutMs: ctx.timeoutCapMs !== undefined ? Math.min(configured, ctx.timeoutCapMs) : configured,
  });
  const version = out.version !== "unknown" ? out.version : ctx.detected.version;
  const findings = shapeFindings(ctx.detected.tool, mode, out);
  const run: ExternalToolRun = {
    ...base, mode, version, findings: findings.length, durationMs: out.durationMs,
    ...(out.error ? { error: out.error } : {}),
  };
  return { run, findings };
}

function shapeFindings(tool: ExternalToolId, mode: ExternalToolRun["mode"], out: ToolRunOutput): Finding[] {
  // Severity follows requiredness: diagnostics from a required tool are
  // gate-failing errors, not warnings a caller may wave through.
  let findings: Finding[] =
    mode === "required"
      ? out.findings.map((f) => (f.severity === "warning" ? { ...f, severity: "fail" as Severity } : f))
      : out.findings;
  // A required tool that did not complete (timeout, spawn failure) cannot
  // certify anything: fail closed, even when partial findings were parsed.
  if (out.error && mode === "required") {
    findings = [...findings, requiredToolFailedFinding(tool, out.error)];
  }
  return findings;
}

async function runOne(ctx: OneCtx): Promise<Settled> {
  const { detected: d, task, config } = ctx;
  const mode = resolveMode(d.tool, task, config);
  const base: ExternalToolRun = { tool: d.tool, version: d.version, findings: 0, durationMs: 0, mode };
  let settled: Settled;
  if (d.tool === "eslint" && !d.configPresent) {
    settled = {
      run: { ...base, error: "no eslint config (eslint 9+ cannot run without eslint.config.js)" },
      findings: [],
    };
  } else {
    settled = await execDetectedTool(ctx, base, mode);
  }
  if (d.localSkipped) {
    settled = { ...settled, run: { ...settled.run, note: localSkippedNote(d.localSkipped, { configRequested: repoRequestsLocalBinaries(ctx.config) }) } };
  }
  return settled;
}

/** Inputs for running enabled external tools on a repo. */
export interface ExternalToolsInput {
  root: string;
  files: string[];
  task: string | undefined;
  config: CodeReadyConfig;
  allowLocalTools?: boolean;
  /** Restrict the run to these tools (hook profile). Tools outside the set produce no entries at all. */
  onlyTools?: ExternalToolId[];
  /** Per-tool timeout ceiling (hook runs cap tools so a slow linter cannot hang a turn). */
  timeoutCapMs?: number;
}

function compareExternalFindings(a: Finding, b: Finding): number {
  return (
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    (a.source ?? "").localeCompare(b.source ?? "") ||
    (a.ruleId ?? "").localeCompare(b.ruleId ?? "")
  );
}

const ALL_TOOL_IDS: ExternalToolId[] = ["ruff", "eslint", "mypy", "tsc", "vulture", "phpstan", "phpcs"];

function missingRequiredRun(tool: ExternalToolId, skippedPath?: string): ExternalToolRun {
  return {
    tool,
    version: "not installed",
    findings: 1,
    durationMs: 0,
    mode: "required",
    error:
      `required tool not installed: ${tool}` +
      (skippedPath
        ? ` (a project-local binary exists at ${skippedPath} but was not executed — local binaries are off by default)`
        : ""),
  };
}

function requiredToolFinding(tool: ExternalToolId, message: string): Finding {
  return {
    kind: "missing_required_tool",
    file: "codeready.json",
    line: 1,
    column: 0,
    message,
    severity: "fail",
    evidence: "external",
    source: tool,
    ruleId: "missing_required_tool",
  };
}

function missingRequiredFinding(tool: ExternalToolId, skippedPath?: string): Finding {
  return requiredToolFinding(
    tool,
    `required tool '${tool}' is not installed — install it, or set tools.${tool}.mode ` +
      `to "advisory"/"off" in codeready.json` +
      (skippedPath
        ? `; a project-local binary exists at ${skippedPath} but was not executed ` +
          `(local binaries are off by default — pass --allow-local-tools or set CODEREADY_ALLOW_LOCAL_TOOLS=1 to use it)`
        : "")
  );
}

/** Fail-closed finding for a required tool that ran but did not complete. */
function requiredToolFailedFinding(tool: ExternalToolId, error: string): Finding {
  return requiredToolFinding(
    tool,
    `required tool '${tool}' did not complete (${error}) — partial results cannot certify the gate`
  );
}

function missingRequiredEntry(tool: ExternalToolId, skippedPath?: string): Settled {
  return { run: missingRequiredRun(tool, skippedPath), findings: [missingRequiredFinding(tool, skippedPath)] };
}

/** Inputs for computing entries for required-but-undetected tools. */
export interface MissingRequiredInput {
  detected: DetectedTool[];
  task: string | undefined;
  config: CodeReadyConfig;
  skippedLocal?: SkippedLocalBinary[];
}

/** Entries for tools whose resolved mode is `required` but whose binary was not detected. */
export function missingRequiredTools(input: MissingRequiredInput & { onlyTools?: ExternalToolId[] }): Settled[] {
  const present = new Set(input.detected.map((d) => d.tool));
  const skipped = new Map((input.skippedLocal ?? []).map((s) => [s.tool, s.binary]));
  const missing = ALL_TOOL_IDS.filter(
    (t) =>
      !present.has(t) &&
      (input.onlyTools === undefined || input.onlyTools.includes(t)) &&
      resolveMode(t, input.task, input.config) === "required"
  );
  return missing.map((t) => missingRequiredEntry(t, skipped.get(t)));
}

/**
 * Note-only runs for project-local binaries that policy skipped and no PATH
 * binary replaced. Advisory tools only: a required tool in this position is
 * already reported by missingRequiredTools, and listing it here as well
 * would show the same tool twice.
 */
export function skippedLocalNoteRuns(input: {
  skippedLocal: SkippedLocalBinary[];
  task: string | undefined;
  config: CodeReadyConfig;
  onlyTools?: ExternalToolId[];
}): Settled[] {
  const { skippedLocal, task, config, onlyTools } = input;
  return skippedLocal
    .filter((s) => (onlyTools === undefined || onlyTools.includes(s.tool)) && resolveMode(s.tool, task, config) === "advisory")
    .map((s) => skippedLocalNoteRun(s, task, config));
}

/** One note-only run recording that a skipped project-local binary was seen and not executed. */
function skippedLocalNoteRun(s: SkippedLocalBinary, task: string | undefined, config: CodeReadyConfig): Settled {
  return {
    run: {
      tool: s.tool,
      version: "not executed",
      findings: 0,
      durationMs: 0,
      mode: resolveMode(s.tool, task, config),
      note: localSkippedNote(s.binary, { configRequested: repoRequestsLocalBinaries(config) }),
    },
    findings: [],
  };
}

/** The hook profile's tool set, narrowed to tools whose language group matches the run's files. */
function hookScopedTools(input: ExternalToolsInput): ExternalToolId[] | undefined {
  return input.onlyTools?.filter((t) => filesForTool(t, input.files).length > 0);
}

async function settleExternalJobs(
  input: ExternalToolsInput,
  detection: DetectionResult,
  only: ExternalToolId[] | undefined
): Promise<Settled[]> {
  const inScope = (tool: ExternalToolId): boolean => only === undefined || only.includes(tool);
  const detected = detection.tools.filter((d) => inScope(d.tool));
  const settled = [
    ...(await runDetectedJobs(input, detected)),
    ...missingRequiredTools({ detected, task: input.task, config: input.config, skippedLocal: detection.skippedLocal, onlyTools: only }),
    ...skippedLocalNoteRuns({ skippedLocal: detection.skippedLocal, task: input.task, config: input.config, onlyTools: only }),
  ];
  return settled.sort((a, b) => a.run.tool.localeCompare(b.run.tool));
}

/** Run every detected, in-scope tool whose resolved mode is not "off", in parallel. */
async function runDetectedJobs(input: ExternalToolsInput, detected: DetectedTool[]): Promise<Settled[]> {
  const jobs = detected
    .filter((d) => resolveMode(d.tool, input.task, input.config) !== "off")
    .map((d) =>
      runOne({
        detected: d, root: input.root, files: input.files, task: input.task,
        config: input.config, timeoutCapMs: input.timeoutCapMs,
      })
    );
  return Promise.all(jobs);
}

/** Run all enabled external tools in deterministic order. */
export async function runExternalTools(input: ExternalToolsInput): Promise<ExternalToolsResult> {
  const detection = detectTools(input.root, { allowLocalBinaries: localBinariesAllowed({ optIn: input.allowLocalTools }) });
  // A restricted run (the hook profile) only considers tools whose
  // language group matches the run's files: a Python linter has no entry
  // at all in a TypeScript-only change, required or not.
  const settled = await settleExternalJobs(input, detection, hookScopedTools(input));
  const findings = settled.flatMap((s) => s.findings).sort(compareExternalFindings);
  return { runs: settled.map((s) => s.run), findings };
}

/**
 * Custom tools from codeready.json: executed only under the caller's
 * explicit opt-in; otherwise each declared tool gets a note-only run so
 * the report shows it was seen and deliberately not run.
 */
export async function runCustomToolsPass(params: {
  root: string;
  files: string[];
  config: CodeReadyConfig;
  allowCustomTools?: boolean;
  timeoutCapMs?: number;
}): Promise<ExternalToolsResult> {
  const declared = params.config.customTools ?? [];
  if (declared.length === 0) return { runs: [], findings: [] };
  if (!customToolsAllowed({ optIn: params.allowCustomTools })) {
    return { runs: customToolsSkippedRuns(declared), findings: [] };
  }
  return runCustomTools({ root: params.root, files: params.files, tools: declared, timeoutCapMs: params.timeoutCapMs });
}
