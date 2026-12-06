#!/usr/bin/env node
// codeready CLI: analyze | audit | hotspots | compare | trend | record | mcp
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { analyzeRoot, VERSION, AnalyzeOptions } from "./engine";
import { formatAnalyze, formatAudit, formatHotspots, formatCompare, gateForRepo, toJsonResult } from "./output";
import { compareAnalyses, CompareTask } from "./compare";
import { toSarif } from "./sarif";
import { recordTrend, readTrends } from "./trend";
import { getHeadCommit, isGitRepo } from "./git/churn";
import { loadConfig } from "./external/config";
import { AnalysisResult, CodeReadyConfig, GateVerdict } from "./model";

const TASKS: CompareTask[] = ["feature_addition", "refactor", "bugfix", "ai_generated_review"];

function usage(): string {
  return [
    `codeready v${VERSION} — deterministic code quality & completeness gate`,
    "",
    "usage:",
    "  codeready analyze <path> [--json] [--sarif] [--top N] [--task T]",
    "           [--with ruff,mypy] [--without eslint] [--no-external] [--allow-local-tools]",
    "  codeready audit <path> [--json]",
    "  codeready hotspots <path> [--top N] [--json]",
    `  codeready compare <before> <after> --task <${TASKS.join("|")}> [--json]`,
    "           (<before>/<after> may be directory paths or git refs)",
    "  codeready trend <path> [--last N]",
    "  codeready record <path>",
    "  codeready mcp   (start MCP server on stdio)",
    "",
    "config: codeready.json (or .codeready.json) discovered by walking up from <path>.",
    "exit codes: 0 pass, 1 warning, 2 fail",
  ].join("\n");
}

function exitFor(v: GateVerdict): number {
  return v === "pass" ? 0 : v === "warning" ? 1 : 2;
}

function flagVal(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function csvFlag(args: string[], flag: string): string[] | undefined {
  const v = flagVal(args, flag);
  return v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
}

interface CliFlags {
  json: boolean;
  sarif: boolean;
  top: number;
  task: CompareTask | undefined;
  opts: AnalyzeOptions;
  last: number;
}

function parseFlags(args: string[]): CliFlags {
  const topRaw = flagVal(args, "--top");
  const lastRaw = flagVal(args, "--last");
  const task = flagVal(args, "--task") as CompareTask | undefined;
  return {
    json: args.includes("--json"),
    sarif: args.includes("--sarif"),
    top: topRaw ? parseInt(topRaw, 10) || 10 : 10,
    task,
    last: lastRaw ? parseInt(lastRaw, 10) || 10 : 10,
    opts: {
      task,
      withTools: csvFlag(args, "--with"),
      withoutTools: csvFlag(args, "--without"),
      skipExternal: args.includes("--no-external"),
      // Absent flag stays undefined; CODEREADY_ALLOW_LOCAL_TOOLS=1 is the other caller-side opt-in. A tree's own codeready.json can request local binaries but never authorize them.
      allowLocalTools: args.includes("--allow-local-tools") ? true : undefined,
    },
  };
}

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
  if (!target) {
    console.error("missing <path>");
    return 2;
  }
  const points = readTrends(target, flags.last);
  if (flags.json) console.log(JSON.stringify(points, null, 2));
  else printTrendPoints(points);
  return 0;
}

async function runRecordCmd(target: string | undefined): Promise<number> {
  if (!target) {
    console.error("missing <path>");
    return 2;
  }
  const result = await analyzeRoot(target, {});
  const point = recordTrend(result.root, result, await getHeadCommit(result.root));
  console.log(
    `recorded ${point.commit.slice(0, 8)} readiness=${point.readiness} ` +
      `avgCog=${point.avgCognitive} dup=${point.duplicationRate}% findings=${point.findings}`
  );
  return 0;
}

function renderAnalyzeOutput(ctx: {
  cmd: "analyze" | "audit" | "hotspots";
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

function auditGateVerdict(result: AnalysisResult): GateVerdict {
  const fc = result.summary.findings;
  if (fc.stub > 0 || fc.parse_error > 0 || fc.no_analyzable_files > 0) return "fail";
  return result.summary.readiness < 90 ? "warning" : "pass";
}

async function runAnalyzeLikeCmd(
  cmd: "analyze" | "audit" | "hotspots",
  target: string | undefined,
  flags: CliFlags
): Promise<number> {
  if (!target) {
    console.error("missing <path>");
    return 2;
  }
  const result = await analyzeRoot(target, flags.opts);
  const cfg = loadConfig(result.root);
  renderAnalyzeOutput({ cmd, result, flags, cfg });
  if (flags.sarif || cmd === "analyze") return exitFor(gateForRepo(result, flags.task, cfg));
  if (cmd !== "audit") return 0;
  return exitFor(auditGateVerdict(result));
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
    const r1 = await analyzeRoot(b.dir, ctx.flags.opts);
    const r2 = await analyzeRoot(a.dir, ctx.flags.opts);
    const c = compareAnalyses(r1, r2, task);
    console.log(ctx.flags.json ? JSON.stringify(c, null, 2) : formatCompare(c));
    return exitFor(c.gate.verdict);
  } finally {
    b.cleanup?.();
    a.cleanup?.();
  }
}

async function dispatch(cmd: string, args: string[], flags: CliFlags): Promise<number> {
  if (cmd === "mcp") {
    await import("./mcp");
    return 0;
  }
  if (cmd === "trend") return runTrendCmd(args[1], flags);
  if (cmd === "record") return runRecordCmd(args[1]);
  if (cmd === "analyze" || cmd === "audit" || cmd === "hotspots") {
    return runAnalyzeLikeCmd(cmd, args[1], flags);
  }
  if (cmd === "compare") return runCompareCmd({ before: args[1], after: args[2], flags });
  console.error(`unknown command: ${cmd}\n${usage()}`);
  return 2;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(usage());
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
