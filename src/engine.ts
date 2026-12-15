// Engine: file discovery + analysis pipeline orchestration.
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import {
  AnalysisResult,
  FileResult,
  Finding,
  LanguageId,
  CodeReadyConfig,
  ExternalToolId,
  ExternalToolRun,
  ToolMode,
} from "./model";
import { parseSource, languageForFile } from "./parsers";
import { isFrameworkBoilerplate } from "./frameworks";
import { checkOptionsFor, hookExternalTools, loadConfig, matchesGlob, resolveMode } from "./external/config";
import { analyzeFileTree, toPosixRel } from "./filePass";
import { analyzeBypass } from "./bypass";
import {
  applyChurnPass,
  applyClassPass,
  applyCouplingPass,
  applyCoveragePass,
  applyDuplicationPass,
  applyExternalPass,
  sortFindings,
  summarizeRepo,
  tokensForTree,
} from "./postPasses";
import { Token } from "./metrics/duplication";
import { LangAdapter, SyntaxNode, SyntaxTree } from "./languages/adapter";

export const VERSION = "0.5.0";

/** Per-tool timeout ceiling for hook runs: a turn must never wait on a linter. */
export const HOOK_TOOL_TIMEOUT_MS = 30_000;

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "dist-tests", "build",
  "__pycache__", ".venv", "venv", "coverage", ".next",
  "target", "bin", "obj",
]);

function isVendorFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return base.endsWith(".min.js") || base.endsWith(".bundle.js") || base.endsWith(".min.css");
}

function considerEntry(entry: fs.Dirent, full: string, out: string[]): void {
  if (entry.isDirectory()) {
    if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) walkDir(full, out);
  } else if (entry.isFile() && languageForFile(full) && !isVendorFile(full)) {
    out.push(full);
  }
}

function walkDir(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) considerEntry(e, path.join(dir, e.name), out);
}

/** Discover all supported, non-vendor source files under `root` in sorted order. */
export function discoverFiles(root: string): string[] {
  const out: string[] = [];
  const stat = fs.statSync(root);
  if (stat.isFile()) {
    if (languageForFile(root) && !isVendorFile(root)) out.push(root);
  } else {
    walkDir(root, out);
  }
  return out;
}

/** Options controlling which analysis passes and task overrides run. */
export interface AnalyzeOptions {
  task?: string;
  withTools?: string[];
  withoutTools?: string[];
  allowLocalTools?: boolean;
  /** Caller-side opt-in that lets codeready.json custom tools execute (never set by the tree itself). */
  allowCustomTools?: boolean;
  /**
   * Hook profile: external tools are restricted to the config's hook set
   * (fast file-scoped tools by default) under a per-tool timeout cap.
   */
  hookProfile?: boolean;
  skipExternal?: boolean;
  skipSecurity?: boolean;
  skipCoupling?: boolean;
  skipChurn?: boolean;
  skipCoverage?: boolean;
  /** Absolute paths to analyze instead of discovering files under the root (diff-scoped runs). */
  onlyFiles?: string[];
  /**
   * Exact contents for specific files, keyed by absolute path. Staged
   * diff runs supply the git index blobs so the staged version is what
   * gets analyzed; any file not in the map is read from disk as usual.
   */
  fileContents?: Map<string, Buffer>;
  /** Permit an empty file set (a clean diff) instead of emitting no_analyzable_files. */
  allowEmpty?: boolean;
}

const KNOWN_TOOLS: ExternalToolId[] = [
  "ruff", "eslint", "mypy", "tsc", "vulture", "phpstan", "phpcs",
];

function applySingleOverride(ctx: {
  config: CodeReadyConfig;
  tools: Partial<Record<ExternalToolId | "coverage", any>>;
  name: string;
  mode: ToolMode;
}): CodeReadyConfig {
  if (ctx.name === "security") return { ...ctx.config, security: { mode: ctx.mode } };
  if (ctx.name === "coupling") return { ...ctx.config, coupling: { ...ctx.config.coupling, mode: ctx.mode } };
  if (ctx.name === "churn") return { ...ctx.config, churn: { mode: ctx.mode } };
  if ((KNOWN_TOOLS as string[]).includes(ctx.name)) {
    const id = ctx.name as ExternalToolId;
    ctx.tools[id] = { ...(ctx.tools[id] ?? {}), mode: ctx.mode };
  }
  return ctx.config;
}

function applyToolOverrides(config: CodeReadyConfig, opts: AnalyzeOptions): CodeReadyConfig {
  if (!opts.withTools?.length && !opts.withoutTools?.length) return config;
  const tools = { ...(config.tools ?? {}) };
  let next = config;
  for (const name of opts.withTools ?? []) next = applySingleOverride({ config: next, tools, name, mode: "required" });
  for (const name of opts.withoutTools ?? []) next = applySingleOverride({ config: next, tools, name, mode: "off" });
  return { ...next, tools };
}

function matchesAnyRegex(rel: string, patterns?: string[]): boolean {
  return (patterns ?? []).some((p) => {
    try {
      return new RegExp(p).test(rel);
    } catch {
      return false;
    }
  });
}

interface ParsedBatch {
  results: FileResult[];
  tokenStreams: { file: string; tokens: Token[] }[];
  kept: { rel: string; language: LanguageId; source: string; tree: SyntaxTree }[];
  inputHash: string;
  totalLoc: number;
}

function treeHasError(tree: SyntaxTree): boolean {
  const h = tree.rootNode.hasError;
  return typeof h === "function" ? h.call(tree.rootNode) : !!h;
}

/**
 * Above this share of a file's bytes inside ERROR nodes — a majority of
 * it unread — the parse is a failure: too little of the file was
 * understood to trust anything in it. Below it the parse is partial —
 * the tree yielded the file's structure and the error is confined to a
 * region the bundled grammar cannot read (for example a `const`
 * declaration inside a PHP enum, which the shipped tree-sitter-php
 * grammar predates; the error node then runs from the first enum
 * constant to the end of the enum, however large a share of a small
 * file that is) — so the finding warns instead of failing, and names
 * the affected share. A file that yields no functions and no classes
 * at all fails at any coverage: nothing was extracted, so there is
 * nothing to be partial about.
 */
export const PARSE_FAIL_COVERAGE = 0.5;

/** Outermost ERROR nodes in document order (nested ones are not double-counted). */
function outermostErrors(tree: SyntaxTree): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  const walk = (node: SyntaxNode): void => {
    if (node.type === "ERROR" || node.isMissing()) {
      out.push(node);
      return;
    }
    for (let i = 0; i < node.childCount; i++) walk(node.child(i)!);
  };
  walk(tree.rootNode);
  return out;
}

/** Share of the source's bytes covered by ERROR nodes. */
function errorCoverage(tree: SyntaxTree, byteLength: number): number {
  if (byteLength <= 0) return 0;
  let covered = 0;
  for (const e of outermostErrors(tree)) covered += e.endIndex - e.startIndex;
  return covered / byteLength;
}

function parseFailureMessage(): string {
  return "syntax error: file did not parse cleanly — metrics and findings for this file may be incomplete";
}

function parsePartialMessage(coverage: number): string {
  return (
    (coverage < 0.005
      ? "syntax error: part of this file did not parse (localized error) — "
      : `syntax error: part of this file did not parse (about ${Math.round(coverage * 100)}% of it) — `) +
    "metrics and findings for the affected region may be incomplete"
  );
}

function parseErrorFinding(ctx: {
  rel: string;
  tree: SyntaxTree;
  failed: boolean;
  coverage: number;
}): Finding {
  const errors = outermostErrors(ctx.tree);
  const pos = errors.length ? errors[0].startPosition : { row: 0, column: 0 };
  return {
    kind: "parse_error",
    file: ctx.rel,
    line: pos.row + 1,
    column: pos.column,
    message: ctx.failed ? parseFailureMessage() : parsePartialMessage(ctx.coverage),
    severity: ctx.failed ? "fail" : "warning",
    evidence: "strong",
    source: "codeready",
  };
}

/** Parse one file's exact bytes into the source and tree the passes consume. */
async function parseContent(absPath: string, content: Buffer) {
  const source = content.toString("utf8");
  const language = languageForFile(absPath)!;
  const variant = absPath.toLowerCase().endsWith(".tsx") ? "tsx" : undefined;
  const tree = await parseSource(language, source, variant);
  return { source, language, tree };
}

async function analyzeBatchFile(params: {
  absPath: string;
  absRoot: string;
  rel: string;
  securityMode: ToolMode;
  config: CodeReadyConfig;
  hash: crypto.Hash;
  fileContents?: Map<string, Buffer>;
}) {
  const content = params.fileContents?.get(params.absPath) ?? fs.readFileSync(params.absPath);
  params.hash.update(params.rel);
  params.hash.update(content);
  const { source, language, tree } = await parseContent(params.absPath, content);
  const { absPath, absRoot: root, securityMode } = params;
  const checks = checkOptionsFor(params.config, params.rel);
  const { result, adapter } = await analyzeFileTree({ absPath, root, source, tree, securityMode, checks });
  finishFileResult({ result, adapter, language, tree, rel: params.rel, checks, source });
  return { result, source, language, tree, adapter };
}

/**
 * Analyze one file's exact source text through the per-file pipeline.
 * The diff passes use this on HEAD versions of changed files: the same
 * checks, the same config, so the identities it produces are directly
 * comparable with the current version's. The tree is disposed here —
 * unlike the batch path, no cross-file pass needs it afterwards.
 */
export async function analyzeFileContent(params: {
  absPath: string;
  root: string;
  source: string;
  config: CodeReadyConfig;
}): Promise<FileResult> {
  const { source, language, tree } = await parseContent(params.absPath, Buffer.from(params.source, "utf8"));
  const rel = toPosixRel(params.root, params.absPath);
  const checks = checkOptionsFor(params.config, rel);
  const securityMode = resolveMode("security", undefined, params.config);
  try {
    const { result, adapter } = await analyzeFileTree({
      absPath: params.absPath, root: params.root, source, tree, securityMode, checks,
    });
    finishFileResult({ result, adapter, language, tree, rel, checks, source });
    return result;
  } finally {
    tree.delete();
  }
}

/** Post-analysis steps for one file: bypass scan, class metrics, parse-error surfacing. */
function finishFileResult(ctx: {
  result: FileResult;
  adapter: LangAdapter;
  language: LanguageId;
  tree: SyntaxTree;
  rel: string;
  checks: ReturnType<typeof checkOptionsFor>;
  source: string;
}): void {
  const { result, adapter, language, tree, rel, checks, source } = ctx;
  result.findings.push(...analyzeBypass({ adapter, tree, file: rel, checks }));
  sortFindings(result.findings);
  applyClassPass({ language, tree, result });
  attachParseError({ result, rel, tree, source });
}

function attachParseError(ctx: { result: FileResult; rel: string; tree: SyntaxTree; source: string }): void {
  const { result, rel, tree, source } = ctx;
  if (!treeHasError(tree)) return;
  const coverage = errorCoverage(tree, Buffer.byteLength(source));
  const extracted = result.functions.length + result.classes.length;
  const failed = coverage > PARSE_FAIL_COVERAGE || extracted === 0;
  result.findings.push(parseErrorFinding({ rel, tree, failed, coverage }));
  sortFindings(result.findings);
}

function noFilesFinding(): Finding {
  return {
    kind: "no_analyzable_files",
    file: "(no analyzable files)",
    line: 1,
    column: 0,
    message:
      "no analyzable source files found — nothing was analyzed, so no pass is possible " +
      "(supported: Python, TypeScript/JavaScript, Go, Rust, Java, PHP, C#; " +
      "check the path and codeready.json \"ignore\" rules)",
    severity: "fail",
    evidence: "strong",
    source: "codeready",
  };
}

/** Synthetic result for a tree with nothing to analyze: a pass must never be vacuous. */
function noAnalyzableFilesResult(): FileResult {
  return {
    file: "(no analyzable files)",
    language: "typescript",
    loc: 0,
    functions: [],
    classes: [],
    findings: [noFilesFinding()],
    readiness: 0,
    satdCount: 0,
    stubCount: 0,
  };
}

function collectSortedFiles(absRoot: string, ignore?: string[], onlyFiles?: string[]): string[] {
  return [...(onlyFiles ?? discoverFiles(absRoot))]
    .filter((p) => !matchesAnyRegex(toPosixRel(absRoot, p), ignore))
    .sort((a, b) => toPosixRel(absRoot, a).localeCompare(toPosixRel(absRoot, b)));
}

function pushBatchItem(ctx: {
  state: {
    results: FileResult[];
    tokenStreams: { file: string; tokens: Token[] }[];
    kept: { rel: string; language: LanguageId; source: string; tree: SyntaxTree }[];
  };
  rel: string;
  item: Awaited<ReturnType<typeof analyzeBatchFile>>;
  cloneIgnore?: string[];
}): number {
  const { state, rel, item, cloneIgnore } = ctx;
  state.results.push(item.result);
  state.kept.push({ rel, language: item.language, source: item.source, tree: item.tree });
  if (!isFrameworkBoilerplate(rel) && !matchesAnyRegex(rel, cloneIgnore)) {
    state.tokenStreams.push({ file: rel, tokens: tokensForTree(item.adapter, item.tree) });
  }
  return item.result.loc;
}

interface BatchRequest {
  absRoot: string;
  config: CodeReadyConfig;
  securityMode: ToolMode;
  /** Diff-scoped runs name their files; full runs discover them. */
  onlyFiles?: string[];
  /** Content overrides for named files (staged runs read the git index). */
  fileContents?: Map<string, Buffer>;
}

async function parseAndAnalyzeBatch(request: BatchRequest): Promise<ParsedBatch> {
  const { absRoot, config, securityMode, onlyFiles, fileContents } = request;
  const hash = crypto.createHash("sha256");
  const state = {
    results: [] as FileResult[],
    tokenStreams: [] as { file: string; tokens: Token[] }[],
    kept: [] as { rel: string; language: LanguageId; source: string; tree: SyntaxTree }[],
  };
  let totalLoc = 0;
  for (const absPath of collectSortedFiles(absRoot, config.ignore, onlyFiles)) {
    const rel = toPosixRel(absRoot, absPath);
    const item = await analyzeBatchFile({ absPath, absRoot, rel, securityMode, config, hash, fileContents });
    totalLoc += pushBatchItem({ state, rel, item, cloneIgnore: config.cloneIgnore });
  }
  state.results.sort((a, b) => a.file.localeCompare(b.file));
  return { ...state, inputHash: hash.digest("hex").slice(0, 16), totalLoc };
}

/** Shared inputs for the post-batch passes (coupling, coverage, churn, external tools). */
interface PostPassParams {
  absRoot: string;
  batch: ParsedBatch;
  byFile: Map<string, FileResult>;
  opts: AnalyzeOptions;
  config: CodeReadyConfig;
}

async function externalPassFor(params: PostPassParams): Promise<ExternalToolRun[]> {
  const { absRoot, batch, byFile, opts, config } = params;
  if (opts.skipExternal) return [];
  return applyExternalPass({
    absRoot, results: batch.results, byFile, task: opts.task, config,
    allowLocalTools: opts.allowLocalTools,
    allowCustomTools: opts.allowCustomTools,
    onlyTools: opts.hookProfile ? hookExternalTools(config) : undefined,
    timeoutCapMs: opts.hookProfile ? HOOK_TOOL_TIMEOUT_MS : undefined,
  });
}

async function runPostPasses(params: PostPassParams) {
  const { absRoot, batch, opts, config } = params;
  const task = opts.task;
  if (!opts.skipCoupling && resolveMode("coupling", task, config) !== "off") {
    applyCouplingPass(batch.results, batch.kept, config);
  }
  for (const k of batch.kept) k.tree.delete();
  if (!opts.skipCoverage) applyCoveragePass(absRoot, batch.results);
  const churnMode = opts.skipChurn ? "off" : resolveMode("churn", task, config);
  if (churnMode !== "off") await applyChurnPass(absRoot, batch.results, config.churn?.days);
  return externalPassFor(params);
}

/**
 * Per-kind path exclusions for the passes that run after the per-file
 * stage (duplication, coupling, external and custom tools): the per-file
 * kinds are already filtered at the source with the same globs.
 */
function applyKindExclusions(results: FileResult[], config: CodeReadyConfig): void {
  const entries = Object.entries(config.exclude ?? {}).filter(([, globs]) => globs?.length);
  if (entries.length === 0) return;
  for (const r of results) {
    r.findings = r.findings.filter(
      (f) => !entries.some(([kind, globs]) => f.kind === kind && globs!.some((g) => matchesGlob(r.file, g)))
    );
  }
}

/** Run the full CodeReady analysis pipeline over a file or directory root. */
export async function analyzeRoot(root: string, opts: AnalyzeOptions = {}): Promise<AnalysisResult> {
  const absRoot = path.resolve(root);
  const config = applyToolOverrides(loadConfig(absRoot), opts);
  const securityMode = opts.skipSecurity ? "off" : resolveMode("security", opts.task, config);
  const batch = await parseAndAnalyzeBatch({
    absRoot, config, securityMode, onlyFiles: opts.onlyFiles, fileContents: opts.fileContents,
  });
  if (batch.results.length === 0 && !opts.allowEmpty) batch.results.push(noAnalyzableFilesResult());
  const byFile = new Map(batch.results.map((r) => [r.file, r]));
  const dup = applyDuplicationPass({ streams: batch.tokenStreams, totalLoc: batch.totalLoc, byFile });
  const externalTools = await runPostPasses({ absRoot, batch, byFile, opts, config });
  applyKindExclusions(batch.results, config);
  return {
    tool: "codeready", version: VERSION, inputHash: batch.inputHash, root: absRoot,
    files: batch.results, clones: dup.classes,
    summary: summarizeRepo(batch.results, dup.duplicationRate, dup.classes.length), externalTools,
  };
}
