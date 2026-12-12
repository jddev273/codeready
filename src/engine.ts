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
  ToolMode,
} from "./model";
import { parseSource, languageForFile } from "./parsers";
import { isFrameworkBoilerplate } from "./frameworks";
import { loadConfig, resolveMode } from "./external/config";
import { analyzeFileTree, toPosixRel } from "./filePass";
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
import { SyntaxTree } from "./languages/adapter";

export const VERSION = "0.3.0";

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

function parseErrorFinding(rel: string, tree: SyntaxTree): Finding {
  const errors = tree.rootNode.descendantsOfType("ERROR");
  const pos = errors.length ? errors[0].startPosition : { row: 0, column: 0 };
  return {
    kind: "parse_error",
    file: rel,
    line: pos.row + 1,
    column: pos.column,
    message:
      "syntax error: file did not parse cleanly — metrics and findings for this file may be incomplete",
    severity: "fail",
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
  hash: crypto.Hash;
  fileContents?: Map<string, Buffer>;
}) {
  const content = params.fileContents?.get(params.absPath) ?? fs.readFileSync(params.absPath);
  params.hash.update(params.rel);
  params.hash.update(content);
  const { source, language, tree } = await parseContent(params.absPath, content);
  const { absPath, absRoot: root, securityMode } = params;
  const { result, adapter } = await analyzeFileTree({ absPath, root, source, tree, securityMode });
  applyClassPass({ language, tree, result });
  attachParseError(result, params.rel, tree);
  return { result, source, language, tree, tokens: tokensForTree(adapter, tree) };
}

function attachParseError(result: FileResult, rel: string, tree: SyntaxTree): void {
  if (!treeHasError(tree)) return;
  result.findings.push(parseErrorFinding(rel, tree));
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
    state.tokenStreams.push({ file: rel, tokens: item.tokens });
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
    const item = await analyzeBatchFile({ absPath, absRoot, rel, securityMode, hash, fileContents });
    totalLoc += pushBatchItem({ state, rel, item, cloneIgnore: config.cloneIgnore });
  }
  state.results.sort((a, b) => a.file.localeCompare(b.file));
  return { ...state, inputHash: hash.digest("hex").slice(0, 16), totalLoc };
}

async function runPostPasses(params: {
  absRoot: string;
  batch: ParsedBatch;
  byFile: Map<string, FileResult>;
  opts: AnalyzeOptions;
  config: CodeReadyConfig;
}) {
  const { absRoot, batch, byFile, opts, config } = params;
  const task = opts.task;
  if (!opts.skipCoupling && resolveMode("coupling", task, config) !== "off") {
    applyCouplingPass(batch.results, batch.kept, config);
  }
  for (const k of batch.kept) k.tree.delete();
  if (!opts.skipCoverage) applyCoveragePass(absRoot, batch.results);
  const churnMode = opts.skipChurn ? "off" : resolveMode("churn", task, config);
  if (churnMode !== "off") await applyChurnPass(absRoot, batch.results, config.churn?.days);
  return opts.skipExternal
    ? []
    : await applyExternalPass({ absRoot, results: batch.results, byFile, task, config, allowLocalTools: opts.allowLocalTools });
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
  return {
    tool: "codeready", version: VERSION, inputHash: batch.inputHash, root: absRoot,
    files: batch.results, clones: dup.classes,
    summary: summarizeRepo(batch.results, dup.duplicationRate, dup.classes.length), externalTools,
  };
}
