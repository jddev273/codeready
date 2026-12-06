// codeready.json loading and per-tool mode resolution. Defensive: never throws.
import * as fs from "fs";
import * as path from "path";
import {
  CodeReadyConfig,
  DEFAULT_TOOL_TIMEOUT_MS,
  ExternalToolId,
  ToolMode,
} from "../model";

/** Default gate mode for each native pass and external tool. */
export const DEFAULT_MODES: Record<string, ToolMode> = {
  ruff: "advisory",
  eslint: "advisory",
  mypy: "advisory",
  tsc: "advisory",
  vulture: "off",
  phpstan: "advisory",
  phpcs: "advisory",
  security: "advisory",
  coupling: "advisory",
  churn: "advisory",
};

/** Identifiers accepted by `resolveMode` and `--with`/`--without` CLI flags. */
export type ToolName =
  | ExternalToolId
  | "security"
  | "coupling"
  | "churn";

function readJsonFile(p: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Walk up from `root` until a directory matches `probe` and return its non-null value. */
export function findAncestor<T>(root: string, probe: (dir: string) => T | undefined): T | undefined {
  let dir = path.resolve(root);
  for (;;) {
    const hit = probe(dir);
    if (hit !== undefined) return hit;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function findConfigFile(root: string): CodeReadyConfig | undefined {
  return findAncestor(root, (dir) => {
    for (const name of ["codeready.json", ".codeready.json"]) {
      const parsed = readJsonFile(path.join(dir, name));
      if (isObject(parsed)) return parsed as CodeReadyConfig;
    }
    return undefined;
  });
}

function mergeConfig(base: CodeReadyConfig, over: CodeReadyConfig): CodeReadyConfig {
  const merged: CodeReadyConfig = { ...base, ...over };
  if (base.tools || over.tools) merged.tools = { ...base.tools, ...over.tools };
  if (base.tasks || over.tasks) merged.tasks = { ...base.tasks, ...over.tasks };
  return merged;
}

/**
 * Load the effective config for a repo root.
 * Precedence: walked-up codeready.json < `<root>/package.json` `"codeready"` key.
 */
export function loadConfig(root: string): CodeReadyConfig {
  try {
    let config: CodeReadyConfig = findConfigFile(root) ?? {};
    const pkg = readJsonFile(path.join(path.resolve(root), "package.json"));
    if (isObject(pkg) && isObject(pkg["codeready"])) {
      config = mergeConfig(config, pkg["codeready"] as CodeReadyConfig);
    }
    return config;
  } catch {
    return {};
  }
}

/** Resolve a tool or native module's mode with task -> config -> default precedence. */
export function resolveMode(
  name: ToolName,
  task: string | undefined,
  config: CodeReadyConfig
): ToolMode {
  const taskOver = task !== undefined ? config.tasks?.[task] : undefined;
  if (name === "security" || name === "coupling") {
    return taskOver?.[name] ?? config[name]?.mode ?? DEFAULT_MODES[name];
  }
  if (name === "churn") {
    return config.churn?.mode ?? DEFAULT_MODES.churn;
  }
  const id = name as ExternalToolId;
  return taskOver?.tools?.[id] ?? config.tools?.[id]?.mode ?? DEFAULT_MODES[name];
}

/**
 * Whether project-local tool binaries (.venv, node_modules/.bin, vendor/bin)
 * may be executed. Default false: PATH only — analyzing an unfamiliar tree
 * must not run that tree's code. Only caller-side opt-ins count: the
 * `--allow-local-tools` flag (threaded through as `options.optIn`) or the
 * CODEREADY_ALLOW_LOCAL_TOOLS=1 environment variable. The analyzed tree's
 * own codeready.json can request local binaries via "allowLocalBinaries",
 * but a tree cannot authorize execution of its own code, so that request
 * alone is never sufficient.
 */
export function localBinariesAllowed(options?: { optIn?: boolean }): boolean {
  return options?.optIn === true || process.env.CODEREADY_ALLOW_LOCAL_TOOLS === "1";
}

/** True when the analyzed tree's config requests project-local binaries (a request, never an authorization). */
export function repoRequestsLocalBinaries(config: CodeReadyConfig): boolean {
  return config.allowLocalBinaries === true;
}

/** Per-tool subprocess timeout; falls back to DEFAULT_TOOL_TIMEOUT_MS. */
export function toolTimeout(tool: ExternalToolId, config: CodeReadyConfig): number {
  const t = config.tools?.[tool]?.timeoutMs;
  return typeof t === "number" && t > 0 ? t : DEFAULT_TOOL_TIMEOUT_MS;
}

/** Extra CLI args for a tool; non-string entries are dropped. */
export function toolExtraArgs(tool: ExternalToolId, config: CodeReadyConfig): string[] {
  const a = config.tools?.[tool]?.args;
  return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
}
