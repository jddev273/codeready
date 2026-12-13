// External tool adapters: run linters/type-checkers and normalize output.
import { execFile, ExecFileException } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { ExternalToolId, Finding, FindingKind, FindingSource, Severity } from "../model";
import { findAncestor } from "./config";

/** Normalized result of running one external tool. */
export interface ToolRunOutput {
  version: string;
  findings: Finding[];
  durationMs: number;
  error?: string;
}

const MAX_BUFFER = 32 * 1024 * 1024;
const VERSION_TIMEOUT_MS = 10_000;

const EXT_GROUPS: Record<string, Set<string>> = {
  js: new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]),
  php: new Set([".php"]),
  py: new Set([".py"]),
};

function filesFor(tool: ExternalToolId, files: string[]): string[] {
  const key = tool === "eslint" || tool === "tsc" ? "js" : tool === "phpstan" || tool === "phpcs" ? "php" : "py";
  const exts = EXT_GROUPS[key];
  return files.filter((f) => exts.has(path.extname(f).toLowerCase()));
}

/** The subset of a run's files a tool judges, by language group (empty when the tool has nothing to do). */
export function filesForTool(tool: ExternalToolId, files: string[]): string[] {
  return filesFor(tool, files);
}

function rel(root: string, p: string): string {
  const r = path.isAbsolute(p) ? path.relative(root, p) : p;
  return r.split(path.sep).join("/");
}

/** Map a ruff diagnostic code to CodeReady severity. */
export function ruffSeverity(code: string): Severity {
  if (code.startsWith("E9")) return "fail";
  return code.startsWith("F") ? "warning" : "info";
}

/** Map eslint numeric severity (2=error, 1=warn) to CodeReady severity. */
export function eslintSeverity(severity: number): Severity {
  return severity === 2 ? "fail" : "warning";
}

/** Map mypy diagnostic level to warning severity. */
export function mypySeverity(_level: string): Severity {
  return "warning";
}

/** Map tsc diagnostic to warning severity. */
export function tscSeverity(): Severity {
  return "warning";
}

/** Map vulture confidence percent (>=90 warning, else info). */
export function vultureSeverity(confidence: number): Severity {
  return confidence >= 90 ? "warning" : "info";
}

/** Map phpstan diagnostic to warning severity. */
export function phpstanSeverity(): Severity {
  return "warning";
}

/** Map phpcs ERROR/WARNING type to CodeReady severity. */
export function phpcsSeverity(type: string): Severity {
  return type === "ERROR" ? "warning" : "info";
}

function dedupeSort(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  const out: Finding[] = [];
  for (const f of findings) {
    const key = `${f.source ?? ""}|${f.file}|${f.line}|${f.ruleId ?? ""}|${f.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(f);
    }
  }
  out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || (a.ruleId ?? "").localeCompare(b.ruleId ?? ""));
  return out;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface ExtFindingOpts {
  source: FindingSource;
  file: string;
  line: number;
  column: number;
  message: string;
  severity: Severity;
  ruleId?: string;
  kind?: FindingKind;
}

function extFinding(o: ExtFindingOpts): Finding {
  const { kind = "external", file, line, column, message, severity, source, ruleId } = o;
  return { kind, file, line, column, message, severity, evidence: "external", source, ...(ruleId ? { ruleId } : {}) };
}

function optStr(v: unknown, fallback = "unknown"): string {
  return typeof v === "string" && v ? v : fallback;
}

function optInt(v: unknown, fallback: number): number {
  return typeof v === "number" ? v : fallback;
}

function formatExtMsg(source: ExternalToolId, ruleId: string | undefined, message: unknown): string {
  const body = String(message ?? "").trim();
  return ruleId ? `[${source} ${ruleId}] ${body}` : `[${source}] ${body}`;
}

function collectFileMessages(
  entries: Iterable<[string, any]>,
  root: string,
  mapMsg: (file: string, m: any) => Finding
): Finding[] {
  const out: Finding[] = [];
  for (const [rawPath, entry] of entries) {
    const file = rel(root, rawPath);
    const msgs = Array.isArray(entry?.messages) ? entry.messages : [];
    for (const m of msgs) out.push(mapMsg(file, m));
  }
  return dedupeSort(out);
}

interface MessageSpec {
  source: ExternalToolId;
  ruleId: (m: any) => string | undefined;
  severity: (m: any) => Severity;
  column?: (m: any) => unknown;
}

function buildMessageMapper(spec: MessageSpec): (file: string, m: any) => Finding {
  return (file, m) => {
    const ruleId = spec.ruleId(m);
    const colVal = spec.column ? spec.column(m) : 1;
    return extFinding({
      source: spec.source, file, ruleId, severity: spec.severity(m),
      line: optInt(m.line, 1),
      column: Math.max(0, optInt(colVal, 1) - 1),
      message: formatExtMsg(spec.source, ruleId, m.message),
    });
  };
}

/** Parse `ruff check --output-format=json` stdout into normalized findings. */
export function parseRuffJson(text: string, root: string): Finding[] {
  const arr = safeJsonParse(text);
  if (!Array.isArray(arr)) return [];
  return dedupeSort(
    (arr as any[]).map((d) => {
      const ruleId = optStr(d.code);
      return extFinding({
        source: "ruff", file: rel(root, String(d.filename ?? "")),
        line: optInt(d.location?.row, 1), column: Math.max(0, optInt(d.location?.column, 1) - 1),
        message: formatExtMsg("ruff", ruleId, d.message), severity: ruffSeverity(ruleId), ruleId,
      });
    })
  );
}

const mapEslint = buildMessageMapper({
  source: "eslint", ruleId: (m) => optStr(m.ruleId),
  severity: (m) => eslintSeverity(m.severity), column: (m) => m.column,
});

/** Parse `eslint --format json` stdout into normalized findings. */
export function parseEslintJson(text: string, root: string): Finding[] {
  const arr = safeJsonParse(text);
  if (!Array.isArray(arr)) return [];
  const entries = (arr as any[]).map((f): [string, any] => [String(f.filePath ?? ""), f]);
  return collectFileMessages(entries, root, mapEslint);
}

const MYPY_RE = /^(.+?):(\d+)(?::(\d+))?:\s*(error|warning|note):\s*(.*?)(?:\s*\[([a-zA-Z-]+)\])?\s*$/;

/** Parse `mypy` text output into normalized findings (`note` lines omitted). */
export function parseMypyOutput(text: string, root: string): Finding[] {
  const out: Finding[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(MYPY_RE);
    if (!m || m[4] === "note") continue;
    out.push(extFinding({
      source: "mypy", file: rel(root, m[1]), line: parseInt(m[2], 10),
      column: m[3] ? Math.max(0, parseInt(m[3], 10) - 1) : 0,
      message: formatExtMsg("mypy", m[6], m[5]), severity: mypySeverity(m[4]), ruleId: m[6],
    }));
  }
  return dedupeSort(out);
}

const TSC_RE = /^(.+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.*)$/;

/** Parse `tsc --pretty false` diagnostics into normalized findings. */
export function parseTscOutput(text: string, root: string): Finding[] {
  const out: Finding[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(TSC_RE);
    if (!m) continue;
    out.push(extFinding({
      source: "tsc", file: rel(root, m[1]), line: parseInt(m[2], 10),
      column: Math.max(0, parseInt(m[3], 10) - 1),
      message: formatExtMsg("tsc", m[4], m[5]), severity: tscSeverity(), ruleId: m[4],
    }));
  }
  return dedupeSort(out);
}

const VULTURE_RE = /^(.+?):(\d+):\s*(.*?)\s*\((\d+)% confidence\)\s*$/;

/** Parse `vulture` text output into `dead_code` findings. */
export function parseVultureOutput(text: string, root: string): Finding[] {
  const out: Finding[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(VULTURE_RE);
    if (!m) continue;
    const confidence = parseInt(m[4], 10);
    out.push(extFinding({
      source: "vulture", kind: "dead_code", file: rel(root, m[1]), line: parseInt(m[2], 10),
      column: 0, message: `[vulture] ${m[3].trim()} (${confidence}% confidence)`, severity: vultureSeverity(confidence),
    }));
  }
  return dedupeSort(out);
}

function jsonFilesRecord(text: string): Record<string, any> | null {
  const obj = safeJsonParse(text);
  if (typeof obj !== "object" || obj === null) return null;
  const files = (obj as any).files;
  return typeof files === "object" && files !== null ? files : null;
}

const mapPhpstan = buildMessageMapper({
  source: "phpstan", ruleId: (m) => optStr(m.identifier, "") || undefined, severity: () => phpstanSeverity(),
});

/** Parse `phpstan analyse --error-format=json` output into normalized findings. */
export function parsePhpstanJson(text: string, root: string): Finding[] {
  const files = jsonFilesRecord(text);
  return files ? collectFileMessages(Object.entries(files), root, mapPhpstan) : [];
}

const mapPhpcs = buildMessageMapper({
  source: "phpcs", ruleId: (m) => optStr(m.source),
  severity: (m) => phpcsSeverity(optStr(m.type, "WARNING")), column: (m) => m.column,
});

/** Parse `phpcs --report=json` output into normalized findings. */
export function parsePhpcsJson(text: string, root: string): Finding[] {
  const files = jsonFilesRecord(text);
  return files ? collectFileMessages(Object.entries(files), root, mapPhpcs) : [];
}

function parserForTool(tool: ExternalToolId): (text: string, root: string) => Finding[] {
  switch (tool) {
    case "ruff": return parseRuffJson;
    case "eslint": return parseEslintJson;
    case "mypy": return parseMypyOutput;
    case "tsc": return parseTscOutput;
    case "vulture": return parseVultureOutput;
    case "phpstan": return parsePhpstanJson;
    case "phpcs": return parsePhpcsJson;
  }
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  spawnError: string;
}

function toExecResult(error: ExecFileException | null, stdout: string, stderr: string): ExecResult {
  const code = error && typeof error.code === "number" ? error.code : error ? -1 : 0;
  return {
    stdout: stdout ?? "",
    stderr: stderr ?? "",
    exitCode: code,
    timedOut: !!error && error.killed === true,
    spawnError: error && code === -1 ? String(error.message) : "",
  };
}

function execFileAsync(opts: {
  binary: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
}): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      opts.binary,
      opts.args,
      { cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: MAX_BUFFER, encoding: "utf8" },
      (error, stdout, stderr) => resolve(toExecResult(error, stdout, stderr))
    );
  });
}

async function versionOf(binary: string): Promise<string> {
  try {
    const res = await execFileAsync({ binary, args: ["--version"], cwd: process.cwd(), timeoutMs: VERSION_TIMEOUT_MS });
    return res.stdout.split("\n")[0].trim() || "unknown";
  } catch {
    return "unknown";
  }
}

const BASE_FLAGS: Record<Exclude<ExternalToolId, "tsc">, string[]> = {
  ruff: ["check", "--output-format=json", "--no-cache", "--force-exclude"],
  eslint: ["--format", "json"],
  mypy: ["--show-error-codes", "--no-error-summary", "--no-pretty"],
  vulture: ["--min-confidence", "60"],
  phpstan: ["analyse", "--error-format=json", "--level=max", "--no-progress"],
  phpcs: ["--report=json", "--standard=PSR12"],
};

function findTsConfig(root: string): string | undefined {
  return findAncestor(root, (dir) => {
    const p = path.join(dir, "tsconfig.json");
    return fs.existsSync(p) ? p : undefined;
  });
}

function buildArgs(ctx: {
  tool: ExternalToolId;
  cwd: string;
  files: string[];
  extraArgs: string[];
  tsconfig?: string;
}): string[] {
  if (ctx.tool === "tsc") {
    return ctx.tsconfig
      ? ["--noEmit", "--pretty", "false", "-p", ctx.tsconfig]
      : ["--noEmit", "--pretty", "false", ...ctx.extraArgs, ...ctx.files];
  }
  return [...BASE_FLAGS[ctx.tool], ...ctx.extraArgs, ...ctx.files];
}

function mapTscFindingsToRoot(findings: Finding[], tscCwd: string, root: string): Finding[] {
  if (path.resolve(tscCwd) === path.resolve(root)) return findings;
  const out: Finding[] = [];
  for (const f of findings) {
    const mapped = rel(root, path.resolve(tscCwd, f.file));
    if (!mapped.startsWith("..")) out.push({ ...f, file: mapped });
  }
  return out;
}

function extractToolError(res: ExecResult, timeoutMs: number, findingsCount: number): string | undefined {
  // A timeout or a spawn failure means the scan never completed: the error
  // stands even when partial output parsed into findings. A partial scan
  // must not be indistinguishable from a completed one.
  if (res.timedOut) return `timed out after ${timeoutMs}ms (partial output parsed)`;
  if (res.spawnError) return `failed to run: ${res.spawnError.slice(0, 200)}`;
  // Linters exit non-zero when they report diagnostics, so exit status and
  // stderr are only error signals when nothing parseable came back.
  if (findingsCount > 0) return undefined;
  const stderrFirst = res.stderr.split("\n")[0].trim();
  if (stderrFirst) return `exited ${res.exitCode}: ${stderrFirst.slice(0, 200)}`;
  return res.exitCode !== 0 ? `exited with code ${res.exitCode} and no parseable output` : undefined;
}

/** Inputs for running a single external linter subprocess. */
export interface ToolRunInput {
  tool: ExternalToolId;
  binary: string;
  root: string;
  files: string[];
  extraArgs: string[];
  timeoutMs: number;
}

/** Run one external tool against root-relative files. Never rejects. */
export async function runTool(input: ToolRunInput): Promise<ToolRunOutput> {
  const target = filesFor(input.tool, input.files);
  if (target.length === 0) return { version: "unknown", findings: [], durationMs: 0 };
  const tsconfig = input.tool === "tsc" ? findTsConfig(input.root) : undefined;
  const cwd = tsconfig ? path.dirname(tsconfig) : input.root;
  const version = await versionOf(input.binary);
  const args = buildArgs({ tool: input.tool, cwd, files: target, extraArgs: input.extraArgs, tsconfig });
  const start = Date.now();
  const res = await execFileAsync({
    binary: input.binary,
    args,
    cwd,
    timeoutMs: input.timeoutMs > 0 ? input.timeoutMs : 120_000,
  });
  const parsed = parserForTool(input.tool)(res.stdout, cwd);
  const findings = input.tool === "tsc" ? mapTscFindingsToRoot(parsed, cwd, input.root) : parsed;
  const error = extractToolError(res, input.timeoutMs, findings.length);
  return { version, findings, durationMs: Date.now() - start, ...(error ? { error } : {}) };
}
