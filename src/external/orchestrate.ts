// Orchestration: detect installed external linters, run enabled ones in parallel.
import { CodeReadyConfig, ExternalToolId, ExternalToolRun, Finding } from "../model";
import { DetectedTool, SkippedLocalBinary, detectTools } from "./detect";
import { runTool } from "./adapters";
import { localBinariesAllowed, resolveMode, toolExtraArgs, toolTimeout } from "./config";

/** Advisory note recorded when a project-local binary exists but policy did not execute it. */
export function localSkippedNote(binary: string): string {
  return (
    `project-local binary found at ${binary} but not executed — local binaries are off by default; ` +
    `set "allowLocalBinaries": true in codeready.json or pass --allow-local-tools to use them`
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
}

async function execDetectedTool(ctx: OneCtx, base: ExternalToolRun, mode: ExternalToolRun["mode"]): Promise<Settled> {
  const out = await runTool({
    tool: ctx.detected.tool,
    binary: ctx.detected.binary,
    root: ctx.root,
    files: ctx.files,
    extraArgs: toolExtraArgs(ctx.detected.tool, ctx.config),
    timeoutMs: toolTimeout(ctx.detected.tool, ctx.config),
  });
  const version = out.version !== "unknown" ? out.version : ctx.detected.version;
  const run: ExternalToolRun = {
    ...base,
    mode,
    version,
    findings: out.findings.length,
    durationMs: out.durationMs,
    ...(out.error ? { error: out.error } : {}),
  };
  return { run, findings: out.findings };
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
    settled = { ...settled, run: { ...settled.run, note: localSkippedNote(d.localSkipped) } };
  }
  return settled;
}

/** Inputs for running enabled external tools on a repo. */
export interface ExternalToolsInput {
  root: string;
  files: string[];
  task: string | undefined;
  config: CodeReadyConfig;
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

function missingRequiredFinding(tool: ExternalToolId, skippedPath?: string): Finding {
  return {
    kind: "missing_required_tool",
    file: "codeready.json",
    line: 1,
    column: 0,
    message:
      `required tool '${tool}' is not installed — install it, or set tools.${tool}.mode ` +
      `to "advisory"/"off" in codeready.json` +
      (skippedPath
        ? `; a project-local binary exists at ${skippedPath} but was not executed ` +
          `(local binaries are off by default — set "allowLocalBinaries": true to use it)`
        : ""),
    severity: "fail",
    evidence: "external",
    source: tool,
    ruleId: "missing_required_tool",
  };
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
export function missingRequiredTools(input: MissingRequiredInput): Settled[] {
  const present = new Set(input.detected.map((d) => d.tool));
  const skipped = new Map((input.skippedLocal ?? []).map((s) => [s.tool, s.binary]));
  const missing = ALL_TOOL_IDS.filter(
    (t) => !present.has(t) && resolveMode(t, input.task, input.config) === "required"
  );
  return missing.map((t) => missingRequiredEntry(t, skipped.get(t)));
}

/** Note-only runs for project-local binaries that policy skipped and no PATH binary replaced. */
function skippedLocalNoteRuns(
  skippedLocal: SkippedLocalBinary[],
  task: string | undefined,
  config: CodeReadyConfig
): Settled[] {
  return skippedLocal
    .filter((s) => resolveMode(s.tool, task, config) !== "off")
    .map((s) => ({
      run: {
        tool: s.tool,
        version: "not executed",
        findings: 0,
        durationMs: 0,
        mode: resolveMode(s.tool, task, config),
        note: localSkippedNote(s.binary),
      },
      findings: [],
    }));
}

/** Run all enabled external tools in deterministic order. */
export async function runExternalTools(input: ExternalToolsInput): Promise<ExternalToolsResult> {
  const detection = detectTools(input.root, { allowLocalBinaries: localBinariesAllowed(input.config) });
  const detected = detection.tools;
  const jobs = detected
    .filter((d) => resolveMode(d.tool, input.task, input.config) !== "off")
    .map((d) => runOne({ detected: d, root: input.root, files: input.files, task: input.task, config: input.config }));
  const settled = [
    ...(await Promise.all(jobs)),
    ...missingRequiredTools({
      detected,
      task: input.task,
      config: input.config,
      skippedLocal: detection.skippedLocal,
    }),
    ...skippedLocalNoteRuns(detection.skippedLocal, input.task, input.config),
  ].sort((a, b) => a.run.tool.localeCompare(b.run.tool));
  const findings = settled.flatMap((s) => s.findings).sort(compareExternalFindings);
  return { runs: settled.map((s) => s.run), findings };
}
