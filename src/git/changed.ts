// Diff-scoped file selection: which supported files changed vs HEAD or are staged.
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { languageForFile } from "../parsers";

/** Diff scope requested on the CLI. */
export type DiffMode = "changed" | "staged";

/** Result of a diff-scoped file selection. */
export interface DiffSelection {
  mode: DiffMode;
  repoRoot: string;
  /** Absolute paths of existing, supported source files inside the target. */
  files: string[];
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** Repository top level for `root`, or null when it is not inside a git tree. */
export function gitTopLevel(root: string): string | null {
  try {
    return git(root, ["rev-parse", "--show-toplevel"]).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Parse `git status --porcelain=v1 -z` output into repo-relative paths that
 * exist in the working tree. Rename/copy entries carry the original path as
 * the following NUL field; the new path is the one to analyze.
 */
export function parsePorcelainZ(text: string): string[] {
  const fields = text.split("\0");
  const out: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    if (carriesOriginalPath(entry)) i++;
    const file = porcelainFile(entry);
    if (file) out.push(file);
  }
  return out;
}

/** Rename/copy entries are followed by the path the file came from. */
function carriesOriginalPath(entry: string): boolean {
  const status = entry.slice(0, 2);
  return status.includes("R") || status.includes("C");
}

function porcelainFile(entry: string): string | null {
  const status = entry.slice(0, 2);
  // Deleted in the working tree (or on both sides of a conflict) means
  // there is nothing left on disk to analyze.
  if (status === "DD" || status[1] === "D") return null;
  return entry.slice(3) || null;
}

/**
 * Parse `git diff --name-status -z -M` output. Rename/copy records are
 * `R100\0old\0new`; deletions are dropped.
 */
export function parseNameStatusZ(text: string): string[] {
  const fields = text.split("\0").filter((f) => f.length > 0);
  const out: string[] = [];
  for (let i = 0; i < fields.length; ) {
    const record = nameStatusRecord(fields, i);
    if (record.file) out.push(record.file);
    i += record.fields;
  }
  return out;
}

/** One record at `i`: the path worth analyzing, and how many fields it spans. */
function nameStatusRecord(fields: string[], i: number): { file: string | null; fields: number } {
  const status = fields[i];
  if (status.startsWith("R") || status.startsWith("C")) {
    return { file: fields[i + 2] ?? null, fields: 3 };
  }
  const file = fields[i + 1];
  return { file: file && !status.startsWith("D") ? file : null, fields: 2 };
}

/**
 * How each scope asks git for its paths. Changed goes through porcelain
 * status because that covers staged, unstaged and untracked in one pass,
 * and it also works before the first commit, when there is no HEAD to diff.
 */
const DIFF_SOURCES: Record<DiffMode, { args: string[]; parse: (text: string) => string[] }> = {
  changed: {
    args: ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--renames"],
    parse: parsePorcelainZ,
  },
  staged: { args: ["diff", "--cached", "--name-status", "-z", "-M"], parse: parseNameStatusZ },
};

function diffPaths(repoRoot: string, mode: DiffMode): string[] {
  const source = DIFF_SOURCES[mode];
  return source.parse(git(repoRoot, source.args));
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isVendor(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return base.endsWith(".min.js") || base.endsWith(".bundle.js") || base.endsWith(".min.css");
}

/**
 * Select existing supported source files for a diff scope.
 * Throws a plain-language error when the target is not in a git repository.
 */
export function selectDiffFiles(root: string, mode: DiffMode): DiffSelection {
  const absRoot = path.resolve(root);
  const repoRoot = gitTopLevel(absRoot);
  if (!repoRoot) {
    throw new Error(
      `--${mode} needs a git repository: ${absRoot} is not inside one. ` +
        `Run without --${mode} for a full-tree check.`
    );
  }
  const rels = diffPaths(repoRoot, mode);
  const files = [...new Set(rels)]
    .map((rel) => path.join(repoRoot, rel))
    .filter((abs) => isInside(absRoot, abs))
    .filter((abs) => fs.existsSync(abs) && fs.statSync(abs).isFile())
    .filter((abs) => languageForFile(abs) && !isVendor(abs))
    .sort();
  return { mode, repoRoot, files };
}
