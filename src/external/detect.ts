// External tool detection: installed linters/type-checkers and config files.
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { ExternalToolId } from "../model";
import { EXTERNAL_TOOL_IDS, findAncestor } from "./config";

/** Detected external tool binary, version, and configuration status. */
export interface DetectedTool {
  tool: ExternalToolId;
  binary: string;
  version: string;
  configPresent: boolean;
  /** Project-local binary that exists but was not executed (local binaries off). */
  localSkipped?: string;
}

/** A project-local binary that exists but policy did not execute (no PATH fallback found). */
export interface SkippedLocalBinary {
  tool: ExternalToolId;
  binary: string;
}

/** Detection outcome: runnable tools plus any policy-skipped local binaries. */
export interface DetectionResult {
  tools: DetectedTool[];
  skippedLocal: SkippedLocalBinary[];
}

const BINS: Record<ExternalToolId, string> = {
  ruff: "ruff",
  eslint: "eslint",
  mypy: "mypy",
  tsc: "tsc",
  vulture: "vulture",
  phpstan: "phpstan",
  phpcs: "phpcs",
};

const CONFIG_FILES: Record<ExternalToolId, string[]> = {
  ruff: ["ruff.toml", ".ruff.toml"],
  eslint: [
    "eslint.config.js", "eslint.config.mjs", "eslint.config.cjs",
    ".eslintrc", ".eslintrc.js", ".eslintrc.cjs",
    ".eslintrc.json", ".eslintrc.yaml", ".eslintrc.yml",
  ],
  mypy: ["mypy.ini", ".mypy.ini", "setup.cfg"],
  tsc: ["tsconfig.json"],
  vulture: [],
  phpstan: ["phpstan.neon", "phpstan.neon.dist", "phpstan.dist.neon"],
  phpcs: ["phpcs.xml", ".phpcs.xml", "phpcs.xml.dist", ".phpcs.xml.dist"],
};

const PYPROJECT_SECTION: Partial<Record<ExternalToolId, string>> = {
  ruff: "[tool.ruff]",
  mypy: "[tool.mypy]",
};

function executable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Executable extensions probed on Windows; elsewhere the bare name only. */
const WIN_EXTS = ["", ".exe", ".cmd", ".bat"];

/** Resolve a binary name on PATH (used for built-in tools and custom tools alike). */
export function which(bin: string): string | undefined {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? WIN_EXTS : [""];
  for (const dir of dirs) {
    const hit = exts.map((ext) => path.join(dir, bin + ext)).find(executable);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Candidate paths for a project-local binary under one directory. Windows
 * binaries carry an executable extension (.venv/Scripts/ruff.exe,
 * node_modules/.bin/tsc.cmd), so the same extensions `which` probes are
 * tried there too; other platforms probe the bare name only.
 */
export function localCandidatePaths(opts: {
  dir: string;
  binDir: string;
  bin: string;
  platform: NodeJS.Platform;
}): string[] {
  const bases = [
    path.join(opts.dir, ".venv", opts.binDir, opts.bin),
    path.join(opts.dir, "venv", opts.binDir, opts.bin),
    path.join(opts.dir, "node_modules", ".bin", opts.bin),
    path.join(opts.dir, "vendor", "bin", opts.bin),
  ];
  const exts = opts.platform === "win32" ? WIN_EXTS : [""];
  return bases.flatMap((base) => exts.map((ext) => base + ext));
}

function localCandidatesForDir(dir: string, binDir: string, bin: string): string[] {
  return localCandidatePaths({ dir, binDir, bin, platform: process.platform });
}

function findLocalBinary(bin: string, root: string): string | undefined {
  const binDir = process.platform === "win32" ? "Scripts" : "bin";
  return findAncestor(root, (dir) => localCandidatesForDir(dir, binDir, bin).find(executable));
}

function toolVersion(binary: string): string {
  try {
    const out = execFileSync(binary, ["--version"], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\n")[0].trim() || "unknown";
  } catch {
    return "unknown";
  }
}

function exists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function fileContains(file: string, needle: string): boolean {
  try {
    return fs.readFileSync(file, "utf8").includes(needle);
  } catch {
    return false;
  }
}

function configPresentFor(tool: ExternalToolId, root: string): boolean {
  if (tool === "tsc") {
    return findAncestor(root, (d) => (exists(path.join(d, "tsconfig.json")) ? true : undefined)) === true;
  }
  if (CONFIG_FILES[tool].some((f) => exists(path.join(root, f)))) return true;
  const section = PYPROJECT_SECTION[tool];
  return section ? fileContains(path.join(root, "pyproject.toml"), section) : false;
}

interface DetectContext {
  tool: ExternalToolId;
  root: string;
  allowLocalBinaries: boolean;
  skippedLocal: SkippedLocalBinary[];
}

function detectedEntry(tool: ExternalToolId, binary: string, root: string): DetectedTool {
  return { tool, binary, version: toolVersion(binary), configPresent: configPresentFor(tool, root) };
}

function detectOneTool(ctx: DetectContext): DetectedTool | undefined {
  const local = findLocalBinary(BINS[ctx.tool], ctx.root);
  if (ctx.allowLocalBinaries) {
    const binary = local ?? which(BINS[ctx.tool]);
    return binary ? detectedEntry(ctx.tool, binary, ctx.root) : undefined;
  }
  const pathBinary = which(BINS[ctx.tool]);
  if (!pathBinary) {
    if (local) ctx.skippedLocal.push({ tool: ctx.tool, binary: local });
    return undefined;
  }
  const entry = detectedEntry(ctx.tool, pathBinary, ctx.root);
  if (local && local !== pathBinary) entry.localSkipped = local;
  return entry;
}

/**
 * Detect installed external tools for a repo root in deterministic order.
 * Resolution is PATH-only unless `allowLocalBinaries` is set: project-local
 * binaries are never executed by default, only reported as skipped.
 */
export function detectTools(root: string, opts?: { allowLocalBinaries?: boolean; onlyTools?: ExternalToolId[] }): DetectionResult {
  const tools: DetectedTool[] = [];
  const skippedLocal: SkippedLocalBinary[] = [];
  for (const tool of EXTERNAL_TOOL_IDS) {
    if (opts?.onlyTools && !opts.onlyTools.includes(tool)) continue;
    const ctx = { tool, root, allowLocalBinaries: opts?.allowLocalBinaries ?? false, skippedLocal };
    const detected = detectOneTool(ctx);
    if (detected) tools.push(detected);
  }
  return { tools, skippedLocal };
}
