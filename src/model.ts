// Shared data model for CodeReady analysis results.
// Everything here is JSON-serializable and deterministically ordered.

/** Supported tree-sitter language identifiers. */
export type LanguageId =
  | "python"
  | "typescript"
  | "javascript"
  | "go"
  | "rust"
  | "java"
  | "php"
  | "csharp";

/** Source location (1-based line, 0-based column). */
export interface Position {
  line: number;
  column: number;
}

/** Per-function complexity, size, and optional coverage/churn metrics. */
export interface FunctionMetrics {
  id: string;
  file: string;
  name: string;
  kind: "function" | "method" | "arrow" | "lambda";
  line: number;
  endLine: number;
  loc: number;
  params: number;
  returns: number;
  cyclomatic: number;
  cognitive: number;
  nestingDepth: number;
  coverage?: number;
  churn?: number;
  className?: string;
}

/** CK class/struct metrics (WMC, DIT, NOC, Henderson-Sellers LCOM). */
export interface ClassMetrics {
  id: string;
  file: string;
  name: string;
  kind: "class" | "struct" | "interface" | "trait";
  line: number;
  endLine: number;
  methodCount: number;
  wmc: number;
  dit: number;
  noc: number;
  lcom: number;
}

/** All finding rule identifiers across native passes and external linters. */
export type FindingKind =
  | "satd"
  | "stub"
  | "empty_catch"
  | "placeholder_return"
  | "long_method"
  | "magic_number"
  | "unreachable_code"
  | "unused_function"
  | "duplication"
  | "external"
  | "missing_required_tool"
  | "parse_error"
  | "no_analyzable_files"
  | "hardcoded_secret"
  | "dangerous_call"
  | "sql_injection"
  | "bare_except"
  | "high_coupling"
  | "uncovered_complex"
  | "missing_docstring"
  | "dead_code"
  | "god_class"
  | "deep_hierarchy"
  | "long_function"
  | "many_params"
  | "flag_argument"
  | "commented_out_code"
  | "redundant_comment"
  | "poor_name"
  | "missing_doc_comment"
  | "unexplained_complexity"
  | "complexity_regression"
  | "suppression"
  | "skipped_test"
  | "test_weakening";

/** Finding severity level. */
export type Severity = "info" | "warning" | "fail";

/** Empirical backing tier attached to every finding. */
export type EvidenceTier =
  | "strong"
  | "moderate"
  | "vendor"
  | "lore"
  | "codeready"
  | "external";

/** Built-in tool or subsystem that emits findings (custom tools use their own id as the source). */
export type FindingSource =
  | "codeready"
  | "ruff"
  | "eslint"
  | "mypy"
  | "tsc"
  | "vulture"
  | "coverage"
  | "phpstan"
  | "phpcs";

/** Single diagnostic emitted by CodeReady or an orchestrated external tool. */
export interface Finding {
  kind: FindingKind;
  file: string;
  line: number;
  column: number;
  message: string;
  functionId?: string;
  severity: Severity;
  evidence: EvidenceTier;
  /** A built-in FindingSource, or a custom tool's configured id. */
  source?: string;
  ruleId?: string;
  /**
   * Diff-scoped runs only: this finding already exists at HEAD, so it is
   * reported but never gates — the gate judges what a change adds.
   */
  preExisting?: boolean;
}

/**
 * Cross-version identity of a function for complexity comparison: file,
 * name, and ordinal among the same-named functions in that file, in
 * discovery order. Deliberately no line number and no global index, so
 * inserting an unrelated function above does not rename every function
 * below it. A renamed function is a new function under this identity.
 */
export function functionComplexityKey(file: string, siblings: FunctionMetrics[], fn: FunctionMetrics): string {
  let ordinal = 0;
  for (const s of siblings) {
    if (s === fn) break;
    if (s.name === fn.name) ordinal++;
  }
  return `${file}::${fn.name}#${ordinal}`;
}

/** Per-file metrics, class records, and sorted findings. */
export interface FileResult {
  file: string;
  language: LanguageId;
  loc: number;
  functions: FunctionMetrics[];
  classes: ClassMetrics[];
  findings: Finding[];
  readiness: number;
  satdCount: number;
  stubCount: number;
  fanOut?: number;
  fanIn?: number;
  churn?: number;
  coverage?: number;
}

/** Aggregated repository-wide metrics and finding counts. */
export interface RepoSummary {
  files: number;
  loc: number;
  functions: number;
  avgCyclomatic: number;
  maxCyclomatic: number;
  avgCognitive: number;
  maxCognitive: number;
  readiness: number;
  /** Lowest per-file readiness and the file it belongs to: the floor the size-weighted headline average can hide. */
  minReadiness: number;
  minReadinessFile: string;
  duplicationRate: number;
  cloneClasses: number;
  findings: Record<FindingKind, number>;
}

/** Group of 2+ matching code blocks across analyzed files. */
export interface CloneClass {
  id: string;
  tokens: number;
  lines: number;
  occurrences: number;
  locations: { file: string; line: number; endLine: number }[];
}

/** Complete output payload returned by `analyzeRoot`. */
export interface AnalysisResult {
  tool: "codeready";
  version: string;
  inputHash: string;
  root: string;
  files: FileResult[];
  clones: CloneClass[];
  summary: RepoSummary;
  externalTools?: ExternalToolRun[];
  /** Diff scope when the run was limited to changed or staged files. */
  scope?: { mode: "changed" | "staged" | "full"; files: number };
  /**
   * Diff-scoped runs only: complexity of each changed file's functions at
   * HEAD, keyed by functionComplexityKey. The gate compares against this
   * so inherited complexity is reported but does not gate; a function
   * with no entry is new. Absent when no changed file exists at HEAD.
   */
  headComplexity?: Record<string, { cyclomatic: number; cognitive: number }>;
  /** Baseline file applied to this run, when the ratchet was used. */
  baseline?: string;
}

/** Three-state gate outcome mapped to CLI exit codes 0/1/2. */
export type GateVerdict = "pass" | "warning" | "fail";

/** Gate decision and human-readable explanation lines. */
export interface GateResult {
  verdict: GateVerdict;
  reasons: string[];
}

/** Supported external linter and type-checker identifiers. */
export type ExternalToolId = "ruff" | "eslint" | "mypy" | "tsc" | "vulture" | "phpstan" | "phpcs";

/** Enforcement policy for a tool or native check. */
export type ToolMode = "required" | "advisory" | "off";

/** Per-tool settings inside `codeready.json`. */
export interface ToolConfig {
  mode?: ToolMode;
  args?: string[];
  timeoutMs?: number;
}

/** Task-specific enforcement overrides inside `codeready.json`. */
export interface TaskToolOverrides {
  tools?: Partial<Record<ExternalToolId, ToolMode>>;
  security?: ToolMode;
  coupling?: ToolMode;
}

/** Finding kinds whose severity (or existence) a project can tune under `checks`. */
export type CheckKind =
  | "stub"
  | "satd"
  | "empty_catch"
  | "placeholder_return"
  | "suppression"
  | "skipped_test"
  | "test_weakening";

/** A per-kind check setting: a severity to report at, or "off" to silence the kind. */
export type CheckSetting = Severity | "off";

/** Declarative custom CLI tool declared under `customTools`. */
export interface CustomToolConfig {
  id: string;
  command: string;
  args?: string[];
  /** Files appended to the command: the run's scope ("changed" in diff runs), or none. */
  files?: "changed" | "none";
  format: { type: "json" } | { type: "regex"; pattern: string };
  /** Gate treatment, like a built-in tool's mode. Default "advisory". */
  mode?: ToolMode;
  /** Severity for parsed findings that carry none of their own. Default "warning". */
  severity?: Severity;
  timeoutMs?: number;
}

/** Extra command run as part of a hook execution under `hooks.commands`. */
export interface HookCommandConfig {
  command: string;
  args?: string[];
  timeoutMs?: number;
}

/** `codeready.json` configuration schema discovered by walking up from target root. */
export interface CodeReadyConfig {
  version?: number;
  ignore?: string[];
  allowLocalBinaries?: boolean;
  tools?: Partial<Record<ExternalToolId | "coverage", ToolConfig>>;
  tasks?: Record<string, TaskToolOverrides>;
  security?: { mode?: ToolMode };
  coupling?: { mode?: ToolMode; fanOutWarn?: number; fanOutFail?: number };
  churn?: { mode?: ToolMode; days?: number };
  cloneIgnore?: string[];
  /** Per-kind severity overrides (or "off") for the completeness-layer kinds. */
  checks?: Partial<Record<CheckKind, CheckSetting>>;
  /** Gate thresholds for raw function complexity. Defaults: warn 10/10, fail 15/15. */
  complexity?: {
    cyclomaticWarn?: number;
    cyclomaticFail?: number;
    cognitiveWarn?: number;
    cognitiveFail?: number;
  };
  /** Readiness score policy: runs warn below `warnBelow` (default 90). */
  readiness?: { warnBelow?: number };
  /** Regex for SATD markers that never fire, e.g. a ticket-keyed marker pattern (docs show the literal form). */
  satdAllow?: string;
  /** Per-kind path globs: findings of a kind under a matching path are silenced. */
  exclude?: Partial<Record<string, string[]>>;
  /** Custom CLI tools; executed only under the caller's explicit opt-in. */
  customTools?: CustomToolConfig[];
  /** Hook-execution profile: which external tools run in hooks, plus extra commands. */
  hooks?: {
    external?: "fast" | "all" | "off" | Partial<Record<ExternalToolId, boolean>>;
    commands?: HookCommandConfig[];
  };
}

/** Execution summary for one orchestrated external tool (built-in id or custom tool id). */
export interface ExternalToolRun {
  tool: string;
  version: string;
  findings: number;
  durationMs: number;
  mode: ToolMode;
  error?: string;
  note?: string;
}

/** Default per-tool subprocess timeout in milliseconds (120s). */
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

/** Complexity × git churn hotspot entry. */
export interface RiskHotspot {
  file: string;
  functionId?: string;
  name: string;
  line: number;
  cyclomatic: number;
  cognitive: number;
  churn: number;
  risk: number;
}

/** Single snapshot entry persisted in `.codeready/trend.jsonl`. */
export interface TrendPoint {
  commit: string;
  date: string;
  files: number;
  readiness: number;
  avgCognitive: number;
  maxCognitive: number;
  duplicationRate: number;
  findings: number;
  externalFindings: number;
}
