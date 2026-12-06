// External tool detection: installed linters/type-checkers and config files.
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { ExternalToolId } from "../model";
import { findAncestor } from "./config";

/** Detected external tool binary, version, and configuration status. */
export interface DetectedTool {
  tool: ExternalToolId;
  binary: string;
  version: string;
  configPresent: boolean;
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

function which(bin: string): string | undefined {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of dirs) {
    const hit = exts.map((ext) => path.join(dir, bin + ext)).find(executable);
    if (hit) return hit;
  }
  return undefined;
}

function localCandidatesForDir(dir: string, binDir: string, bin: string): string[] {
  return [
    path.join(dir, ".venv", binDir, bin),
    path.join(dir, "venv", binDir, bin),
    path.join(dir, "node_modules", ".bin", bin),
    path.join(dir, "vendor", "bin", bin),
  ];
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

/** Detect installed external tools for a repo root in deterministic order. */
export function detectTools(root: string): DetectedTool[] {
  const out: DetectedTool[] = [];
  const ids: ExternalToolId[] = ["ruff", "eslint", "mypy", "tsc", "vulture", "phpstan", "phpcs"];
  for (const tool of ids) {
    const bin = BINS[tool];
    const binary = findLocalBinary(bin, root) ?? which(bin);
    if (!binary) continue;
    out.push({ tool, binary, version: toolVersion(binary), configPresent: configPresentFor(tool, root) });
  }
  return out;
}
