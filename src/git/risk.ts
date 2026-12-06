// Risk hotspots: fuse complexity with change history.
// risk = cognitive * (1 + ln(1 + churn)) — complex code that churns is where bugs land.
import { FileResult, FunctionMetrics, RiskHotspot } from "../model";

const MAX_HOTSPOTS = 500;

function toHotspot(file: string, fn: FunctionMetrics, fileChurn: number): RiskHotspot | null {
  const churn = fn.churn ?? fileChurn;
  if (!(fn.cognitive > 10 || churn > 0)) return null;
  const risk = Math.round(fn.cognitive * (1 + Math.log(1 + churn)) * 100) / 100;
  const { id: functionId, name, line, cyclomatic, cognitive } = fn;
  return { file, functionId, name, line, cyclomatic, cognitive, churn, risk };
}

/** Rank functions by risk = cognitive * (1 + ln(1 + churn)), capped at 500. */
export function computeRiskHotspots(files: FileResult[]): RiskHotspot[] {
  const out: RiskHotspot[] = [];
  for (const f of files) {
    const fileChurn = f.churn ?? 0;
    for (const fn of f.functions) {
      const h = toHotspot(f.file, fn, fileChurn);
      if (h) out.push(h);
    }
  }
  out.sort((a, b) => b.risk - a.risk || a.file.localeCompare(b.file) || a.line - b.line);
  return out.slice(0, MAX_HOTSPOTS);
}
