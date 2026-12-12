#!/usr/bin/env node
// CodeReady MCP server (stdio, dependency-free JSON-RPC).
// Exposes the deterministic analysis gate: analyze | audit | hotspots | compare | trend.
import * as readline from "readline";
import { analyzeRoot, VERSION, AnalyzeOptions } from "./engine";
import { formatAnalyze, formatAudit, formatHotspots, formatCompare, gateForRepo } from "./output";
import { compareAnalyses, CompareTask } from "./compare";
import { readTrends } from "./trend";
import { AnalysisResult, GateVerdict } from "./model";

/** Machine-readable gate verdict returned as MCP `structuredContent` next to the prose text. */
export interface StructuredVerdict {
  gate: GateVerdict;
  status: number;
  task?: string;
  readiness?: number;
  minReadiness?: number;
  minReadinessFile?: string;
  findings: { info: number; warning: number; fail: number };
}

const VERDICT_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    gate: { type: "string", enum: ["pass", "warning", "fail"] },
    status: { type: "number", description: "CLI exit-code equivalent: 0 pass, 1 warning, 2 fail" },
    task: { type: "string" },
    readiness: { type: "number" },
    minReadiness: { type: "number" },
    minReadinessFile: { type: "string" },
    findings: {
      type: "object",
      properties: {
        info: { type: "number" },
        warning: { type: "number" },
        fail: { type: "number" },
      },
      required: ["info", "warning", "fail"],
    },
  },
  required: ["gate", "status", "findings"],
};

function exitEquivalent(v: GateVerdict): number {
  return v === "pass" ? 0 : v === "warning" ? 1 : 2;
}

function severityCounts(r: AnalysisResult): StructuredVerdict["findings"] {
  const counts = { info: 0, warning: 0, fail: 0 };
  for (const f of r.files) for (const x of f.findings) counts[x.severity]++;
  return counts;
}

function verdictResult(text: string, verdict: StructuredVerdict) {
  return { content: [{ type: "text", text }], structuredContent: verdict };
}

function analysisVerdict(r: AnalysisResult, gate: GateVerdict, task?: string): StructuredVerdict {
  return {
    gate,
    status: exitEquivalent(gate),
    ...(task !== undefined ? { task } : {}),
    readiness: r.summary.readiness,
    minReadiness: r.summary.minReadiness,
    minReadinessFile: r.summary.minReadinessFile,
    findings: severityCounts(r),
  };
}

function auditGate(r: AnalysisResult): GateVerdict {
  const fc = r.summary.findings;
  if (fc.stub > 0 || fc.parse_error > 0 || fc.no_analyzable_files > 0) return "fail";
  return r.summary.readiness < 90 ? "warning" : "pass";
}

interface RpcRequest {
  jsonrpc: string;
  id?: number | string | null;
  method: string;
  params?: any;
}

const TASK_SCHEMA = {
  type: "string",
  enum: ["feature_addition", "refactor", "bugfix", "ai_generated_review"],
};

function toolDef(spec: {
  name: string;
  description: string;
  properties: Record<string, unknown>;
  required: string[];
  outputSchema?: Record<string, unknown>;
}) {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: { type: "object", properties: spec.properties, required: spec.required },
    ...(spec.outputSchema ? { outputSchema: spec.outputSchema } : {}),
  };
}

const PATH_PROP = { path: { type: "string", description: "File or directory to analyze" } };

const TOOLS = [
  toolDef({
    name: "analyze",
    description: "Run CodeReady metrics, smells, duplication, security, and external linters over a path.",
    properties: { ...PATH_PROP, task: { ...TASK_SCHEMA, description: "Task-aware gate strictness" } },
    required: ["path"],
    outputSchema: VERDICT_OUTPUT_SCHEMA,
  }),
  toolDef({
    name: "audit",
    description: "Completeness audit: stubs, SATD, empty catches, placeholder returns. Returns readiness 0-100.",
    properties: PATH_PROP,
    required: ["path"],
    outputSchema: VERDICT_OUTPUT_SCHEMA,
  }),
  toolDef({
    name: "hotspots",
    description: "Riskiest functions by complexity fused with git churn.",
    properties: { ...PATH_PROP, top: { type: "number", default: 10 } },
    required: ["path"],
    outputSchema: VERDICT_OUTPUT_SCHEMA,
  }),
  toolDef({
    name: "compare",
    description: "Gate a change: compare before/after trees under a task policy.",
    properties: { before: { type: "string" }, after: { type: "string" }, task: TASK_SCHEMA },
    required: ["before", "after", "task"],
    outputSchema: VERDICT_OUTPUT_SCHEMA,
  }),
  toolDef({
    name: "trend",
    description: "Show recorded metric history for a repo.",
    properties: { ...PATH_PROP, last: { type: "number", default: 10 } },
    required: ["path"],
  }),
];

function textResult(text: string) {
  return { content: [{ type: "text", text }] };
}

function errorResult(text: string) {
  return { content: [{ type: "text", text }], isError: true };
}

type ToolHandler = (args: any, opts: AnalyzeOptions) => Promise<unknown>;

async function runAnalyzeTool(args: any, opts: AnalyzeOptions): Promise<unknown> {
  const r = await analyzeRoot(args.path, opts);
  const gate = gateForRepo(r, args.task);
  const text = `${formatAnalyze(r, 10, { task: args.task })}\n\nGATE (${args.task ?? "default"}): ${gate.toUpperCase()}`;
  return verdictResult(text, analysisVerdict(r, gate, args.task ?? "default"));
}

async function runTrendTool(args: any): Promise<unknown> {
  const points = readTrends(args.path, args.last ?? 10);
  if (!points.length) return textResult("no trend history recorded (run `codeready record <path>`).");
  const lines = points.map(
    (p) =>
      `${p.date.slice(0, 10)} ${p.commit.slice(0, 8)} readiness=${p.readiness} ` +
      `avgCog=${p.avgCognitive} dup=${p.duplicationRate}% findings=${p.findings}`
  );
  return textResult(lines.join("\n"));
}

const TOOL_HANDLERS: Record<string, ToolHandler> = {
  analyze: runAnalyzeTool,
  audit: async (args, opts) => {
    const r = await analyzeRoot(args.path, opts);
    return verdictResult(formatAudit(r), analysisVerdict(r, auditGate(r)));
  },
  hotspots: async (args, opts) => {
    const r = await analyzeRoot(args.path, opts);
    return verdictResult(
      formatHotspots(r, args.top ?? 10),
      analysisVerdict(r, gateForRepo(r, args.task), args.task)
    );
  },
  compare: async (args, opts) => {
    const r1 = await analyzeRoot(args.before, opts);
    const r2 = await analyzeRoot(args.after, opts);
    const c = compareAnalyses(r1, r2, args.task as CompareTask);
    const counts = { info: 0, warning: 0, fail: 0 };
    for (const f of c.newFindings) counts[f.severity]++;
    return verdictResult(formatCompare(c), {
      gate: c.gate.verdict,
      status: exitEquivalent(c.gate.verdict),
      task: c.task,
      readiness: c.after.readiness,
      findings: counts,
    });
  },
  trend: async (args) => runTrendTool(args),
};

async function callTool(name: string, args: any): Promise<unknown> {
  const handler = TOOL_HANDLERS[name];
  if (!handler) throw new Error(`unknown tool: ${name}`);
  const opts: AnalyzeOptions = args?.task ? { task: args.task as CompareTask } : {};
  return handler(args, opts);
}

function writeRpc(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
}

function respondError(id: number | string | null, message: string): void {
  writeRpc({ id, error: { code: -32000, message } });
}

async function handleToolCall(id: number | string | null, params: any): Promise<void> {
  try {
    const result = await callTool(params?.name, params?.arguments ?? {});
    writeRpc({ id, result });
  } catch (err) {
    writeRpc({ id, result: errorResult(`codeready: ${(err as Error).message}`) });
  }
}

const INIT_RESULT = {
  protocolVersion: "2024-11-05",
  capabilities: { tools: {} },
  serverInfo: { name: "codeready", version: VERSION },
};

async function handleRequest(req: RpcRequest): Promise<void> {
  if (req.id === undefined || req.method.startsWith("notifications/")) return;
  const id = req.id ?? null;
  if (req.method === "initialize") writeRpc({ id, result: INIT_RESULT });
  else if (req.method === "ping") writeRpc({ id, result: {} });
  else if (req.method === "tools/list") writeRpc({ id, result: { tools: TOOLS } });
  else if (req.method === "tools/call") await handleToolCall(id, req.params);
  else respondError(id, `method not found: ${req.method}`);
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const req = JSON.parse(trimmed) as RpcRequest;
      await handleRequest(req);
    } catch (err) {
      // Ignore malformed JSON lines cleanly on stdio.
      void err;
    }
  }
}

main();
