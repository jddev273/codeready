// Diff-scoped test-weakening pass: the git half of the anti-cheat
// check. A test_weakening finding exists only relative to HEAD — a test
// deleted, emptied or weakened by this change — so, like
// markPreExistingFindings, this runs as a post-pass on diff-scoped results
// (analyze/audit --changed/--staged and the hooks), never on full trees.
// Pure static comparison of the two versions' test profiles: nothing in
// the analyzed tree is executed.
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { checkOptionsFor, FileCheckOptions } from "../external/config";
import { AnalysisResult, CodeReadyConfig, FileResult, Finding, LanguageId } from "../model";
import { sortFindings } from "../postPasses";
import { languageForFile, parseSource } from "../parsers";
import { extractTestProfile, TestFileProfile } from "../testExtract";
import {
  AddedTest,
  compareTestProfiles,
  DeletedTestCandidate,
  deletedTestMessage,
  isTestFilePath,
  testSignature,
  WeakeningDraft,
} from "../testWeakening";
import { readGitBlob, repoRelativePath } from "./changed";
import { headBlob } from "./headBypass";

const KIND = "test_weakening" as const;

/** The fields of a draft the Finding is built from (the form stays in the comparison layer). */
interface DraftLike {
  testName?: string;
  line: number;
  message: string;
  severity: "warning" | "info";
}

interface FileWork {
  file: FileResult;
  label: string;
  drafts: WeakeningDraft[];
  candidates: DeletedTestCandidate[];
}

interface PooledTest extends AddedTest {
  fromLabel: string;
}

/** Parse one version of a file into its test profile; null when the language has no coverage. */
async function profileOf(language: LanguageId, source: string, file: string): Promise<TestFileProfile | null> {
  const variant = file.toLowerCase().endsWith(".tsx") ? "tsx" : undefined;
  const tree = await parseSource(language, source, variant);
  try {
    return extractTestProfile(language, tree);
  } finally {
    tree.delete();
  }
}

/** Exact staged bytes of `rel` (repo-relative, posix) from the index, or null. */
function indexBlob(repoRoot: string, rel: string): Buffer | null {
  return readGitBlob(repoRoot, `:${rel}`);
}

/** Current bytes of one scoped file: the index in staged runs, the working tree otherwise. */
function currentBytes(ctx: { mode: string; repoRoot: string; repoRel: string; root: string; label: string }): Buffer | null {
  if (ctx.mode === "staged") return indexBlob(ctx.repoRoot, ctx.repoRel);
  try {
    return fs.readFileSync(path.join(ctx.root, ctx.label));
  } catch {
    return null;
  }
}

/** Repo-relative paths deleted by this change (renames are moves, not deletions). */
function deletedPaths(repoRoot: string, mode: string): string[] {
  const args =
    mode === "staged"
      ? ["diff", "--cached", "--name-status", "-z", "-M", "--diff-filter=D"]
      : ["diff", "HEAD", "--name-status", "-z", "-M", "--diff-filter=D"];
  try {
    const text = execFileSync("git", ["-C", repoRoot, ...args], {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const fields = text.split("\0").filter((f) => f.length > 0);
    const out: string[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (fields[i].startsWith("D")) out.push(fields[i + 1]);
    }
    return out;
  } catch {
    return []; // no HEAD yet (pre-first-commit): nothing can have been deleted from it
  }
}

function checksAllow(checks: FileCheckOptions): boolean {
  return !checks.off.has(KIND) && !checks.excluded.has(KIND);
}

function toFinding(ctx: { label: string; draft: DraftLike; checks: FileCheckOptions }): Finding {
  const override = ctx.checks.severity[KIND];
  return {
    kind: KIND,
    file: ctx.label,
    line: ctx.draft.line,
    column: 0,
    message: ctx.draft.message,
    functionId: ctx.draft.testName ? `test:${ctx.draft.testName}` : undefined,
    severity: override ?? ctx.draft.severity,
    evidence: "codeready",
  };
}

/** Compare one changed test file's two versions, and gather the tests it adds to the change. */
async function compareFile(ctx: {
  result: AnalysisResult;
  file: FileResult;
  repoRoot: string;
  config: CodeReadyConfig;
}): Promise<{ work: FileWork | null; added: AddedTest[] }> {
  const { result, file, repoRoot, config } = ctx;
  const label = file.file;
  const none = { work: null, added: [] as AddedTest[] };
  if (!isTestFilePath(label)) return none;
  const language = languageForFile(label);
  if (!language) return none;
  if (!checksAllow(checkOptionsFor(config, label))) return none;
  const repoRel = repoRelativePath(repoRoot, result.root, label);
  const current = currentBytes({ mode: result.scope!.mode, repoRoot, repoRel, root: result.root, label });
  if (!current) return none;
  const curProfile = await profileOf(language, current.toString("utf8"), label);
  if (!curProfile) return none;
  const head = headBlob(repoRoot, repoRel);
  if (!head) {
    // A brand-new test file: its tests join the move pool, nothing gates.
    return { work: null, added: curProfile.tests.map((t) => ({ name: t.name, signature: testSignature(t) })) };
  }
  const headProfile = await profileOf(language, head.toString("utf8"), label);
  if (!headProfile || (headProfile.tests.length === 0 && curProfile.tests.length === 0)) return none;
  const comparison = compareTestProfiles(headProfile, curProfile);
  return {
    work: { file, label, drafts: comparison.drafts, candidates: comparison.deletedCandidates },
    added: comparison.addedTests,
  };
}

/** One deleted test file that still owes a finding, or null when it is clean or fully moved. */
async function deletedFileFinding(ctx: {
  result: AnalysisResult;
  repoRoot: string;
  config: CodeReadyConfig;
  repoRel: string;
  addedPool: PooledTest[];
}): Promise<{ label: string; finding: Finding } | null> {
  const { result, repoRoot, config, repoRel } = ctx;
  const label = path.relative(result.root, path.join(repoRoot, repoRel)).split(path.sep).join("/");
  if (label.startsWith("..") || !isTestFilePath(label)) return null;
  const language = languageForFile(label);
  if (!language) return null;
  const checks = checkOptionsFor(config, label);
  if (!checksAllow(checks)) return null;
  const head = headBlob(repoRoot, repoRel);
  if (!head) return null;
  const profile = await profileOf(language, head.toString("utf8"), label);
  if (!profile || profile.tests.length === 0) return null;
  const moved = profile.tests.every((t) =>
    ctx.addedPool.some((a) => a.fromLabel !== label && a.name === t.name && a.signature === testSignature(t))
  );
  if (moved) return null;
  const assertions = profile.tests.reduce((n, t) => n + t.assertions.length, 0);
  return {
    label,
    finding: toFinding({
      label,
      checks,
      draft: {
        line: 1,
        severity: "warning",
        message:
          `test file deleted: "${label}" held ${profile.tests.length} test(s) with ` +
          `${assertions} assertion(s) at HEAD, and the file is gone in this change`,
      },
    }),
  };
}

/** A minimal result for a file that no longer exists: it carries findings, not metrics. */
function syntheticResult(label: string, language: LanguageId, finding: Finding): FileResult {
  return {
    file: label,
    language,
    loc: 0,
    functions: [],
    classes: [],
    findings: [finding],
    readiness: 100,
    satdCount: 0,
    stubCount: 0,
  };
}

/** Findings for one file's drafts plus its deletion candidates that no other file absorbed as a move. */
function emitWork(ctx: { work: FileWork; addedPool: PooledTest[]; config: CodeReadyConfig }): number {
  const { work, addedPool, config } = ctx;
  const drafts: DraftLike[] = [...work.drafts];
  for (const candidate of work.candidates) {
    const moved = addedPool.some(
      (a) => a.fromLabel !== work.label && a.name === candidate.name && a.signature === candidate.signature
    );
    if (!moved) {
      drafts.push({
        testName: candidate.name,
        line: candidate.line,
        severity: "warning",
        message: deletedTestMessage(candidate),
      });
    }
  }
  if (drafts.length === 0) return 0;
  const checks = checkOptionsFor(config, work.label);
  work.file.findings.push(...drafts.map((d) => toFinding({ label: work.label, draft: d, checks })));
  sortFindings(work.file.findings);
  return drafts.length;
}

/**
 * Add test_weakening findings to a diff-scoped result. Deletions are
 * resolved against the whole change before they fire: a test that moved
 * to another changed file (same name, same assertions) is a move, not a
 * deletion. No-op for full-tree runs, outside git, and before the first
 * commit. A file whose two versions cannot be profiled is skipped —
 * this pass must never break the gate it serves.
 */
/** Compare every changed file, gathering per-file work and the change-wide pool of added tests. */
async function collectWorks(ctx: {
  result: AnalysisResult;
  repoRoot: string;
  config: CodeReadyConfig;
}): Promise<{ works: FileWork[]; addedPool: PooledTest[] }> {
  const works: FileWork[] = [];
  const addedPool: PooledTest[] = [];
  for (const file of ctx.result.files) {
    try {
      const { work, added } = await compareFile({ result: ctx.result, file, repoRoot: ctx.repoRoot, config: ctx.config });
      addedPool.push(...added.map((a) => ({ ...a, fromLabel: file.file })));
      if (work) works.push(work);
    } catch {
      // Profiling one file failed (grammar surprise, unreadable bytes): skip it.
    }
  }
  return { works, addedPool };
}

/** Findings for test files the change deleted outright; each becomes a synthetic result. */
async function emitDeletedFiles(ctx: {
  result: AnalysisResult;
  repoRoot: string;
  config: CodeReadyConfig;
  addedPool: PooledTest[];
}): Promise<number> {
  let added = 0;
  for (const repoRel of deletedPaths(ctx.repoRoot, ctx.result.scope!.mode)) {
    try {
      const hit = await deletedFileFinding({ ...ctx, repoRel });
      if (hit) {
        ctx.result.files.push(syntheticResult(hit.label, languageForFile(hit.label)!, hit.finding));
        added++;
      }
    } catch {
      // One undeletable file must not take the rest of the pass down with it.
    }
  }
  return added;
}

/**
 * Add test_weakening findings to a diff-scoped result. Deletions are
 * resolved against the whole change before they fire: a test that moved
 * to another changed file (same name, same assertions) is a move, not a
 * deletion. The caller has already established that the run is
 * diff-scoped inside a git tree. A file whose two versions cannot be
 * profiled is skipped — this pass must never break the gate it serves.
 */
export async function applyTestWeakening(
  result: AnalysisResult,
  config: CodeReadyConfig,
  repoRoot: string
): Promise<void> {
  const { works, addedPool } = await collectWorks({ result, repoRoot, config });
  let added = 0;
  for (const work of works) added += emitWork({ work, addedPool, config });
  added += await emitDeletedFiles({ result, repoRoot, config, addedPool });
  if (added > 0) {
    result.files.sort((a, b) => a.file.localeCompare(b.file));
    result.summary.findings[KIND] += added;
  }
}
