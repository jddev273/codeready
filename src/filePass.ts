// Per-file AST analysis pass: complexity, completeness, smells, clean-code, security.
import * as path from "path";
import {
  FileResult,
  FunctionMetrics,
  LanguageId,
  ToolMode,
} from "./model";
import { languageForFile } from "./parsers";
import { ADAPTERS } from "./languages/registry";
import { LangAdapter, RawFunction, SyntaxTree, startLine, endLine } from "./languages/adapter";
import { computeComplexity } from "./metrics/complexity";
import { analyzeCompleteness, CompletenessOptions } from "./completeness";
import { analyzeSmells } from "./smells";
import { analyzeCleanCode } from "./metrics/cleancode";
import { analyzeSecurity } from "./security";

function sortFindingsList(f: FileResult["findings"]): void {
  f.sort(
    (a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind)
  );
}

/** Normalize an absolute file path to a forward-slash root-relative path. */
export function toPosixRel(root: string, absPath: string): string {
  const raw = path.relative(root, absPath) || path.basename(absPath);
  return raw.split(path.sep).join("/");
}

function singleFunctionMetric(ctx: {
  adapter: LangAdapter;
  rel: string;
  raw: RawFunction;
  idx: number;
}): FunctionMetrics {
  const { adapter, rel, raw, idx } = ctx;
  const c = computeComplexity(adapter, raw);
  return {
    id: `${rel}::${raw.name}#${idx}`, file: rel, name: raw.name, kind: raw.kind,
    line: startLine(raw.node), endLine: endLine(raw.node), ...c,
  };
}

/** Inputs for per-file AST analysis. */
export interface FileAnalysisInput {
  absPath: string;
  root: string;
  source: string;
  tree: SyntaxTree;
  securityMode: ToolMode;
  /** Config check options for this file (satd allow, per-kind off/exclude/severity). */
  checks?: CompletenessOptions;
}

async function gatherFileFindings(ctx: {
  adapter: LangAdapter;
  language: LanguageId;
  rel: string;
  tree: SyntaxTree;
  securityMode: ToolMode;
  checks?: CompletenessOptions;
  fnCtx: { raw: RawFunction; id: string; loc: number; cyclomatic: number; cognitive: number }[];
}) {
  const { adapter, language, rel, tree, securityMode, checks, fnCtx } = ctx;
  const comp = analyzeCompleteness({ adapter, tree, file: rel, functions: fnCtx, checks });
  const smells = analyzeSmells({ adapter, tree, file: rel, functions: fnCtx });
  const clean = await analyzeCleanCode({ adapter, tree, file: rel, functions: fnCtx });
  const sec = securityMode === "off" ? [] : analyzeSecurity({ language, tree, rel });
  const findings = [...comp.findings, ...smells, ...clean, ...sec];
  sortFindingsList(findings);
  return { findings, readiness: comp.readiness, satdCount: comp.satdCount, stubCount: comp.stubCount };
}

/** Run per-file tree-sitter passes and return the initial FileResult and adapter. */
export async function analyzeFileTree(
  input: FileAnalysisInput
): Promise<{ result: FileResult; adapter: LangAdapter }> {
  const rel = toPosixRel(input.root, input.absPath);
  const language = languageForFile(input.absPath) as LanguageId;
  const adapter = ADAPTERS[language];
  const rawFns = adapter.discover(input.tree).sort(
    (a, b) => startLine(a.node) - startLine(b.node) || a.name.localeCompare(b.name)
  );
  const functions = rawFns.map((raw, idx) => singleFunctionMetric({ adapter, rel, raw, idx }));
  const fnCtx = rawFns.map((raw, i) => ({ raw, ...functions[i] }));
  const gathered = await gatherFileFindings({
    adapter, language, rel, tree: input.tree, securityMode: input.securityMode, checks: input.checks, fnCtx,
  });
  return {
    result: { file: rel, language, loc: input.source.split("\n").length, functions, classes: [], ...gathered },
    adapter,
  };
}
