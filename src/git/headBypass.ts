// Diff-scoped runs judge what a change adds, not what it inherits: a
// suppression or skipped test that already exists at HEAD is reported
// like any other finding, but it must not gate a change that never
// touched it. This pass recomputes the bypass findings for the HEAD
// version of each changed file and marks the current findings whose
// identity (the baseline findingKey) already exists there as
// preExisting; the gates skip marked findings.
import { findingKey } from "../baseline";
import { analyzeBypass } from "../bypass";
import { checkOptionsFor } from "../external/config";
import { ADAPTERS } from "../languages/registry";
import { AnalysisResult, CodeReadyConfig, Finding } from "../model";
import { languageForFile, parseSource } from "../parsers";
import { readGitBlob, repoRelativePath } from "./changed";

const BYPASS_KINDS: ReadonlySet<string> = new Set(["suppression", "skipped_test"]);

/** Exact bytes of `rel` (repo-relative, posix) at HEAD, or null when HEAD has no such file. */
export function headBlob(repoRoot: string, rel: string): Buffer | null {
  return readGitBlob(repoRoot, `HEAD:${rel}`);
}

/** Multiset of bypass finding identities in one file's HEAD version, or null when it has none at HEAD. */
async function headBypassKeys(ctx: {
  repoRoot: string;
  repoRel: string;
  label: string;
  config: CodeReadyConfig;
}): Promise<Map<string, number> | null> {
  const bytes = headBlob(ctx.repoRoot, ctx.repoRel);
  const language = languageForFile(ctx.repoRel);
  if (!bytes || !language) return null;
  const variant = ctx.repoRel.toLowerCase().endsWith(".tsx") ? "tsx" : undefined;
  const tree = await parseSource(language, bytes.toString("utf8"), variant);
  const checks = checkOptionsFor(ctx.config, ctx.label);
  const findings = analyzeBypass({ adapter: ADAPTERS[language], tree, file: ctx.label, checks });
  const keys = new Map<string, number>();
  for (const f of findings) keys.set(findingKey(f), (keys.get(findingKey(f)) ?? 0) + 1);
  return keys;
}

function isBypass(f: Finding): boolean {
  return BYPASS_KINDS.has(f.kind);
}

/** Consume HEAD identities against one file's current bypass findings, marking the inherited ones. */
function markFile(
  findings: Finding[],
  headKeys: Map<string, number>
): void {
  for (const f of findings) {
    if (!isBypass(f)) continue;
    const key = findingKey(f);
    const left = headKeys.get(key) ?? 0;
    if (left > 0) {
      headKeys.set(key, left - 1);
      f.preExisting = true;
    }
  }
}

/**
 * Mark diff-scoped bypass findings that already exist at HEAD. The
 * caller (applyDiffPasses) has already established that the run is
 * diff-scoped inside a git tree; before the first commit there is no
 * HEAD, so every finding counts as new by definition.
 */
export async function markPreExistingBypass(
  result: AnalysisResult,
  config: CodeReadyConfig,
  repoRoot: string
): Promise<void> {
  for (const file of result.files) {
    if (!file.findings.some(isBypass)) continue;
    const repoRel = repoRelativePath(repoRoot, result.root, file.file);
    const headKeys = await headBypassKeys({ repoRoot, repoRel, label: file.file, config });
    if (headKeys) markFile(file.findings, headKeys);
  }
}
