// Diff-scoped runs judge what a change adds, not what it inherits.
// This pass analyzes the HEAD version of every changed file with the
// same per-file pipeline the current version went through, then marks
// each current finding whose identity (the baseline findingKey) already
// exists at HEAD as preExisting. It also records HEAD complexity per
// function (result.headComplexity), which is how the complexity gate
// tells a threshold crossed by this change from one crossed long ago.
// Before the first commit there is no HEAD, so every finding counts as
// new by definition.
import * as path from "path";
import { findingKey } from "../baseline";
import { analyzeFileContent } from "../engine";
import {
  AnalysisResult,
  CodeReadyConfig,
  FileResult,
  Finding,
  functionComplexityKey,
} from "../model";
import { repoRelativePath } from "./changed";
import { headBlob } from "./headBypass";

/** Kinds whose gate verdict is new-only in diff-scoped runs. */
const GATEABLE_KINDS: ReadonlySet<string> = new Set([
  "stub",
  "satd",
  "empty_catch",
  "placeholder_return",
  "parse_error",
  "suppression",
  "skipped_test",
]);

function isGateable(f: Finding): boolean {
  return GATEABLE_KINDS.has(f.kind);
}

/** Multiset of a HEAD file version's gateable finding identities. */
function headKeys(head: FileResult): Map<string, number> {
  const keys = new Map<string, number>();
  for (const f of head.findings) {
    if (!isGateable(f)) continue;
    const key = findingKey(f);
    keys.set(key, (keys.get(key) ?? 0) + 1);
  }
  return keys;
}

/** Consume HEAD identities against one file's current findings, marking the inherited ones. */
function markFile(findings: Finding[], keys: Map<string, number>): void {
  for (const f of findings) {
    if (!isGateable(f)) continue;
    const key = findingKey(f);
    const left = keys.get(key) ?? 0;
    if (left > 0) {
      keys.set(key, left - 1);
      f.preExisting = true;
    }
  }
}

function recordHeadComplexity(
  into: Record<string, { cyclomatic: number; cognitive: number }>,
  head: FileResult
): void {
  for (const fn of head.functions) {
    into[functionComplexityKey(head.file, head.functions, fn)] = {
      cyclomatic: fn.cyclomatic,
      cognitive: fn.cognitive,
    };
  }
}

/** A previously clean parse provides a comparison even when only a small region broke. */
function failNewParseErrors(file: FileResult, head: FileResult): void {
  if (head.findings.some((finding) => finding.kind === "parse_error")) return;
  for (const finding of file.findings) {
    if (finding.kind !== "parse_error" || finding.severity !== "warning") continue;
    finding.severity = "fail";
    finding.message = `new parse error in a file that parsed cleanly at HEAD: ${finding.message}`;
  }
}

/** Apply one file's HEAD analysis: mark its inherited findings, record its HEAD complexity. */
async function applyHeadVersion(ctx: {
  result: AnalysisResult;
  file: FileResult;
  config: CodeReadyConfig;
  bytes: Buffer;
  headComplexity: Record<string, { cyclomatic: number; cognitive: number }>;
}): Promise<void> {
  const { result, file, config, bytes, headComplexity } = ctx;
  const head = await analyzeFileContent({
    absPath: path.join(result.root, file.file),
    root: result.root,
    source: bytes.toString("utf8"),
    config,
  });
  markFile(file.findings, headKeys(head));
  failNewParseErrors(file, head);
  recordHeadComplexity(headComplexity, head);
}

/** One changed file against its HEAD version, when HEAD has a version of it at all. */
async function markOneFile(ctx: {
  result: AnalysisResult;
  file: FileResult;
  config: CodeReadyConfig;
  repoRoot: string;
  headComplexity: Record<string, { cyclomatic: number; cognitive: number }>;
}): Promise<boolean> {
  const { result, file, config, repoRoot, headComplexity } = ctx;
  const bytes = headBlob(repoRoot, repoRelativePath(repoRoot, result.root, file.file));
  if (!bytes) return false;
  try {
    await applyHeadVersion({ result, file, config, bytes, headComplexity });
  } catch {
    // One unanalyzable HEAD version must not take the pass down with it.
  }
  return true;
}

/**
 * Mark diff-scoped findings that already exist at HEAD and record HEAD
 * complexity for the changed files' functions. The caller
 * (applyDiffPasses) has already established that the run is diff-scoped
 * inside a git tree. A HEAD version that fails to analyze is skipped —
 * its findings simply all count as new; this pass must never break the
 * gate it serves.
 */
export async function markPreExistingFindings(
  result: AnalysisResult,
  config: CodeReadyConfig,
  repoRoot: string
): Promise<void> {
  const headComplexity: Record<string, { cyclomatic: number; cognitive: number }> = {};
  let sawHead = false;
  for (const file of result.files) {
    if (await markOneFile({ result, file, config, repoRoot, headComplexity })) sawHead = true;
  }
  if (sawHead) result.headComplexity = headComplexity;
}
