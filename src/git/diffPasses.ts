// The diff-scoped post-passes, run as one step by every diff-scoped
// entry point (analyze/audit --changed/--staged, the baseline recorder,
// the hooks): inherited findings are marked pre-existing and HEAD
// complexity is recorded, then test weakening is computed against HEAD.
// Order matters — the baseline ratchet runs after both, so accepted
// findings of either family are filtered by the same identity rules.
import { AnalysisResult, CodeReadyConfig } from "../model";
import { diffRepoRoot } from "./changed";
import { markPreExistingFindings } from "./headFindings";
import { applyTestWeakening } from "./testWeakening";

/** Run both diff-scoped passes over a finished analysis result, in place. */
export async function applyDiffPasses(result: AnalysisResult, config: CodeReadyConfig): Promise<void> {
  const repoRoot = diffRepoRoot(result);
  if (!repoRoot) return;
  await markPreExistingFindings(result, config, repoRoot);
  await applyTestWeakening(result, config, repoRoot);
}
