// Integration tests for gate verdicts, subdirectory churn, CLI git-ref
// compare, SARIF metadata, and the stdio MCP JSON-RPC server.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { analyzeRoot } from "../src/engine";
import { formatAnalyze, gateForRepo, toJsonResult } from "../src/output";
import { getFileChurn } from "../src/git/churn";
import { toSarif } from "../src/sarif";

const CLI_JS = path.join(__dirname, "..", "src", "cli.js");
const MCP_JS = path.join(__dirname, "..", "src", "mcp.js");

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("gate and output consistency", () => {
  it("lore findings warn rather than hard-fail, and externalTools recorded mode overrides disk config", async () => {
    const dir = tmpDir("cr-gate-");
    const lines = ["def big(x):"];
    for (let i = 0; i < 45; i++) lines.push(`    y${i} = x + ${i}`);
    lines.push("    return y0\n");
    fs.writeFileSync(path.join(dir, "big.py"), lines.join("\n"));
    fs.writeFileSync(
      path.join(dir, "codeready.json"),
      JSON.stringify({ tools: { ruff: { mode: "required" } } })
    );

    const r = await analyzeRoot(dir, {
      skipExternal: true,
      skipChurn: true,
      skipCoverage: true,
    });
    assert.equal(gateForRepo(r), "warning");
    assert.ok(formatAnalyze(r, 5).includes("gate: WARNING"));

    // Simulate `--without ruff` overriding disk config via recorded externalTools.
    r.externalTools = [
      { tool: "ruff", version: "0.5.0", findings: 1, durationMs: 1, mode: "off" },
    ];
    r.files[0].findings.push({
      kind: "external",
      file: "big.py",
      line: 1,
      column: 0,
      message: "[ruff E999] syntax",
      severity: "fail",
      evidence: "external",
      source: "ruff",
      ruleId: "E999",
    });
    assert.equal(gateForRepo(r), "warning");
    fs.rmSync(dir, { recursive: true });
  });

  it("SARIF uses 2.1.0 schema and clean repo URI", async () => {
    const dir = tmpDir("cr-sarif-");
    fs.writeFileSync(path.join(dir, "a.py"), "def f():\n    pass\n");
    const r = await analyzeRoot(dir, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const sarif = toSarif(r) as any;
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].tool.driver.informationUri, "https://github.com/jddev273/codeready");
    fs.rmSync(dir, { recursive: true });
  });
});

describe("git subdirectory churn and CLI compare with refs", () => {
  it("resolves git churn in subdirectories and compares git refs via CLI", async () => {
    const dir = tmpDir("cr-git-cli-");
    const git = (args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], { stdio: "pipe", encoding: "utf8" });

    git(["init"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);

    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src", "app.py"), "def ok(x):\n    return x + 1\n");
    git(["add", "."]);
    git(["commit", "-m", "initial"]);

    const churn = await getFileChurn(path.join(dir, "src"), ["app.py"], 90);
    assert.equal(churn.get("app.py"), 1);

    fs.writeFileSync(path.join(dir, "src", "app.py"), "def ok(x):\n    pass\n");
    git(["add", "."]);
    git(["commit", "-m", "stubbed"]);

    const cmp = spawnSync(
      process.execPath,
      [CLI_JS, "compare", "HEAD~1", "HEAD", "--task", "feature_addition", "--no-external", "--json"],
      { cwd: dir, encoding: "utf8" }
    );
    assert.equal(cmp.status, 2);
    const parsed = JSON.parse(cmp.stdout);
    assert.equal(parsed.gate.verdict, "fail");
    fs.rmSync(dir, { recursive: true });
  });
});

describe("MCP stdio JSON-RPC server", () => {
  it("handles initialize, ignores notifications, answers ping/tools, returns isError on unknown tool", () => {
    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope", arguments: {} } }),
    ].join("\n") + "\n";

    const res = spawnSync(process.execPath, [MCP_JS], { input, encoding: "utf8" });
    assert.equal(res.status, 0);
    const replies = res.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(replies.length, 4); // notification produced no reply
    assert.equal(replies[0].id, 1);
    assert.equal(replies[0].result.serverInfo.name, "codeready");
    assert.equal(replies[1].id, 2);
    assert.deepEqual(replies[1].result, {});
    assert.equal(replies[2].id, 3);
    assert.equal(replies[2].result.tools.length, 5);
    assert.equal(replies[3].id, 4);
    assert.equal(replies[3].result.isError, true);
  });

  it("analyze returns a machine-readable structuredContent verdict and tools declare outputSchema", () => {
    const dir = tmpDir("cr-mcp-structured-");
    fs.writeFileSync(path.join(dir, "ok.py"), "def ok(x):\n    return x + 1\n");
    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "analyze", arguments: { path: dir } },
      }),
    ].join("\n") + "\n";

    const res = spawnSync(process.execPath, [MCP_JS], { input, encoding: "utf8" });
    assert.equal(res.status, 0);
    const replies = res.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(replies.length, 3);
    const analyzeDef = replies[1].result.tools.find((t: any) => t.name === "analyze");
    assert.ok(analyzeDef.outputSchema, "analyze declares an outputSchema");
    const sc = replies[2].result.structuredContent;
    assert.ok(sc, "structuredContent present");
    assert.equal(sc.gate, "pass");
    assert.equal(sc.status, 0);
    assert.equal(sc.readiness, 100);
    assert.equal(typeof sc.findings.info, "number");
    assert.equal(typeof sc.findings.warning, "number");
    assert.equal(typeof sc.findings.fail, "number");
    assert.ok(replies[2].result.content[0].text.includes("GATE"));
    fs.rmSync(dir, { recursive: true });
  });
});

describe("JSON output determinism", () => {
  it("external-tool durations are excluded from JSON serialization", () => {
    const base = {
      tool: "codeready",
      version: "0.2.3",
      inputHash: "abc",
      root: "/tmp/x",
      files: [],
      clones: [],
      summary: {},
    };
    const mk = (durationMs: number) => ({
      ...base,
      externalTools: [
        { tool: "ruff", version: "0.1.0", findings: 0, durationMs, mode: "advisory" },
      ],
    });
    const a = JSON.stringify(toJsonResult(mk(5) as any));
    const b = JSON.stringify(toJsonResult(mk(9876) as any));
    assert.equal(a, b);
    assert.ok(!a.includes("durationMs"));
  });
});
