// SARIF 2.1.0 output for GitHub code scanning / CI ingestion.
import { AnalysisResult, Finding } from "./model";

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
}

function sarifLevel(f: Finding): string {
  if (f.severity === "fail") return "error";
  return f.severity === "warning" ? "warning" : "note";
}

function ruleIdFor(f: Finding): string {
  if (f.source && f.source !== "codeready") {
    return `${f.source}/${f.ruleId ?? f.kind}`;
  }
  return f.kind;
}

function ensureRule(rules: Map<string, SarifRule>, f: Finding, rid: string): void {
  if (rules.has(rid)) return;
  const isExt = f.source && f.source !== "codeready";
  const text = isExt
    ? `External finding from ${f.source}${f.ruleId ? ` (${f.ruleId})` : ""}`
    : `CodeReady ${f.kind} [${f.evidence} evidence]`;
  rules.set(rid, { id: rid, name: rid, shortDescription: { text } });
}

function toSarifResult(f: Finding, rid: string): unknown {
  return {
    ruleId: rid,
    level: sarifLevel(f),
    message: { text: f.message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: f.file },
          region: { startLine: f.line, startColumn: f.column + 1 },
        },
      },
    ],
    properties: {
      "codeready.kind": f.kind,
      "codeready.evidence": f.evidence,
      ...(f.functionId ? { "codeready.functionId": f.functionId } : {}),
    },
  };
}

function buildSarifDoc(version: string, rules: SarifRule[], results: unknown[]): unknown {
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: { driver: { name: "CodeReady", version, informationUri: "https://github.com/jddev273/codeready", rules } },
      results,
    }],
  };
}

/** Convert an AnalysisResult into a SARIF 2.1.0 document. */
export function toSarif(result: AnalysisResult): unknown {
  const rules = new Map<string, SarifRule>();
  const sarifResults: unknown[] = [];
  for (const f of result.files.flatMap((file) => file.findings)) {
    const rid = ruleIdFor(f);
    ensureRule(rules, f, rid);
    sarifResults.push(toSarifResult(f, rid));
  }
  return buildSarifDoc(result.version, [...rules.values()], sarifResults);
}
