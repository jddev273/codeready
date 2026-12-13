// The diff-scoped post-passes, run as one step by every diff-scoped
// entry point (analyze/audit --changed/--staged, the baseline recorder,
// the hooks): inherited bypass findings are marked pre-existing, then
// test weakening is computed against HEAD. Order matters — the baseline
// ratchet runs after both, so accepted findings of either family are
// filtered by the same identity rules.
import { AnalysisResult, CodeReadyConfig } from "../model";
import { diffRepoRoot } from "./changed";
import { markPreExistingBypass } from "./headBypass";
import { applyTestWeakening } from "./testWeakening";

/** Run both diff-scoped passes over a finished analysis result, in place. */
export async function applyDiffPasses(result: AnalysisResult, config: CodeReadyConfig): Promise<void> {
  const repoRoot = diffRepoRoot(result);
  if (!repoRoot) return;
  await markPreExistingBypass(result, config, repoRoot);
  await applyTestWeakening(result, config, repoRoot);
}
