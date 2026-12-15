// Agent hook entry point: one gate, spoken in each platform's hook dialect.
// Claude Code and Codex Stop hooks can block the turn from ending; Antigravity's
// Stop hook answers with a continue decision that re-enters the loop; Cursor's
// stop hook can only send a follow-up message, so it is labeled advisory.
import * as fs from "fs";
import * as path from "path";
import { execFile } from "child_process";
import { analyzeRoot } from "./engine";
import { selectDiffFiles, gitTopLevel } from "./git/changed";
import { applyDiffPasses } from "./git/diffPasses";
import { applyTestWeakening } from "./git/testWeakening";
import { applyBaseline, baselineGate, loadBaseline, DEFAULT_BASELINE } from "./baseline";
import { complexityGateFailures, gateForRepo } from "./output";
import { AnalysisResult, CodeReadyConfig, Finding, HookCommandConfig } from "./model";
import {
  complexityThresholds,
  ComplexityThresholds,
  configProblems,
  hookCommandsAllowed,
  loadConfig,
} from "./external/config";

/** Platforms `codeready hook` can answer for. */
export type HookPlatform = "claude" | "codex" | "cursor" | "antigravity" | "pre-commit";

/** What a hook run should print and exit with. */
export interface HookOutcome {
  code: number;
  stdout: string;
  stderr: string;
}

function readStdinJson(): Record<string, unknown> {
  if (process.stdin.isTTY) return {};
  try {
    const text = fs.readFileSync(0, "utf8").trim();
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * A new suppression, skipped test or test weakening in the changed files
 * is a turn-local bypass: it blocks at warning severity, not just fail.
 * Test weakening is computed from the diff itself, so it is new by
 * construction and never carries the preExisting mark.
 */
function isBlockingBypass(f: Finding): boolean {
  return (
    (f.kind === "suppression" || f.kind === "skipped_test" || f.kind === "test_weakening") &&
    f.severity !== "info" &&
    !f.preExisting
  );
}

function isBlocking(f: Finding): boolean {
  // A finding that already exists at HEAD is inherited, not new: it is
  // reported, never blocking — the hook judges the change.
  if (f.kind === "stub" || (f.kind === "parse_error" && f.severity === "fail")) {
    return !f.preExisting;
  }
  if (f.kind === "no_analyzable_files") return true;
  if (isBlockingBypass(f)) return true;
  return f.severity === "fail" && f.evidence !== "lore" && !f.preExisting;
}

function blockingFindings(result: AnalysisResult): Finding[] {
  return result.files.flatMap((f) => f.findings).filter(isBlocking);
}

/**
 * Findings synthesized from raw complexity metrics. A function past the
 * fail limits fails the gate without emitting a finding of its own, so
 * without these the block reason would be an empty list. In diff-scoped
 * runs the new-only rules decide which functions those are: inherited
 * complexity that did not grow stays out of the reason.
 */
function complexityFindings(result: AnalysisResult, t: ComplexityThresholds): Finding[] {
  return complexityGateFailures(result, t).map((fn) => ({
      kind: "complexity_regression" as const,
      file: fn.file,
      line: fn.line,
      column: 0,
      message:
        `"${fn.name}" is too complex: cyclomatic ${fn.cyclomatic}, cognitive ${fn.cognitive} ` +
        `(fail limits ${t.cyclomaticFail}/${t.cognitiveFail})`,
      functionId: fn.id,
      severity: "fail" as const,
      evidence: "codeready" as const,
      source: "codeready" as const,
    }));
}

/**
 * The findings a block reason lists: the blocking ones (or every non-info
 * finding when none block), plus the raw-complexity failures. A function
 * past the complexity fail limits fails the gate without emitting a finding
 * of its own, so without the merge the reason could list only an unrelated
 * warning and never name the function that actually failed. Under a
 * baseline, complexity already speaks through complexity_regression
 * findings and accepted complexity must stay silent, so no merge there.
 */
function shownFindings(result: AnalysisResult, findings: Finding[], t: ComplexityThresholds): Finding[] {
  const visible = result.files.flatMap((f) => f.findings).filter((f) => f.severity !== "info");
  const shown = findings.length ? [...findings] : visible;
  if (result.baseline) return shown;
  for (const cf of complexityFindings(result, t)) {
    const already = shown.some(
      (f) =>
        f.kind === "complexity_regression" &&
        (f.functionId === cf.functionId || (f.file === cf.file && f.line === cf.line))
    );
    if (!already) shown.push(cf);
  }
  return shown;
}

function reasonText(result: AnalysisResult, findings: Finding[]): string {
  const lines = findings
    .slice(0, 10)
    .map((f) => `- ${f.file}:${f.line} ${f.kind} — ${f.message}`);
  const more = findings.length > 10 ? `\n- and ${findings.length - 10} more` : "";
  return (
    `CodeReady gate failed: the changed code is not done yet ` +
    `(readiness ${result.summary.readiness}/100). Fix these, then finish:\n` +
    lines.join("\n") +
    more
  );
}

/**
 * The empty-diff case: no files remain to analyze, but a change can
 * still delete a test file outright, and that deletion is gateable on
 * its own. Run the test-weakening pass over an empty result; only its
 * findings make this anything but a clean diff.
 */
async function emptyDiffResult(absRoot: string, mode: "changed" | "staged"): Promise<AnalysisResult | null> {
  const empty = await analyzeRoot(absRoot, {
    onlyFiles: [],
    allowEmpty: true,
    hookProfile: true,
    skipChurn: true,
    skipExternal: true,
  });
  empty.scope = { mode, files: 0 };
  await applyTestWeakening(empty, loadConfig(absRoot), gitTopLevel(absRoot)!);
  return empty.files.length > 0 ? empty : null;
}

async function diffGateResult(platform: HookPlatform, absRoot: string): Promise<AnalysisResult | null> {
  // A commit is judged on what it stages; an agent turn on everything it
  // touched, staged or not, because agents rarely stage their own work.
  const selection = selectDiffFiles(absRoot, platform === "pre-commit" ? "staged" : "changed");
  if (selection.files.length === 0) return emptyDiffResult(absRoot, selection.mode);
  const result = await analyzeRoot(absRoot, {
    onlyFiles: selection.files,
    fileContents: selection.contents,
    allowEmpty: true,
    hookProfile: true,
    skipChurn: true,
  });
  result.scope = { mode: selection.mode, files: selection.files.length };
  await applyDiffPasses(result, loadConfig(absRoot));
  return result;
}

function applyCommittedBaseline(result: AnalysisResult, absRoot: string): void {
  const baselineFile = path.join(absRoot, DEFAULT_BASELINE);
  if (!fs.existsSync(baselineFile)) return;
  applyBaseline(result, loadBaseline(baselineFile));
  result.baseline = baselineFile;
}

async function gateResult(platform: HookPlatform, root: string): Promise<AnalysisResult | null> {
  const absRoot = path.resolve(root);
  // Outside git there is no diff to scope to, so the whole tree is gated.
  const result =
    gitTopLevel(absRoot) !== null
      ? await diffGateResult(platform, absRoot)
      : await analyzeRoot(absRoot, { hookProfile: true, skipChurn: true });
  if (result) applyCommittedBaseline(result, absRoot);
  return result;
}

function failed(result: AnalysisResult, findings: Finding[]): boolean {
  if (findings.length > 0) return true;
  return result.baseline ? baselineGate(result) === "fail" : gateForRepo(result) === "fail";
}

function passOutcome(platform: HookPlatform): HookOutcome {
  // Codex Stop expects JSON on stdout; Cursor and Antigravity read JSON too.
  // Claude Code and pre-commit are happiest with silence.
  const stdout =
    platform === "codex" || platform === "cursor" || platform === "antigravity" ? "{}\n" : "";
  return { code: 0, stdout, stderr: "" };
}

function failOutcome(platform: HookPlatform, reason: string): HookOutcome {
  if (platform === "pre-commit") return { code: 1, stdout: "", stderr: `${reason}\n` };
  if (platform === "cursor") {
    return { code: 0, stdout: `${JSON.stringify({ followup_message: reason })}\n`, stderr: "" };
  }
  if (platform === "antigravity") {
    // Antigravity's Stop contract: "continue" prevents the agent from
    // stopping and re-enters the loop with the reason as a system message.
    return { code: 0, stdout: `${JSON.stringify({ decision: "continue", reason })}\n`, stderr: "" };
  }
  // Claude Code and Codex: JSON block decision on stdout, exit 0. This is
  // the documented shape for test-style Stop hooks on both platforms.
  return { code: 0, stdout: `${JSON.stringify({ decision: "block", reason })}\n`, stderr: "" };
}

/**
 * Loop guard: if this turn already continued because a Stop hook blocked
 * it, do not block again. The agent had its chance to fix the findings.
 * Antigravity names the same flag continuationActive.
 */
function loopGuardTripped(platform: HookPlatform, payload: Record<string, unknown>): boolean {
  if (payload.stop_hook_active === true) return true;
  return platform === "antigravity" && payload.continuationActive === true;
}

/**
 * Antigravity runs the hook with the .agents/ folder as the process cwd,
 * not the project root; the payload's cwd field names the project, and it
 * wins over the path argument whenever it is present.
 */
function gateRootFor(platform: HookPlatform, payload: Record<string, unknown>, root: string): string {
  const cwd = payload.cwd;
  return platform === "antigravity" && typeof cwd === "string" && cwd !== "" ? cwd : root;
}

/** Default per-command timeout for `hooks.commands` entries. */
export const HOOK_COMMAND_TIMEOUT_MS = 30_000;

interface CommandFailure {
  label: string;
  detail: string;
}

function runOneHookCommand(cmd: HookCommandConfig, cwd: string): Promise<CommandFailure | null> {
  const label = [cmd.command, ...(cmd.args ?? [])].join(" ");
  const timeoutMs = cmd.timeoutMs ?? HOOK_COMMAND_TIMEOUT_MS;
  return new Promise((resolve) => {
    execFile(cmd.command, cmd.args ?? [], { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(null);
      const out = `${stdout ?? ""}${stderr ?? ""}`.trim().slice(0, 500);
      const detail = (err as { killed?: boolean }).killed ? `timed out after ${timeoutMs}ms` : out || err.message;
      resolve({ label, detail });
    });
  });
}

/** What a hook-commands pass produced: the failures, and how many configured commands were skipped for lack of opt-in. */
interface HookCommandsOutcome {
  failures: CommandFailure[];
  skipped: number;
}

/**
 * Extra commands from the project's own `hooks.commands` config. They are
 * the tree asking to execute its own code, so — exactly like custom tools
 * and project-local binaries — they run only under the caller's opt-in
 * (CODEREADY_ALLOW_HOOK_COMMANDS=1). Installing a hook is not that opt-in:
 * a later checkout can edit codeready.json, and the edited file must not
 * acquire execution rights from an install that predates it. Without the
 * opt-in the commands are reported as skipped, never executed.
 */
async function runHookCommands(config: CodeReadyConfig, cwd: string): Promise<HookCommandsOutcome> {
  const commands = config.hooks?.commands ?? [];
  if (commands.length === 0) return { failures: [], skipped: 0 };
  if (!hookCommandsAllowed()) return { failures: [], skipped: commands.length };
  const settled = await Promise.all(commands.map((c) => runOneHookCommand(c, cwd)));
  return { failures: settled.filter((f): f is CommandFailure => f !== null), skipped: 0 };
}

function commandsReason(failures: CommandFailure[]): string {
  const lines = failures.map((f) => `- ${f.label}: ${f.detail}`);
  return `CodeReady hook commands failed:\n${lines.join("\n")}`;
}

/** The note a hook outcome carries when configured project commands were skipped for lack of caller opt-in. */
function skippedCommandsNote(skipped: number): string {
  const noun = skipped === 1 ? "entry" : "entries";
  return (
    `Note: ${skipped} hooks.commands ${noun} skipped — project commands run only under the ` +
    `caller's opt-in (CODEREADY_ALLOW_HOOK_COMMANDS=1).`
  );
}

/** A passing outcome; a skipped-commands note rides on stderr, where it informs without changing the decision. */
function passWithNote(platform: HookPlatform, note: string): HookOutcome {
  const pass = passOutcome(platform);
  return note ? { ...pass, stderr: `${note}\n` } : pass;
}

/** Compose the hook outcome from the gate result and any extra-command failures. */
function finishHook(ctx: {
  platform: HookPlatform;
  result: AnalysisResult | null;
  config: CodeReadyConfig;
  commands: HookCommandsOutcome;
}): HookOutcome {
  const { platform, result, config, commands } = ctx;
  const note = commands.skipped > 0 ? skippedCommandsNote(commands.skipped) : "";
  if (!result) {
    return commands.failures.length
      ? failOutcome(platform, commandsReason(commands.failures))
      : passWithNote(platform, note);
  }
  const findings = blockingFindings(result);
  const gateFailed = failed(result, findings);
  if (!gateFailed && commands.failures.length === 0) return passWithNote(platform, note);
  return failOutcome(platform, blockSections({ result, findings, gateFailed, config, commands, note }));
}

/** The sections of a block reason: the gate's findings, any hook-command failures, and the skipped-commands note. */
function blockSections(ctx: {
  result: AnalysisResult;
  findings: Finding[];
  gateFailed: boolean;
  config: CodeReadyConfig;
  commands: HookCommandsOutcome;
  note: string;
}): string {
  const sections: string[] = [];
  if (ctx.gateFailed) {
    sections.push(reasonText(ctx.result, shownFindings(ctx.result, ctx.findings, complexityThresholds(ctx.config))));
  }
  if (ctx.commands.failures.length > 0) sections.push(commandsReason(ctx.commands.failures));
  if (ctx.note) sections.push(ctx.note);
  return sections.join("\n\n");
}

/** Run the diff-scoped gate and answer in the platform's hook dialect. */
export async function runHook(platform: HookPlatform, root: string): Promise<HookOutcome> {
  const payload = platform === "pre-commit" ? {} : readStdinJson();
  if (loopGuardTripped(platform, payload)) return passOutcome(platform);
  const absRoot = path.resolve(gateRootFor(platform, payload, root));
  const config = loadConfig(absRoot);
  const configErrors = configProblems(absRoot, config);
  if (configErrors.length > 0) {
    const reason = `CodeReady gate failed: codeready.json is invalid:\n${configErrors.map((e) => `- ${e}`).join("\n")}`;
    return failOutcome(platform, reason);
  }
  const result = await gateResult(platform, absRoot);
  const commands = await runHookCommands(config, absRoot);
  return finishHook({ platform, result, config, commands });
}
