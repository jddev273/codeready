// Git churn: change-history data for risk fusion (complexity x churn).
// All git interaction is best-effort — never throws, never rejects.
import { execFile, execFileSync } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const DEFAULT_DAYS = 90;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** True if root is inside a git working tree. Never throws. */
export function isGitRepo(root: string): boolean {
  try {
    execFileSync("git", ["-C", root, "rev-parse", "--git-dir"], {
      stdio: "ignore",
      timeout: GIT_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

async function gitPrefix(root: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", root, "rev-parse", "--show-prefix"],
      { timeout: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024 }
    );
    return stdout.trim();
  } catch {
    return "";
  }
}

function unquoteGitPath(line: string): string {
  return line.length >= 2 && line.startsWith('"') && line.endsWith('"')
    ? line.slice(1, -1)
    : line;
}

function flushCommitPaths(
  current: Set<string> | null,
  counts: Map<string, number>
): void {
  if (!current) return;
  for (const p of current) counts.set(p, (counts.get(p) ?? 0) + 1);
}

/**
 * Parse `git log --pretty=format:COMMIT:%H --name-only` output into a
 * path -> commit-count map. Each path counts once per commit.
 */
export function parseNameOnlyLog(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  let current: Set<string> | null = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trimEnd();
    if (line.startsWith("COMMIT:")) {
      flushCommitPaths(current, counts);
      current = new Set();
    } else if (line !== "" && current !== null) {
      current.add(unquoteGitPath(line));
    }
  }
  flushCommitPaths(current, counts);
  return counts;
}

async function runChurnLog(root: string, days: number): Promise<string | null> {
  try {
    const out = await execFileAsync(
      "git",
      ["-C", root, "log", "--pretty=format:COMMIT:%H", "--name-only", "--since", `${days} days ago`],
      { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER }
    );
    return out.stdout;
  } catch {
    return null;
  }
}

/**
 * Commits touching each requested file in the last `days` days (default 90).
 * Maps repo-root paths cleanly even when `root` is a subdirectory.
 */
export async function getFileChurn(
  root: string,
  files: string[],
  days: number = DEFAULT_DAYS
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  for (const f of files) result.set(f, 0);
  if (files.length === 0) return result;

  const [prefix, stdout] = await Promise.all([gitPrefix(root), runChurnLog(root, days)]);
  if (stdout === null) return result;

  const wanted = new Set(files);
  for (const [repoPath, n] of parseNameOnlyLog(stdout)) {
    const rel = prefix && repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : repoPath;
    if (wanted.has(rel)) result.set(rel, n);
  }
  return result;
}

/** HEAD commit hash + committer date (ISO). Null when unavailable. */
export async function getHeadCommit(
  root: string
): Promise<{ hash: string; date: string } | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", root, "log", "-1", "--pretty=format:%H|%cI"],
      { timeout: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024 }
    );
    const sep = stdout.indexOf("|");
    if (sep < 0) return null;
    const hash = stdout.slice(0, sep).trim();
    const date = stdout.slice(sep + 1).trim();
    return /^[0-9a-f]{40}$/.test(hash) && date ? { hash, date } : null;
  } catch {
    return null;
  }
}
