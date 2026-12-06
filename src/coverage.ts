// Coverage ingestion: maps external coverage reports onto analyzed files
// and functions (coverage.py coverage.json and istanbul coverage-summary.json).
import * as fs from "fs";
import * as path from "path";
import { FileResult } from "./model";

/** Per-file and per-function line coverage percentages (0-100). */
export interface CoverageData {
  fileCoverage: Map<string, number>;
  functionCoverage: Map<string, number>;
}

function toRel(root: string, p: string): string {
  const rel = path.isAbsolute(p) ? path.relative(root, p) : p;
  return rel.split(path.sep).join("/");
}

function fnCoveragePct(params: {
  start: number;
  end: number;
  executed: Set<number>;
  missing: Set<number>;
}): number | undefined {
  let cov = 0;
  let miss = 0;
  for (let l = params.start; l <= params.end; l++) {
    if (params.executed.has(l)) cov++;
    else if (params.missing.has(l)) miss++;
  }
  return cov + miss > 0 ? (cov / (cov + miss)) * 100 : undefined;
}

function ingestCoveragePyFile(params: {
  rel: string;
  fr: FileResult;
  info: any;
  data: CoverageData;
}): void {
  const pct = params.info?.summary?.percent_covered;
  if (typeof pct === "number") params.data.fileCoverage.set(params.rel, pct);
  const executed = new Set<number>(params.info?.executed_lines ?? []);
  const missing = new Set<number>(params.info?.missing_lines ?? []);
  for (const fn of params.fr.functions) {
    const fnPct = fnCoveragePct({ start: fn.line, end: fn.endLine, executed, missing });
    if (fnPct !== undefined) params.data.functionCoverage.set(fn.id, fnPct);
  }
}

function ingestCoveragePy(
  root: string,
  files: FileResult[],
  data: CoverageData
): boolean {
  const covPath = path.join(root, "coverage.json");
  if (!fs.existsSync(covPath)) return false;
  const raw = JSON.parse(fs.readFileSync(covPath, "utf8"));
  const byRel = new Map(files.map((f) => [f.file, f]));
  for (const [abs, info] of Object.entries<any>(raw?.files ?? {})) {
    const rel = toRel(root, abs);
    const fr = byRel.get(rel);
    if (fr) ingestCoveragePyFile({ rel, fr, info, data });
  }
  return true;
}

function applyIstanbulEntry(params: {
  rel: string;
  fr: FileResult;
  pct: number;
  data: CoverageData;
}): void {
  params.data.fileCoverage.set(params.rel, params.pct);
  for (const fn of params.fr.functions) {
    if (!params.data.functionCoverage.has(fn.id)) {
      params.data.functionCoverage.set(fn.id, params.pct);
    }
  }
}

function ingestIstanbul(
  root: string,
  files: FileResult[],
  data: CoverageData
): boolean {
  const sumPath = path.join(root, "coverage", "coverage-summary.json");
  if (!fs.existsSync(sumPath)) return false;
  const raw = JSON.parse(fs.readFileSync(sumPath, "utf8"));
  const byRel = new Map(files.map((f) => [f.file, f]));
  for (const [p, info] of Object.entries<any>(raw ?? {})) {
    const rel = toRel(root, p);
    const fr = byRel.get(rel);
    const pct = info?.lines?.pct;
    if (fr && !data.fileCoverage.has(rel) && typeof pct === "number") {
      applyIstanbulEntry({ rel, fr, pct, data });
    }
  }
  return true;
}

/** Load coverage data from coverage.json or coverage/coverage-summary.json if present. */
export function loadCoverage(
  root: string,
  files: FileResult[]
): CoverageData | null {
  try {
    const data: CoverageData = {
      fileCoverage: new Map(),
      functionCoverage: new Map(),
    };
    const foundPy = ingestCoveragePy(root, files, data);
    const foundIst = ingestIstanbul(root, files, data);
    return foundPy || foundIst ? data : null;
  } catch {
    return null;
  }
}
