// Custom CLI tools: user-declared linters/checkers from codeready.json,
// run under the same trust model as project-local binaries. A declaration
// never authorizes execution by itself — this module is only invoked when
// the caller opted in (--allow-custom-tools or CODEREADY_ALLOW_CUSTOM_TOOLS=1),
// and binaries resolve on PATH only.
import { execFile } from "child_process";
import * as path from "path";
import {
  CustomToolConfig,
  DEFAULT_TOOL_TIMEOUT_MS,
  ExternalToolRun,
  Finding,
  Severity,
} from "../model";
import { which } from "./detect";

const MAX_BUFFER = 32 * 1024 * 1024;

/** Severity words tools commonly print, mapped onto the gate's three severities. */
const SEVERITY_ALIASES: Record<string, Severity> = {
  error: "fail",
  fatal: "fail",
  fail: "fail",
  warn: "warning",
  warning: "warning",
  note: "info",
  hint: "info",
  info: "info",
};

/** Inputs for running the declared custom tools over a run's files. */
export interface CustomToolsInput {
  root: string;
  files: string[];
  tools: CustomToolConfig[];
  timeoutCapMs?: number;
}

/** Runs and findings produced by the custom tools. */
export interface CustomToolsResult {
  runs: ExternalToolRun[];
  findings: Finding[];
}

interface ExecOutcome {
  stdout: string;
  error?: string;
  durationMs: number;
}

function spawnCapture(ctx: { binary: string; args: string[]; cwd: string; timeoutMs: number }): Promise<ExecOutcome> {
  const { binary, args, cwd, timeoutMs } = ctx;
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(binary, args, { cwd, timeout: timeoutMs, maxBuffer: MAX_BUFFER }, (err, stdout) => {
      const durationMs = Date.now() - started;
      if (!err) return resolve({ stdout: stdout ?? "", durationMs });
      const code = (err as { code?: unknown }).code;
      if (code === "ETIMEDOUT" || (err as { killed?: boolean }).killed) {
        return resolve({ stdout: stdout ?? "", error: `timed out after ${timeoutMs}ms`, durationMs });
      }
      // A linter's non-zero exit with output is a result, not a failure.
      if (typeof code === "number" && stdout) return resolve({ stdout, durationMs });
      resolve({ stdout: stdout ?? "", error: err.message, durationMs });
    });
  });
}

function toSeverity(value: unknown, fallback: Severity): Severity {
  if (typeof value !== "string") return fallback;
  return SEVERITY_ALIASES[value.toLowerCase()] ?? fallback;
}

function relFile(root: string, file: string): string {
  const r = path.isAbsolute(file) ? path.relative(root, file) : file;
  return r.split(path.sep).join("/");
}

function baseFinding(ctx: { tool: CustomToolConfig; root: string; file: string; line: number }): Finding {
  return {
    kind: "external",
    file: relFile(ctx.root, ctx.file),
    line: Math.max(1, Math.floor(ctx.line) || 1),
    column: 0,
    message: "",
    severity: ctx.tool.severity ?? "warning",
    evidence: "external",
    source: ctx.tool.id,
  };
}

/** JSON.parse that yields only arrays; invalid JSON or any other shape means no diagnostics. */
function parseJsonArray(stdout: string): Record<string, unknown>[] {
  try {
    const data: unknown = JSON.parse(stdout);
    return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
  } catch {
    return [];
  }
}

/** Parse the documented JSON shape: an array of {file, line, message, severity?, ruleId?}. */
export function parseCustomJson(tool: CustomToolConfig, root: string, stdout: string): Finding[] {
  return parseJsonArray(stdout).flatMap((item) => {
    const f = jsonItemToFinding(tool, root, item);
    return f ? [f] : [];
  });
}

/** One parsed diagnostic, normalized from either output format before it becomes a Finding. */
interface ParsedDiagnostic {
  file: string;
  line: number;
  message: string;
  severity?: unknown;
  ruleId?: string;
}

function parsedToFinding(tool: CustomToolConfig, root: string, parsed: ParsedDiagnostic): Finding {
  const f = baseFinding({ tool, root, file: parsed.file, line: parsed.line });
  f.message = parsed.message;
  f.severity = toSeverity(parsed.severity, f.severity);
  if (parsed.ruleId) f.ruleId = parsed.ruleId;
  return f;
}

function jsonItemToFinding(tool: CustomToolConfig, root: string, item: Record<string, unknown>): Finding | null {
  if (!item || typeof item.file !== "string" || typeof item.message !== "string") return null;
  return parsedToFinding(tool, root, {
    file: item.file,
    line: typeof item.line === "number" ? item.line : 1,
    message: item.message,
    severity: item.severity,
    ruleId: typeof item.ruleId === "string" ? item.ruleId : undefined,
  });
}

/** Parse line output with the configured regex (named groups file, message; line/severity/ruleId optional). */
export function parseCustomRegex(tool: CustomToolConfig, root: string, stdout: string): Finding[] {
  if (tool.format.type !== "regex") return [];
  let re: RegExp;
  try {
    re = new RegExp(tool.format.pattern);
  } catch {
    return [];
  }
  const out: Finding[] = [];
  for (const line of stdout.split("\n")) {
    const f = regexLineToFinding({ tool, root, re, line });
    if (f) out.push(f);
  }
  return out;
}

function regexLineToFinding(ctx: { tool: CustomToolConfig; root: string; re: RegExp; line: string }): Finding | null {
  const m = ctx.re.exec(ctx.line);
  if (!m?.groups?.file || !m.groups.message) return null;
  return parsedToFinding(ctx.tool, ctx.root, {
    file: m.groups.file,
    line: m.groups.line ? parseInt(m.groups.line, 10) : 1,
    message: m.groups.message,
    severity: m.groups.severity,
    ruleId: m.groups.ruleId,
  });
}

function requiredFailureFinding(tool: CustomToolConfig, error: string): Finding {
  return {
    kind: "missing_required_tool",
    file: "codeready.json",
    line: 1,
    column: 0,
    message: `required custom tool '${tool.id}' did not complete (${error}) — partial results cannot certify the gate`,
    severity: "fail",
    evidence: "external",
    source: tool.id,
    ruleId: "missing_required_tool",
  };
}

function timeoutFor(tool: CustomToolConfig, cap?: number): number {
  const own = tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  return cap !== undefined ? Math.min(own, cap) : own;
}

interface SettledCustom {
  run: ExternalToolRun;
  findings: Finding[];
}

function missingCustom(tool: CustomToolConfig, base: ExternalToolRun): SettledCustom {
  const error = `custom tool '${tool.id}' not found on PATH: ${tool.command}`;
  const findings = base.mode === "required" ? [requiredFailureFinding(tool, "not installed")] : [];
  return { run: { ...base, findings: findings.length, error }, findings };
}

function escalateRequired(tool: CustomToolConfig, findings: Finding[], error?: string): Finding[] {
  const escalated = findings.map((f) => (f.severity === "warning" ? { ...f, severity: "fail" as Severity } : f));
  return error ? [...escalated, requiredFailureFinding(tool, error)] : escalated;
}

async function runOneCustom(tool: CustomToolConfig, input: CustomToolsInput): Promise<SettledCustom> {
  const mode = tool.mode ?? "advisory";
  const base: ExternalToolRun = { tool: tool.id, version: "unknown", findings: 0, durationMs: 0, mode };
  const binary = which(tool.command);
  if (!binary) return missingCustom(tool, base);
  const args = [...(tool.args ?? []), ...(tool.files === "none" ? [] : input.files)];
  const out = await spawnCapture({ binary, args, cwd: input.root, timeoutMs: timeoutFor(tool, input.timeoutCapMs) });
  const parsed =
    tool.format.type === "json"
      ? parseCustomJson(tool, input.root, out.stdout)
      : parseCustomRegex(tool, input.root, out.stdout);
  const findings = mode === "required" ? escalateRequired(tool, parsed, out.error) : parsed;
  const run: ExternalToolRun = {
    ...base, findings: findings.length, durationMs: out.durationMs,
    ...(out.error ? { error: out.error } : {}),
  };
  return { run, findings };
}

/** Run every declared custom tool (mode "off" entries produce no run at all). */
export async function runCustomTools(input: CustomToolsInput): Promise<CustomToolsResult> {
  const active = (input.tools ?? []).filter((t) => (t.mode ?? "advisory") !== "off");
  const settled = await Promise.all(active.map((t) => runOneCustom(t, input)));
  settled.sort((a, b) => a.run.tool.localeCompare(b.run.tool));
  return { runs: settled.map((s) => s.run), findings: settled.flatMap((s) => s.findings) };
}

/** Note-only run entries used when custom tools are declared but the caller did not opt in. */
export function customToolsSkippedRuns(tools: CustomToolConfig[]): ExternalToolRun[] {
  return (tools ?? [])
    .filter((t) => (t.mode ?? "advisory") !== "off")
    .map((t) => ({
      tool: t.id,
      version: "not executed",
      findings: 0,
      durationMs: 0,
      mode: t.mode ?? "advisory",
      note:
        `custom tool declared in codeready.json but not executed — custom tools run only with ` +
        `--allow-custom-tools or CODEREADY_ALLOW_CUSTOM_TOOLS=1 (a tree cannot authorize its own tools)`,
    }));
}
