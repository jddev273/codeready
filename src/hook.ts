// Agent hook entry point: one gate, spoken in each platform's hook dialect.
// Claude Code and Codex Stop hooks can block the turn from ending; Antigravity's
// Stop hook answers with a continue decision that re-enters the loop; Cursor's
// stop hook can only send a follow-up message, so it is labeled advisory.
import * as fs from "fs";
import * as path from "path";
import { analyzeRoot } from "./engine";
import { selectDiffFiles, gitTopLevel } from "./git/changed";
import { applyBaseline, baselineGate, loadBaseline, DEFAULT_BASELINE } from "./baseline";
import { gateForRepo } from "./output";
import { AnalysisResult, Finding } from "./model";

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

function blockingFindings(result: AnalysisResult): Finding[] {
  return result.files
    .flatMap((f) => f.findings)
    .filter(
      (f) =>
        f.kind === "stub" ||
        f.kind === "parse_error" ||
        f.kind === "no_analyzable_files" ||
        (f.severity === "fail" && f.evidence !== "lore")
    );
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

async function diffGateResult(platform: HookPlatform, absRoot: string): Promise<AnalysisResult | null> {
  // A commit is judged on what it stages; an agent turn on everything it
  // touched, staged or not, because agents rarely stage their own work.
  const selection = selectDiffFiles(absRoot, platform === "pre-commit" ? "staged" : "changed");
  if (selection.files.length === 0) return null; // clean diff: nothing to gate
  const result = await analyzeRoot(absRoot, {
    onlyFiles: selection.files,
    allowEmpty: true,
    skipExternal: true,
  });
  result.scope = { mode: selection.mode, files: selection.files.length };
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
      : await analyzeRoot(absRoot, { skipExternal: true });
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

/** Run the diff-scoped gate and answer in the platform's hook dialect. */
export async function runHook(platform: HookPlatform, root: string): Promise<HookOutcome> {
  const payload = platform === "pre-commit" ? {} : readStdinJson();
  // Loop guard: if this turn already continued because a Stop hook blocked
  // it, do not block again. The agent had its chance to fix the findings.
  // Antigravity names the same flag continuationActive.
  if (payload.stop_hook_active === true) return passOutcome(platform);
  if (platform === "antigravity" && payload.continuationActive === true) {
    return passOutcome(platform);
  }
  // Antigravity runs the hook with the .agents/ folder as the process cwd,
  // not the project root; the payload's cwd field names the project, and it
  // wins over the path argument whenever it is present.
  const gateRoot =
    platform === "antigravity" && typeof payload.cwd === "string" && payload.cwd !== ""
      ? payload.cwd
      : root;
  const result = await gateResult(platform, gateRoot);
  if (!result) return passOutcome(platform);
  const findings = blockingFindings(result);
  if (!failed(result, findings)) return passOutcome(platform);
  const shown = findings.length
    ? findings
    : result.files.flatMap((f) => f.findings).filter((f) => f.severity !== "info");
  return failOutcome(platform, reasonText(result, shown));
}
