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

/** The first codeready.json found walking up: its parsed config, or why it cannot be used. */
interface ConfigFileScan {
  config?: CodeReadyConfig;
  error?: string;
}

/**
 * Walk up from `root` to the first codeready.json. A file that exists but
 * does not parse, or parses to a non-object, is a hard error, not an
 * absence: the run must fail naming it rather than silently gate on
 * defaults the user never chose. Only a genuinely missing file keeps the
 * walk going.
 */
function scanConfigFile(root: string): ConfigFileScan {
  const hit = findAncestor(root, (dir): ConfigFileScan | undefined => {
    for (const name of ["codeready.json", ".codeready.json"]) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (err) {
        return { error: `${file}: invalid JSON (${(err as Error).message})` };
      }
      if (!isObject(parsed)) return { error: `${file}: top level must be a JSON object` };
      return { config: parsed as CodeReadyConfig };
    }
    return undefined;
  });
  return hit ?? {};
}

function findConfigFile(root: string): CodeReadyConfig | undefined {
  return scanConfigFile(root).config;
}

/** Why the discovered codeready.json cannot be used, or undefined when it can (or none exists). */
export function configFileError(root: string): string | undefined {
  return scanConfigFile(root).error;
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

/** Caller-side opt-in check shared by the execution gates below: a flag threaded through, or the named env var. */
function callerOptIn(envName: string, options?: { optIn?: boolean }): boolean {
  return options?.optIn === true || process.env[envName] === "1";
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
  return callerOptIn("CODEREADY_ALLOW_LOCAL_TOOLS", options);
}

/**
 * Whether custom CLI tools declared in codeready.json may execute. The
 * rule mirrors localBinariesAllowed: the `--allow-custom-tools` flag or
 * CODEREADY_ALLOW_CUSTOM_TOOLS=1, both caller-side. The declaring tree
 * gets no say.
 */
export function customToolsAllowed(options?: { optIn?: boolean }): boolean {
  return callerOptIn("CODEREADY_ALLOW_CUSTOM_TOOLS", options);
}

/**
 * Whether project commands declared in codeready.json (`hooks.commands`)
 * may execute during a hook run. The rule mirrors customToolsAllowed: a
 * hook invocation takes no flags, so CODEREADY_ALLOW_HOOK_COMMANDS=1 is
 * the caller-side channel. The declaring tree gets no say — a checked-out
 * config must not be able to start running its own commands just because
 * a hook is installed.
 */
export function hookCommandsAllowed(): boolean {
  return callerOptIn("CODEREADY_ALLOW_HOOK_COMMANDS");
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

/** Every built-in external tool id, in detection order. */
export const EXTERNAL_TOOL_IDS: ExternalToolId[] = [
  "ruff", "eslint", "mypy", "tsc", "vulture", "phpstan", "phpcs",
];

/** Gate thresholds for raw function complexity (warn/fail per metric). */
export interface ComplexityThresholds {
  cyclomaticWarn: number;
  cyclomaticFail: number;
  cognitiveWarn: number;
  cognitiveFail: number;
}

function positiveOr(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Complexity thresholds from config, with the built-in defaults (warn 10/10, fail 15/15). */
export function complexityThresholds(config: CodeReadyConfig): ComplexityThresholds {
  const c = config.complexity ?? {};
  return {
    cyclomaticWarn: positiveOr(c.cyclomaticWarn, 10),
    cyclomaticFail: positiveOr(c.cyclomaticFail, 15),
    cognitiveWarn: positiveOr(c.cognitiveWarn, 10),
    cognitiveFail: positiveOr(c.cognitiveFail, 15),
  };
}

/** Readiness score below which a run warns (config `readiness.warnBelow`, default 90). */
export function readinessWarnBelow(config: CodeReadyConfig): number {
  const v = config.readiness?.warnBelow;
  return typeof v === "number" && v >= 0 && v <= 100 ? v : 90;
}

/** One glob step at position i: the regex fragment and the next position. */
function globStep(glob: string, i: number): { text: string; next: number } {
  const ch = glob[i];
  if (ch === "*" && glob[i + 1] === "*") {
    return glob[i + 2] === "/" ? { text: "(?:.*/)?", next: i + 3 } : { text: ".*", next: i + 2 };
  }
  if (ch === "*") return { text: "[^/]*", next: i + 1 };
  if (ch === "?") return { text: "[^/]", next: i + 1 };
  return { text: ch.replace(/[.+^${}()|[\]\\]/g, "\\$&"), next: i + 1 };
}

/** Convert a path glob (`**`, `*`, `?`) to an anchored RegExp over posix relative paths. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; ) {
    const step = globStep(glob, i);
    out += step.text;
    i = step.next;
  }
  return new RegExp(`^${out}$`);
}

/** True when a root-relative posix path matches a config glob. */
export function matchesGlob(rel: string, glob: string): boolean {
  try {
    return globToRegExp(glob).test(rel);
  } catch {
    return false;
  }
}

/** Per-file resolution of the `checks`, `satdAllow` and `exclude` config surface. */
export interface FileCheckOptions {
  satdAllow?: RegExp;
  /** Kinds turned off entirely: no findings, no readiness penalty. */
  off: ReadonlySet<string>;
  /** Kinds silenced for this file by `exclude` path globs. */
  excluded: ReadonlySet<string>;
  /** Severity overrides by kind. */
  severity: Partial<Record<string, "info" | "warning" | "fail">>;
}

/** The off-set and severity overrides from the `checks` section. */
function checkSettings(config: CodeReadyConfig): Pick<FileCheckOptions, "off" | "severity"> {
  const off = new Set<string>();
  const severity: FileCheckOptions["severity"] = {};
  for (const [kind, setting] of Object.entries(config.checks ?? {})) {
    if (setting === "off") off.add(kind);
    else if (setting === "info" || setting === "warning" || setting === "fail") severity[kind] = setting;
  }
  return { off, severity };
}

/** Kinds whose `exclude` globs match this file's path. */
function excludedKindsFor(config: CodeReadyConfig, rel: string): Set<string> {
  const excluded = new Set<string>();
  for (const [kind, globs] of Object.entries(config.exclude ?? {})) {
    if (Array.isArray(globs) && globs.some((g) => typeof g === "string" && matchesGlob(rel, g))) {
      excluded.add(kind);
    }
  }
  return excluded;
}

/** The compiled satdAllow pattern, or undefined when unset or invalid (validation reports invalid ones). */
function satdAllowRegex(config: CodeReadyConfig): RegExp | undefined {
  if (typeof config.satdAllow !== "string") return undefined;
  try {
    return new RegExp(config.satdAllow);
  } catch {
    return undefined;
  }
}

/** Resolve the per-file check options for one root-relative path. */
export function checkOptionsFor(config: CodeReadyConfig, rel: string): FileCheckOptions {
  const { off, severity } = checkSettings(config);
  return { satdAllow: satdAllowRegex(config), off, excluded: excludedKindsFor(config, rel), severity };
}

const CHECK_KINDS = [
  "stub", "satd", "empty_catch", "placeholder_return", "suppression", "skipped_test", "test_weakening",
];
const SEVERITIES = ["info", "warning", "fail"];
const MODES = ["required", "advisory", "off"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Entries of one config section, after the must-be-an-object guard has had its say. */
function sectionEntries(
  config: CodeReadyConfig,
  key: "checks" | "exclude" | "tools" | "tasks",
  errors: string[]
): [string, unknown][] {
  const section: unknown = config[key];
  if (section !== undefined && !isRecord(section)) errors.push(`"${key}" must be an object`);
  return Object.entries(isRecord(section) ? section : {});
}

function validateCheckEntry(kind: string, setting: unknown, errors: string[]): void {
  if (!CHECK_KINDS.includes(kind)) {
    errors.push(`checks.${kind}: unknown check kind (one of ${CHECK_KINDS.join(", ")})`);
  } else if (setting !== "off" && !SEVERITIES.includes(setting as string)) {
    errors.push(`checks.${kind}: must be "info", "warning", "fail" or "off"`);
  }
}

function validateChecks(config: CodeReadyConfig, errors: string[]): void {
  for (const [kind, setting] of sectionEntries(config, "checks", errors)) {
    validateCheckEntry(kind, setting, errors);
  }
}

function validateThresholdPair(c: NonNullable<CodeReadyConfig["complexity"]>, metric: string, errors: string[]): void {
  const warn = c[`${metric}Warn` as "cyclomaticWarn"];
  const fail = c[`${metric}Fail` as "cyclomaticFail"];
  if (typeof warn === "number" && typeof fail === "number" && warn >= fail) {
    errors.push(`complexity.${metric}Warn (${warn}) must be below complexity.${metric}Fail (${fail})`);
  }
}

function validateComplexity(config: CodeReadyConfig, errors: string[]): void {
  const c = config.complexity ?? {};
  for (const key of ["cyclomaticWarn", "cyclomaticFail", "cognitiveWarn", "cognitiveFail"] as const) {
    if (c[key] !== undefined && !(typeof c[key] === "number" && c[key] > 0)) {
      errors.push(`complexity.${key}: must be a positive number`);
    }
  }
  validateThresholdPair(c, "cyclomatic", errors);
  validateThresholdPair(c, "cognitive", errors);
}

function validateReadiness(config: CodeReadyConfig, errors: string[]): void {
  const wb = config.readiness?.warnBelow;
  if (wb !== undefined && !(typeof wb === "number" && wb >= 0 && wb <= 100)) {
    errors.push(`readiness.warnBelow: must be a number between 0 and 100`);
  }
  if (config.satdAllow === undefined) return;
  try {
    new RegExp(config.satdAllow);
  } catch (err) {
    errors.push(`satdAllow: not a valid regular expression (${(err as Error).message})`);
  }
}

function validateExclude(config: CodeReadyConfig, errors: string[]): void {
  for (const [kind, globs] of sectionEntries(config, "exclude", errors)) {
    if (!CHECK_KINDS.includes(kind)) {
      errors.push(`exclude.${kind}: unknown check kind (one of ${CHECK_KINDS.join(", ")})`);
    } else if (!Array.isArray(globs) || globs.some((g) => typeof g !== "string")) {
      errors.push(`exclude.${kind}: must be an array of glob strings`);
    }
  }
}

/** Flag every key of `obj` outside the fixed schema for its section: a misspelled key must fail, not be ignored. */
function unknownKeyErrors(
  ctx: { obj: Record<string, unknown>; allowed: readonly string[]; at: string },
  errors: string[]
): void {
  for (const key of Object.keys(ctx.obj)) {
    if (!ctx.allowed.includes(key)) errors.push(`${ctx.at}: unknown key "${key}"`);
  }
}

const TOP_LEVEL_KEYS = [
  "version", "ignore", "allowLocalBinaries", "tools", "tasks", "security", "coupling",
  "churn", "cloneIgnore", "checks", "complexity", "readiness", "satdAllow", "exclude",
  "customTools", "hooks",
];
const TOOL_CONFIG_KEYS = ["mode", "args", "timeoutMs"];
const TOOL_IDS = [...EXTERNAL_TOOL_IDS, "coverage"];

function validateToolEntry(id: string, entry: unknown, errors: string[]): void {
  if (!TOOL_IDS.includes(id)) errors.push(`tools.${id}: unknown tool (one of ${TOOL_IDS.join(", ")})`);
  else if (!isRecord(entry)) errors.push(`tools.${id}: must be an object`);
  else unknownKeyErrors({ obj: entry, allowed: TOOL_CONFIG_KEYS, at: `tools.${id}` }, errors);
}

function validateTools(config: CodeReadyConfig, errors: string[]): void {
  for (const [id, entry] of sectionEntries(config, "tools", errors)) validateToolEntry(id, entry, errors);
}

function validateOneTask(name: string, entry: unknown, errors: string[]): void {
  if (!isRecord(entry)) {
    errors.push(`tasks.${name}: must be an object`);
    return;
  }
  unknownKeyErrors({ obj: entry, allowed: ["tools", "security", "coupling"], at: `tasks.${name}` }, errors);
  if (!isRecord(entry.tools)) return;
  for (const id of Object.keys(entry.tools)) {
    if (!TOOL_IDS.includes(id)) errors.push(`tasks.${name}.tools.${id}: unknown tool`);
  }
}

function validateTasks(config: CodeReadyConfig, errors: string[]): void {
  for (const [name, entry] of sectionEntries(config, "tasks", errors)) validateOneTask(name, entry, errors);
}

function validateSections(config: CodeReadyConfig, errors: string[]): void {
  const sections: [string, Record<string, unknown> | undefined, readonly string[]][] = [
    ["security", config.security, ["mode"]],
    ["coupling", config.coupling, ["mode", "fanOutWarn", "fanOutFail"]],
    ["churn", config.churn, ["mode", "days"]],
    ["readiness", config.readiness, ["warnBelow"]],
    ["complexity", config.complexity, ["cyclomaticWarn", "cyclomaticFail", "cognitiveWarn", "cognitiveFail"]],
  ];
  for (const [name, section, keys] of sections) {
    if (section !== undefined && !isRecord(section)) errors.push(`"${name}" must be an object`);
    else if (section) unknownKeyErrors({ obj: section, allowed: keys, at: name }, errors);
  }
}

function validateCustomToolId(ctx: {
  tool: Record<string, unknown>;
  at: string;
  ids: Set<string>;
  errors: string[];
}): void {
  const { tool, at, ids, errors } = ctx;
  if (typeof tool.id !== "string" || !/^\S+$/.test(tool.id)) {
    errors.push(`${at}.id: a non-empty id without spaces is required`);
  } else if (ids.has(tool.id)) errors.push(`${at}.id: duplicate custom tool id "${tool.id}"`);
  else ids.add(tool.id);
}

function validateOneCustomTool(ctx: { tool: unknown; index: number; ids: Set<string>; errors: string[] }): void {
  const { tool, index: i, ids, errors } = ctx;
  const at = `customTools[${i}]`;
  if (!isRecord(tool)) {
    errors.push(`${at}: must be an object`);
    return;
  }
  validateCustomToolId({ tool, at, ids, errors });
  unknownKeyErrors(
    { obj: tool, allowed: ["id", "command", "args", "files", "format", "mode", "severity", "timeoutMs"], at },
    errors
  );
  if (typeof tool.command !== "string" || tool.command === "") errors.push(`${at}.command: a non-empty command is required`);
  if (tool.mode !== undefined && !MODES.includes(tool.mode as string)) errors.push(`${at}.mode: must be "required", "advisory" or "off"`);
  if (tool.severity !== undefined && !SEVERITIES.includes(tool.severity as string)) errors.push(`${at}.severity: must be "info", "warning" or "fail"`);
  validateCustomFormat(tool, at, errors);
}

function validateCustomTools(config: CodeReadyConfig, errors: string[]): void {
  if (config.customTools === undefined) return;
  if (!Array.isArray(config.customTools)) {
    errors.push(`"customTools" must be an array`);
    return;
  }
  const ids = new Set<string>();
  config.customTools.forEach((tool, i) => validateOneCustomTool({ tool, index: i, ids, errors }));
}

function validateRegexPattern(format: Record<string, unknown>, at: string, errors: string[]): void {
  if (typeof format.pattern !== "string") {
    errors.push(`${at}.format.pattern: a regex string is required`);
    return;
  }
  try {
    new RegExp(format.pattern);
  } catch (err) {
    errors.push(`${at}.format.pattern: not a valid regular expression (${(err as Error).message})`);
    return;
  }
  if (!format.pattern.includes("(?<file>") || !format.pattern.includes("(?<message>")) {
    errors.push(`${at}.format.pattern: must define named groups "file" and "message"`);
  }
}

function validateCustomFormat(tool: Record<string, unknown>, at: string, errors: string[]): void {
  const format = tool.format;
  if (!isRecord(format) || (format.type !== "json" && format.type !== "regex")) {
    errors.push(`${at}.format: must be {"type": "json"} or {"type": "regex", "pattern": "..."}`);
    return;
  }
  if (format.type === "regex") validateRegexPattern(format, at, errors);
}

function validateHookExternal(ext: unknown, errors: string[]): void {
  if (ext === undefined || ext === "fast" || ext === "all" || ext === "off") return;
  if (!isRecord(ext)) {
    errors.push(`hooks.external: must be "fast", "all", "off" or a per-tool object`);
    return;
  }
  for (const id of Object.keys(ext)) {
    if (!EXTERNAL_TOOL_IDS.includes(id as ExternalToolId)) errors.push(`hooks.external.${id}: unknown tool`);
  }
  if (Object.values(ext).some((v) => typeof v !== "boolean")) {
    errors.push(`hooks.external: per-tool values must be true or false`);
  }
}

function validateHookCommands(hooks: Record<string, unknown>, errors: string[]): void {
  if (hooks.commands !== undefined && !Array.isArray(hooks.commands)) errors.push(`hooks.commands: must be an array`);
  const commands = Array.isArray(hooks.commands) ? hooks.commands : [];
  commands.forEach((cmd, i) => {
    if (!isRecord(cmd) || typeof cmd.command !== "string" || cmd.command === "") {
      errors.push(`hooks.commands[${i}].command: a non-empty command is required`);
      return;
    }
    unknownKeyErrors({ obj: cmd, allowed: ["command", "args", "timeoutMs"], at: `hooks.commands[${i}]` }, errors);
    if (cmd.timeoutMs !== undefined && !(typeof cmd.timeoutMs === "number" && cmd.timeoutMs > 0)) {
      errors.push(`hooks.commands[${i}].timeoutMs: must be a positive number`);
    }
  });
}

function validateHooks(config: CodeReadyConfig, errors: string[]): void {
  const hooks = config.hooks;
  if (hooks === undefined) return;
  if (!isRecord(hooks)) {
    errors.push(`"hooks" must be an object`);
    return;
  }
  unknownKeyErrors({ obj: hooks, allowed: ["external", "commands"], at: "hooks" }, errors);
  validateHookExternal(hooks.external, errors);
  validateHookCommands(hooks, errors);
}

/**
 * Validate the user-facing config surface and return human-readable
 * problems (empty when the config is usable). loadConfig itself never
 * throws; this is the check the CLI and the hook run before trusting the
 * values, so a typo'd config fails with the reason instead of silently
 * changing what the gate enforces.
 */
export function validateConfig(config: CodeReadyConfig): string[] {
  const errors: string[] = [];
  for (const key of Object.keys(config)) {
    if (!TOP_LEVEL_KEYS.includes(key)) errors.push(`"${key}": unknown top-level key`);
  }
  validateTools(config, errors);
  validateTasks(config, errors);
  validateSections(config, errors);
  validateChecks(config, errors);
  validateComplexity(config, errors);
  validateReadiness(config, errors);
  validateExclude(config, errors);
  validateCustomTools(config, errors);
  validateHooks(config, errors);
  return errors;
}

/**
 * Every config problem for a tree: an unusable codeready.json (syntax
 * error, non-object) plus any schema problems in the parsed config. This
 * is the check every entry point runs before trusting config values.
 */
export function configProblems(root: string, config: CodeReadyConfig): string[] {
  const fileError = configFileError(root);
  return [...(fileError ? [fileError] : []), ...validateConfig(config)];
}

/** File-scoped tools that run in hooks by default: they judge individual files and answer in milliseconds. */
export const FAST_HOOK_TOOLS: ExternalToolId[] = ["ruff", "eslint"];

/**
 * Which built-in external tools a hook run executes, before language
 * matching: the fast file-scoped set by default, everything under
 * `hooks.external: "all"`, nothing under `"off"`, or the per-tool record.
 */
export function hookExternalTools(config: CodeReadyConfig): ExternalToolId[] {
  const h = config.hooks?.external;
  if (h === "off") return [];
  if (h === "all") return [...EXTERNAL_TOOL_IDS];
  if (h && typeof h === "object") return EXTERNAL_TOOL_IDS.filter((id) => h[id] === true);
  return [...FAST_HOOK_TOOLS];
}
