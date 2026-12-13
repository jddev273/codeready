#!/usr/bin/env node
// codeready CLI entry point: usage, dispatch, and the commands small enough
// to live here. The gate commands and the integration commands have their
// own modules under commands/, so this file stays a table of contents.
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { analyzeRoot, VERSION } from "./engine";
import { formatCompare } from "./output";
import { compareAnalyses, CompareTask } from "./compare";
import { recordTrend, readTrends } from "./trend";
import { getHeadCommit, isGitRepo } from "./git/churn";
import { CliFlags, exitFor, isMissingPath, parseFlags, TASKS } from "./commands/args";
import { configProblems, loadConfig } from "./external/config";
import { runAnalyzeLikeCmd, runBaselineCmd } from "./commands/analyze";
import { runHookCmd, runInitCmd } from "./commands/integrations";

const USAGE = [
  `codeready v${VERSION} — deterministic code quality & completeness gate`,
  "",
  "usage:",
  "  codeready analyze <path> [--json] [--sarif] [--top N] [--task T]",
  "           [--with ruff,mypy] [--without eslint] [--no-external] [--allow-local-tools] [--allow-custom-tools]",
  "  codeready audit <path> [--json]",
  "  codeready hotspots <path> [--top N] [--json]",
  `  codeready compare <before> <after> --task <${TASKS.join("|")}> [--json]`,
  "           (<before>/<after> may be directory paths or git refs)",
  "  codeready audit|analyze <path> --changed|--staged   (diff-scoped: only changed or staged files)",
  "  codeready audit|analyze <path> --baseline [file]    (ratchet: only new or worsened debt blocks)",
  "  codeready baseline <path> [--output file] [--force]  (record existing debt)",
  "  codeready init [path] [--claude] [--codex] [--cursor] [--antigravity] [--pre-commit] [--ci] [--all] [--dry-run] [--command CMD]",
  "  codeready hook <claude|codex|cursor|antigravity|pre-commit> [path]  (called by agent hooks, not by hand)",
  "  codeready trend <path> [--last N]",
  "  codeready record <path>",
  "  codeready mcp   (start MCP server on stdio)",
  "",
  "config: codeready.json (or .codeready.json) discovered by walking up from <path>.",
  "exit codes: 0 pass, 1 warning, 2 fail",
].join("\n");

function printTrendPoints(points: ReturnType<typeof readTrends>): void {
  if (!points.length) {
    console.log("no trend history — run `codeready record <path>` first.");
    return;
  }
  for (const p of points) {
    console.log(
      `${p.date.slice(0, 10)} ${p.commit.slice(0, 8)} readiness=${p.readiness} ` +
        `avgCog=${p.avgCognitive} dup=${p.duplicationRate}% findings=${p.findings} ext=${p.externalFindings}`
    );
  }
}

function runTrendCmd(target: string | undefined, flags: CliFlags): number {
  if (isMissingPath(target)) return 2;
  const points = readTrends(target, flags.last);
  if (flags.json) console.log(JSON.stringify(points, null, 2));
  else printTrendPoints(points);
  return 0;
}

/** Config problems for a target tree, printed the way the gate commands print them. */
function reportConfigProblems(target: string): string[] {
  const root = path.resolve(target);
  const errors = configProblems(root, loadConfig(root));
  for (const e of errors) console.error(`codeready: invalid codeready.json: ${e}`);
  return errors;
}

/** True when either compare side's config is unusable; both sides are reported before failing. */
function compareConfigInvalid(b: ResolvedTarget, a: ResolvedTarget): boolean {
  const before = reportConfigProblems(b.dir).length > 0;
  const after = reportConfigProblems(a.dir).length > 0;
  return before || after;
}

async function runRecordCmd(target: string | undefined): Promise<number> {
  if (isMissingPath(target)) return 2;
  if (reportConfigProblems(target).length > 0) return 2;
  const result = await analyzeRoot(target, {});
  const point = recordTrend(result.root, result, await getHeadCommit(result.root));
  console.log(
    `recorded ${point.commit.slice(0, 8)} readiness=${point.readiness} ` +
      `avgCog=${point.avgCognitive} dup=${point.duplicationRate}% findings=${point.findings}`
  );
  return 0;
}

interface ResolvedTarget {
  dir: string;
  cleanup?: () => void;
}

function isGitTreeRef(cwd: string, spec: string): boolean {
  try {
    execFileSync("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", `${spec}^{tree}`], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function worktreeCleanup(cwd: string, tmp: string): () => void {
  return () => {
    try {
      execFileSync("git", ["-C", cwd, "worktree", "remove", "--force", tmp], { stdio: "ignore" });
    } catch {
      // Best-effort cleanup if worktree already pruned.
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  };
}

function resolveCompareTarget(spec: string): ResolvedTarget {
  const cwd = process.cwd();
  if (fs.existsSync(spec) || !isGitRepo(cwd) || !isGitTreeRef(cwd, spec)) return { dir: spec };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeready-wt-"));
  try {
    execFileSync("git", ["-C", cwd, "worktree", "add", "--detach", tmp, spec], { stdio: "ignore" });
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  return { dir: tmp, cleanup: worktreeCleanup(cwd, tmp) };
}

function validateCompareArgs(ctx: {
  before: string | undefined;
  after: string | undefined;
  flags: CliFlags;
}): CompareTask | null {
  if (!ctx.before || !ctx.after) {
    console.error("missing <before> <after>");
    return null;
  }
  if (!ctx.flags.task || !TASKS.includes(ctx.flags.task)) {
    console.error(`--task must be one of: ${TASKS.join(", ")}`);
    return null;
  }
  return ctx.flags.task;
}

async function runCompareCmd(ctx: {
  before: string | undefined;
  after: string | undefined;
  flags: CliFlags;
}): Promise<number> {
  const task = validateCompareArgs(ctx);
  if (!task) return 2;
  const b = resolveCompareTarget(ctx.before!);
  const a = resolveCompareTarget(ctx.after!);
  try {
    if (compareConfigInvalid(b, a)) return 2;
    const r1 = await analyzeRoot(b.dir, ctx.flags.opts);
    const r2 = await analyzeRoot(a.dir, ctx.flags.opts);
    return reportCompare(compareAnalyses(r1, r2, task), ctx.flags);
  } finally {
    b.cleanup?.();
    a.cleanup?.();
  }
}

/** Print a compare result (JSON or prose) and map its gate verdict to an exit code. */
function reportCompare(c: ReturnType<typeof compareAnalyses>, flags: CliFlags): number {
  console.log(flags.json ? JSON.stringify(c, null, 2) : formatCompare(c));
  return exitFor(c.gate.verdict);
}

type CommandHandler = (args: string[], flags: CliFlags) => Promise<number> | number;

async function runMcpCmd(): Promise<number> {
  await import("./mcp");
  return 0;
}

/**
 * Every command the CLI answers to. A map rather than an object literal,
 * because a command named "constructor" must stay unknown instead of
 * resolving through the prototype chain.
 */
const COMMANDS = new Map<string, CommandHandler>([
  ["analyze", (args, flags) => runAnalyzeLikeCmd("analyze", args[1], flags)],
  ["audit", (args, flags) => runAnalyzeLikeCmd("audit", args[1], flags)],
  ["hotspots", (args, flags) => runAnalyzeLikeCmd("hotspots", args[1], flags)],
  ["baseline", (args, flags) => runBaselineCmd(args[1], args, flags)],
  ["compare", (args, flags) => runCompareCmd({ before: args[1], after: args[2], flags })],
  ["trend", (args, flags) => runTrendCmd(args[1], flags)],
  ["record", (args) => runRecordCmd(args[1])],
  ["init", (args) => runInitCmd(args)],
  ["hook", (args) => runHookCmd(args)],
  ["mcp", () => runMcpCmd()],
]);

async function dispatch(cmd: string, args: string[], flags: CliFlags): Promise<number> {
  const handler = COMMANDS.get(cmd);
  if (!handler) {
    console.error(`unknown command: ${cmd}\n${USAGE}`);
    return 2;
  }
  return handler(args, flags);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    console.log(VERSION);
    return;
  }
  try {
    process.exitCode = await dispatch(cmd, args, parseFlags(args));
  } catch (err) {
    console.error(`codeready: ${(err as Error).message}`);
    process.exitCode = 2;
  }
}

main();
