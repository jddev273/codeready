// Trend tracking: one JSON line per analysis in <root>/.codeready/trend.jsonl.
import * as fs from "fs";
import * as path from "path";
import { AnalysisResult, TrendPoint } from "./model";

const TREND_DIR = ".codeready";
const TREND_FILE = "trend.jsonl";

function trendPath(root: string): string {
  return path.join(root, TREND_DIR, TREND_FILE);
}

function buildTrendPoint(
  result: AnalysisResult,
  commit: { hash: string; date: string } | null
): TrendPoint {
  const { files, readiness, avgCognitive, maxCognitive, duplicationRate, findings: byKind } = result.summary;
  const findings = Object.values(byKind).reduce((a, b) => a + b, 0);
  const externalFindings = (result.externalTools ?? []).reduce((a, t) => a + t.findings, 0);
  return {
    commit: commit ? commit.hash : "uncommitted",
    date: commit ? commit.date : new Date().toISOString(),
    files, readiness, avgCognitive, maxCognitive, duplicationRate, findings, externalFindings,
  };
}

/**
 * Build a TrendPoint from an analysis result and append it to the repo's
 * trend log. Best-effort disk write: on failure the point is still returned.
 */
export function recordTrend(
  root: string,
  result: AnalysisResult,
  commit: { hash: string; date: string } | null
): TrendPoint {
  const point = buildTrendPoint(result, commit);
  try {
    fs.mkdirSync(path.join(root, TREND_DIR), { recursive: true });
    fs.appendFileSync(trendPath(root), JSON.stringify(point) + "\n", "utf8");
  } catch {
    // Best-effort log write must not abort analysis.
  }
  return point;
}

function parseTrendLine(line: string): TrendPoint | null {
  const t = line.trim();
  if (!t) return null;
  try {
    const p = JSON.parse(t) as TrendPoint;
    return typeof p.commit === "string" && typeof p.date === "string" ? p : null;
  } catch {
    return null;
  }
}

/** Read the trend log, skipping corrupt lines. Chronological; last N if given. */
export function readTrends(root: string, last?: number): TrendPoint[] {
  let text: string;
  try {
    text = fs.readFileSync(trendPath(root), "utf8");
  } catch {
    return [];
  }
  const points = text.split("\n").map(parseTrendLine).filter((p): p is TrendPoint => p !== null);
  return last !== undefined ? points.slice(-last) : points;
}

function fmtInt(n: number): string {
  return String(Math.round(n));
}

function fmtDec1(n: number): string {
  return n.toFixed(1);
}

function signedVal(d: number, decimals: number): string {
  const scale = decimals === 0 ? 1 : 10;
  const v = Math.round(d * scale) / scale;
  const txt = decimals === 0 ? String(v) : v.toFixed(decimals);
  return (v > 0 ? "+" : "") + txt;
}

interface MetricSpec {
  label: string;
  get: (p: TrendPoint) => number;
  minDelta: number;
  decimals: number;
  suffix: string;
}

const DELTA_SPECS: MetricSpec[] = [
  { label: "readiness", get: (p) => p.readiness, minDelta: 1, decimals: 0, suffix: "" },
  { label: "duplication", get: (p) => p.duplicationRate, minDelta: 0.5, decimals: 1, suffix: "%" },
  { label: "avg cognitive", get: (p) => p.avgCognitive, minDelta: 0.5, decimals: 1, suffix: "" },
  { label: "findings", get: (p) => p.findings, minDelta: 1, decimals: 0, suffix: "" },
];

/**
 * Human-readable lines describing metrics that moved beyond noise thresholds.
 * Deterministic order: readiness, duplication, avgCognitive, findings.
 */
export function describeTrendDelta(prev: TrendPoint, curr: TrendPoint): string[] {
  const commit = curr.commit.length > 7 ? curr.commit.slice(0, 7) : curr.commit;
  const lines: string[] = [];
  for (const spec of DELTA_SPECS) {
    const a = spec.get(prev);
    const b = spec.get(curr);
    const delta = b - a;
    if (Math.abs(delta) < spec.minDelta) continue;
    const fmt = spec.decimals === 0 ? fmtInt : fmtDec1;
    lines.push(
      `${spec.label} ${fmt(a)}${spec.suffix} → ${fmt(b)}${spec.suffix} (${signedVal(delta, spec.decimals)}) since ${commit}`
    );
  }
  return lines;
}
