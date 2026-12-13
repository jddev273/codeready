// Shared HEAD access for the diff-scoped passes (headFindings,
// testWeakening): the exact bytes a path had at HEAD.
import { readGitBlob } from "./changed";

/** Exact bytes of `rel` (repo-relative, posix) at HEAD, or null when HEAD has no such file. */
export function headBlob(repoRoot: string, rel: string): Buffer | null {
  return readGitBlob(repoRoot, `HEAD:${rel}`);
}
