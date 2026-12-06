// Orchestration: detect installed external linters, run enabled ones in parallel.
import { CodeReadyConfig, ExternalToolRun, Finding } from "../model";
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

/** Run all enabled external tools in deterministic order. */
export async function runExternalTools(input: ExternalToolsInput): Promise<ExternalToolsResult> {
  const detected = detectTools(input.root);
  const jobs = detected
    .filter((d) => resolveMode(d.tool, input.task, input.config) !== "off")
    .map((d) => runOne({ detected: d, root: input.root, files: input.files, task: input.task, config: input.config }));
  const settled = (await Promise.all(jobs)).sort((a, b) => a.run.tool.localeCompare(b.run.tool));
  const findings = settled.flatMap((s) => s.findings).sort(compareExternalFindings);
  return { runs: settled.map((s) => s.run), findings };
}
