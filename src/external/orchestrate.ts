// Orchestration: detect installed external linters, run enabled ones in parallel.
import { CodeReadyConfig, ExternalToolId, ExternalToolRun, Finding } from "../model";
import { DetectedTool, detectTools } from "./detect";
import { runTool } from "./adapters";
import { resolveMode, toolExtraArgs, toolTimeout } from "./config";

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
  if (d.tool === "eslint" && !d.configPresent) {
    return {
      run: { ...base, error: "no eslint config (eslint 9+ cannot run without eslint.config.js)" },
      findings: [],
    };
  }
  return execDetectedTool(ctx, base, mode);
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

function missingRequiredRun(tool: ExternalToolId): ExternalToolRun {
  return {
    tool,
    version: "not installed",
    findings: 1,
    durationMs: 0,
    mode: "required",
    error: `required tool not installed: ${tool}`,
  };
}

function missingRequiredFinding(tool: ExternalToolId): Finding {
  return {
    kind: "missing_required_tool",
    file: "codeready.json",
    line: 1,
    column: 0,
    message:
      `required tool '${tool}' is not installed — install it, or set tools.${tool}.mode ` +
      `to "advisory"/"off" in codeready.json`,
    severity: "fail",
    evidence: "external",
    source: tool,
    ruleId: "missing_required_tool",
  };
}

function missingRequiredEntry(tool: ExternalToolId): Settled {
  return { run: missingRequiredRun(tool), findings: [missingRequiredFinding(tool)] };
}

/** Entries for tools whose resolved mode is `required` but whose binary was not detected. */
export function missingRequiredTools(
  detected: DetectedTool[],
  task: string | undefined,
  config: CodeReadyConfig
): Settled[] {
  const present = new Set(detected.map((d) => d.tool));
  return ALL_TOOL_IDS.filter((t) => !present.has(t) && resolveMode(t, task, config) === "required").map(
    missingRequiredEntry
  );
}

/** Run all enabled external tools in deterministic order. */
export async function runExternalTools(input: ExternalToolsInput): Promise<ExternalToolsResult> {
  const detected = detectTools(input.root);
  const jobs = detected
    .filter((d) => resolveMode(d.tool, input.task, input.config) !== "off")
    .map((d) => runOne({ detected: d, root: input.root, files: input.files, task: input.task, config: input.config }));
  const settled = [...(await Promise.all(jobs)), ...missingRequiredTools(detected, input.task, input.config)].sort(
    (a, b) => a.run.tool.localeCompare(b.run.tool)
  );
  const findings = settled.flatMap((s) => s.findings).sort(compareExternalFindings);
  return { runs: settled.map((s) => s.run), findings };
}
