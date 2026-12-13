// Unit tests for the external-linter orchestration layer (config
// resolution, output parsers) plus the local-binary trust boundary, which
// plants a fake linter binary in a tmp tree and watches whether it runs.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  DEFAULT_MODES,
  loadConfig,
  resolveMode,
  toolExtraArgs,
  toolTimeout,
} from "../src/external/config";
import {
  parseEslintJson,
  parseMypyOutput,
  parsePhpstanJson,
  parsePhpcsJson,
  parseRuffJson,
  parseTscOutput,
  parseVultureOutput,
  ruffSeverity,
  runTool,
} from "../src/external/adapters";
import { CodeReadyConfig, DEFAULT_TOOL_TIMEOUT_MS } from "../src/model";
import { missingRequiredTools, runExternalTools, skippedLocalNoteRuns } from "../src/external/orchestrate";
import { detectTools, DetectedTool, localCandidatePaths } from "../src/external/detect";
import { analyzeRoot } from "../src/engine";
import { gateForRepo } from "../src/output";
import { AnalysisResult, ExternalToolRun, Finding } from "../src/model";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cr-external-"));
}

describe("config: defaults and precedence", () => {
  it("defaults match DEFAULT_MODES when no config exists", () => {
    const cfg = loadConfig(tmpDir());
    assert.deepEqual(cfg, {});
    for (const name of Object.keys(DEFAULT_MODES)) {
      assert.equal(
        resolveMode(name as any, undefined, cfg),
        DEFAULT_MODES[name]
      );
    }
    assert.equal(DEFAULT_MODES.vulture, "off");
  });

  it("codeready.json overrides defaults; tasks override tools", () => {
    const dir = tmpDir();
    const cfg: CodeReadyConfig = {
      tools: { ruff: { mode: "required" }, mypy: { mode: "off" } },
      tasks: {
        ai_generated_review: {
          tools: { ruff: "off", eslint: "required" },
          security: "required",
        },
      },
      security: { mode: "off" },
    };
    fs.writeFileSync(path.join(dir, "codeready.json"), JSON.stringify(cfg));

    const loaded = loadConfig(dir);
    // top-level tool override
    assert.equal(resolveMode("ruff", undefined, loaded), "required");
    assert.equal(resolveMode("mypy", undefined, loaded), "off");
    // task override beats top-level
    assert.equal(resolveMode("ruff", "ai_generated_review", loaded), "off");
    assert.equal(resolveMode("eslint", "ai_generated_review", loaded), "required");
    // task without override falls back to top-level
    assert.equal(resolveMode("ruff", "refactor", loaded), "required");
    // security: task override beats section mode
    assert.equal(resolveMode("security", "ai_generated_review", loaded), "required");
    assert.equal(resolveMode("security", undefined, loaded), "off");
    // untouched names keep defaults
    assert.equal(resolveMode("coupling", undefined, loaded), "advisory");
    assert.equal(resolveMode("churn", undefined, loaded), "advisory");
  });

  it("walk-up finds config in parent; invalid JSON ignored; package.json key merges", () => {
    const dir = tmpDir();
    fs.writeFileSync(
      path.join(dir, "codeready.json"),
      JSON.stringify({ tools: { ruff: { mode: "required" } } })
    );
    const sub = path.join(dir, "a", "b");
    fs.mkdirSync(sub, { recursive: true });
    const loaded = loadConfig(sub);
    assert.equal(resolveMode("ruff", undefined, loaded), "required");

    // invalid JSON is ignored, not thrown
    const bad = tmpDir();
    fs.writeFileSync(path.join(bad, "codeready.json"), "{not json");
    assert.deepEqual(loadConfig(bad), {});

    // package.json "codeready" key merges over the file config
    const pkg = tmpDir();
    fs.writeFileSync(
      path.join(pkg, "codeready.json"),
      JSON.stringify({ tools: { ruff: { mode: "off" } } })
    );
    fs.writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ codeready: { tools: { ruff: { mode: "required" } } } })
    );
    assert.equal(resolveMode("ruff", undefined, loadConfig(pkg)), "required");
  });

  it("toolTimeout and toolExtraArgs fall back to defaults", () => {
    const cfg: CodeReadyConfig = {
      tools: { ruff: { timeoutMs: 5000, args: ["--select", "F", 42 as any] } },
    };
    assert.equal(toolTimeout("ruff", cfg), 5000);
    assert.equal(toolTimeout("mypy", cfg), DEFAULT_TOOL_TIMEOUT_MS);
    assert.deepEqual(toolExtraArgs("ruff", cfg), ["--select", "F"]);
    assert.deepEqual(toolExtraArgs("mypy", cfg), []);
  });
});

describe("parsers: severity mapping", () => {
  it("ruff: E9->fail, F->warning, else info; columns 1-based->0-based", () => {
    assert.equal(ruffSeverity("E901"), "fail");
    assert.equal(ruffSeverity("F841"), "warning");
    assert.equal(ruffSeverity("E501"), "info");
    assert.equal(ruffSeverity("I001"), "info");

    const text = JSON.stringify([
      { code: "E901", message: "SyntaxError", filename: "a.py", location: { row: 3, column: 5 } },
      { code: "F841", message: "unused var", filename: "a.py", location: { row: 3, column: 1 } },
      { code: "E501", message: "line too long", filename: "b.py", location: { row: 1, column: 1 } },
      // duplicate of the first: deduped
      { code: "E901", message: "SyntaxError", filename: "a.py", location: { row: 3, column: 5 } },
    ]);
    const fs_ = parseRuffJson(text, "/root");
    assert.equal(fs_.length, 3);
    // sorted by (file, line, ruleId)
    assert.equal(fs_[0].file, "a.py");
    assert.equal(fs_[0].ruleId, "E901");
    assert.equal(fs_[0].severity, "fail");
    assert.equal(fs_[0].column, 4);
    assert.equal(fs_[0].evidence, "external");
    assert.equal(fs_[0].source, "ruff");
    assert.equal(fs_[0].kind, "external");
    assert.ok(fs_[0].message.startsWith("[ruff E901]"));
    assert.equal(fs_[1].ruleId, "F841");
    assert.equal(fs_[1].severity, "warning");
    assert.equal(fs_[2].file, "b.py");
    assert.equal(fs_[2].severity, "info");
    // bad JSON -> []
    assert.deepEqual(parseRuffJson("nope", "/root"), []);
  });

  it("eslint: severity 2->fail, 1->warning; null ruleId handled", () => {
    const text = JSON.stringify([
      {
        filePath: "/root/src/a.ts",
        messages: [
          { ruleId: "no-unused-vars", severity: 2, message: "x unused", line: 2, column: 3 },
          { ruleId: null, severity: 1, message: "parse oops", line: 1, column: 1 },
        ],
      },
    ]);
    const fs_ = parseEslintJson(text, "/root");
    assert.equal(fs_.length, 2);
    assert.equal(fs_[0].file, "src/a.ts");
    assert.equal(fs_[0].ruleId, "unknown");
    assert.equal(fs_[0].severity, "warning");
    assert.equal(fs_[1].ruleId, "no-unused-vars");
    assert.equal(fs_[1].severity, "fail");
    assert.equal(fs_[1].column, 2);
    assert.equal(fs_[1].source, "eslint");
    assert.ok(fs_[1].message.startsWith("[eslint no-unused-vars]"));
  });

  it("mypy: notes skipped, error->warning, code extracted, col optional", () => {
    const text = [
      "pkg/a.py:10:5: error: Incompatible types [assignment]",
      "pkg/a.py:12: note: see this",
      "pkg/b.py:3: error: Missing return [empty-body]",
      "not a mypy line",
    ].join("\n");
    const fs_ = parseMypyOutput(text, "/root");
    assert.equal(fs_.length, 2);
    assert.equal(fs_[0].file, "pkg/a.py");
    assert.equal(fs_[0].line, 10);
    assert.equal(fs_[0].column, 4);
    assert.equal(fs_[0].severity, "warning");
    assert.equal(fs_[0].ruleId, "assignment");
    assert.equal(fs_[0].source, "mypy");
    assert.ok(fs_[0].message.startsWith("[mypy assignment]"));
    assert.equal(fs_[1].ruleId, "empty-body");
    assert.equal(fs_[1].column, 0);
  });

  it("tsc: parses path(line,col) lines as warnings", () => {
    const text = "src/a.ts(4,7): error TS2322: Type 'x' is not assignable.\n";
    const fs_ = parseTscOutput(text, "/root");
    assert.equal(fs_.length, 1);
    assert.equal(fs_[0].file, "src/a.ts");
    assert.equal(fs_[0].line, 4);
    assert.equal(fs_[0].column, 6);
    assert.equal(fs_[0].severity, "warning");
    assert.equal(fs_[0].ruleId, "TS2322");
    assert.equal(fs_[0].source, "tsc");
    assert.ok(fs_[0].message.startsWith("[tsc TS2322]"));
  });

  it("vulture: >=90% confidence->warning else info, kind dead_code", () => {
    const text = [
      "/root/a.py:10: unused function 'f' (95% confidence)",
      "/root/a.py:20: unused import 'os' (60% confidence)",
    ].join("\n");
    const fs_ = parseVultureOutput(text, "/root");
    assert.equal(fs_.length, 2);
    assert.equal(fs_[0].kind, "dead_code");
    assert.equal(fs_[0].severity, "warning");
    assert.equal(fs_[0].source, "vulture");
    assert.equal(fs_[0].file, "a.py");
    assert.ok(fs_[0].message.includes("95% confidence"));
    assert.equal(fs_[1].severity, "info");
  });

  it("phpstan: json files/messages parse as warnings with identifiers", () => {
    const text = JSON.stringify({
      totals: { errors: 0, file_errors: 2 },
      files: {
        "/root/src/a.php": {
          errors: 2,
          messages: [
            {
              message: "Parameter $x of method Foo::bar() has no type specified.",
              line: 10,
              ignorable: true,
              identifier: "missingType.parameter",
            },
            { message: "Call to undefined method Baz::qux().", line: 20 },
          ],
        },
      },
      errors: [],
    });
    const fs_ = parsePhpstanJson(text, "/root");
    assert.equal(fs_.length, 2);
    assert.equal(fs_[0].file, "src/a.php");
    assert.equal(fs_[0].line, 10);
    assert.equal(fs_[0].severity, "warning");
    assert.equal(fs_[0].ruleId, "missingType.parameter");
    assert.equal(fs_[0].source, "phpstan");
    assert.ok(fs_[0].message.startsWith("[phpstan missingType.parameter]"));
    assert.equal(fs_[1].ruleId, undefined);
    assert.ok(fs_[1].message.startsWith("[phpstan]"));
  });

  it("phpstan: garbage and empty files map return no findings", () => {
    assert.deepEqual(parsePhpstanJson("not json", "/root"), []);
    assert.deepEqual(
      parsePhpstanJson(JSON.stringify({ totals: {}, files: {} }), "/root"),
      []
    );
  });

  it("phpcs: ERROR->warning, WARNING->info, sniff code as ruleId", () => {
    const text = JSON.stringify({
      totals: { errors: 1, warnings: 1, fixable: 2 },
      files: {
        "/root/src/a.php": {
          errors: 1,
          warnings: 1,
          messages: [
            {
              message: "Opening brace of a class must be on the line after the definition",
              source: "PSR12.Classes.ClassDeclaration.OpenBraceNewLine",
              severity: 5,
              fixable: true,
              type: "ERROR",
              line: 5,
              column: 1,
            },
            {
              message: "Line exceeds 120 characters",
              source: "Generic.Files.LineLength.TooLong",
              severity: 5,
              fixable: false,
              type: "WARNING",
              line: 8,
              column: 121,
            },
          ],
        },
      },
    });
    const fs_ = parsePhpcsJson(text, "/root");
    assert.equal(fs_.length, 2);
    assert.equal(fs_[0].file, "src/a.php");
    assert.equal(fs_[0].line, 5);
    assert.equal(fs_[0].column, 0);
    assert.equal(fs_[0].severity, "warning");
    assert.equal(fs_[0].ruleId, "PSR12.Classes.ClassDeclaration.OpenBraceNewLine");
    assert.equal(fs_[0].source, "phpcs");
    assert.ok(
      fs_[0].message.startsWith(
        "[phpcs PSR12.Classes.ClassDeclaration.OpenBraceNewLine]"
      )
    );
    assert.equal(fs_[1].severity, "info");
    assert.equal(fs_[1].column, 120);
  });
});

describe("missing required tools fail closed", () => {
  const requiredCfg: CodeReadyConfig = {
    tools: { ruff: { mode: "required" }, mypy: { mode: "advisory" } },
  };

  function resultWith(runs: ExternalToolRun[], findings: Finding[]): AnalysisResult {
    return {
      tool: "codeready",
      version: "0.2.2",
      inputHash: "test",
      root: "/tmp/cr-test-nonexistent",
      files: [
        {
          file: "a.py",
          language: "python",
          loc: 1,
          functions: [],
          classes: [],
          findings,
          readiness: 100,
          satdCount: 0,
          stubCount: 0,
        },
      ],
      clones: [],
      summary: {
        files: 1, loc: 1, functions: 0, avgCyclomatic: 0, maxCyclomatic: 0,
        avgCognitive: 0, maxCognitive: 0, readiness: 100, minReadiness: 100, minReadinessFile: "a.py", duplicationRate: 0,
        cloneClasses: 0, findings: {} as AnalysisResult["summary"]["findings"],
      },
      externalTools: runs,
    };
  }

  it("required + missing yields a fail finding naming the tool and an errored run", () => {
    const entries = missingRequiredTools({ detected: [], task: undefined, config: requiredCfg });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].run.tool, "ruff");
    assert.equal(entries[0].run.mode, "required");
    assert.match(entries[0].run.error ?? "", /ruff/);
    const f = entries[0].findings[0];
    assert.equal(f.kind, "missing_required_tool");
    assert.equal(f.severity, "fail");
    assert.equal(f.source, "ruff");
    assert.match(f.message, /ruff/);
  });

  it("required + missing fails the gate", () => {
    const [entry] = missingRequiredTools({ detected: [], task: undefined, config: requiredCfg });
    const r = resultWith([entry.run], entry.findings);
    assert.equal(gateForRepo(r, undefined, {}), "fail");
  });

  it("required + present produces no entry and the gate passes", () => {
    const detected = [
      { tool: "ruff", binary: "/usr/bin/ruff", version: "0.1.0", configPresent: true },
    ] as DetectedTool[];
    assert.deepEqual(
      missingRequiredTools({ detected, task: undefined, config: requiredCfg }),
      []
    );
    const run: ExternalToolRun = { tool: "ruff", version: "0.1.0", findings: 0, durationMs: 1, mode: "required" };
    assert.equal(gateForRepo(resultWith([run], []), undefined, {}), "pass");
  });

  it("advisory + missing produces no entry and the gate passes", () => {
    assert.deepEqual(
      missingRequiredTools({ detected: [], task: undefined, config: { tools: { ruff: { mode: "advisory" } } } }),
      []
    );
    assert.deepEqual(missingRequiredTools({ detected: [], task: undefined, config: {} }), []);
    assert.equal(gateForRepo(resultWith([], []), undefined, {}), "pass");
  });

  it("required + errored run (tool crashed) fails the gate even with no findings", () => {
    const run: ExternalToolRun = {
      tool: "ruff", version: "0.1.0", findings: 0, durationMs: 1,
      mode: "required", error: "exited 1: boom",
    };
    assert.equal(gateForRepo(resultWith([run], []), undefined, {}), "fail");
    const advisory: ExternalToolRun = { ...run, mode: "advisory" };
    assert.equal(gateForRepo(resultWith([advisory], []), undefined, {}), "pass");
  });
});

describe("local binary trust boundary", () => {
  function plantFakeEslint(projectDir: string, marker: string): string {
    const binDir = path.join(projectDir, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    const script = [
      "#!/bin/sh",
      `echo ran >> "${marker}"`,
      'for a in "$@"; do if [ "$a" = "--version" ]; then echo "9.9.9-fake"; exit 0; fi; done',
      'echo "[]"',
      "exit 0",
    ].join("\n");
    const bin = path.join(binDir, "eslint");
    fs.writeFileSync(bin, script + "\n");
    fs.chmodSync(bin, 0o755);
    return bin;
  }

  function withEmptyPath<T>(fn: () => T): T {
    const saved = process.env.PATH;
    process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), "cr-nopath-"));
    try {
      return fn();
    } finally {
      process.env.PATH = saved;
    }
  }

  async function withEmptyPathAsync<T>(fn: () => Promise<T>): Promise<T> {
    const saved = process.env.PATH;
    process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), "cr-nopath-"));
    try {
      return await fn();
    } finally {
      process.env.PATH = saved;
    }
  }

  it("a planted project-local binary is NOT executed by default and is reported as skipped", () => {
    const dir = tmpDir();
    const marker = path.join(dir, "marker.txt");
    const bin = plantFakeEslint(dir, marker);
    const detection = withEmptyPath(() => detectTools(dir));
    assert.equal(detection.tools.find((t) => t.tool === "eslint"), undefined);
    assert.deepEqual(detection.skippedLocal, [{ tool: "eslint", binary: bin }]);
    assert.equal(fs.existsSync(marker), false);
    fs.rmSync(dir, { recursive: true });
  });

  it("a planted project-local binary IS executed when local binaries are enabled", () => {
    const dir = tmpDir();
    const marker = path.join(dir, "marker.txt");
    plantFakeEslint(dir, marker);
    const detection = withEmptyPath(() => detectTools(dir, { allowLocalBinaries: true }));
    const eslint = detection.tools.find((t) => t.tool === "eslint");
    assert.ok(eslint, "eslint detected via the local binary");
    assert.equal(eslint.version, "9.9.9-fake");
    assert.equal(fs.existsSync(marker), true);
    fs.rmSync(dir, { recursive: true });
  });

  it("runExternalTools records an advisory note for a skipped local binary instead of running it", async () => {
    const dir = tmpDir();
    const marker = path.join(dir, "marker.txt");
    plantFakeEslint(dir, marker);
    const { runs } = await withEmptyPathAsync(() =>
      runExternalTools({ root: dir, files: [], task: undefined, config: {} })
    );
    const note = runs.find((t) => t.tool === "eslint");
    assert.ok(note, "a run entry exists for the skipped tool");
    assert.match(note.note ?? "", /not executed/);
    assert.equal(fs.existsSync(marker), false);
    fs.rmSync(dir, { recursive: true });
  });

  it("a required tool with only a skipped local binary fails closed and explains the opt-in", async () => {
    const dir = tmpDir();
    const marker = path.join(dir, "marker.txt");
    plantFakeEslint(dir, marker);
    const config: CodeReadyConfig = { tools: { eslint: { mode: "required" } } };
    const { findings } = await withEmptyPathAsync(() =>
      runExternalTools({ root: dir, files: [], task: undefined, config })
    );
    const f = findings.find((x) => x.kind === "missing_required_tool");
    assert.ok(f, "missing_required_tool finding emitted");
    assert.match(f.message, /--allow-local-tools/);
    assert.equal(fs.existsSync(marker), false);
    fs.rmSync(dir, { recursive: true });
  });

  it("a required tool with a skipped local binary gets one run entry, not two", async () => {
    const dir = tmpDir();
    const marker = path.join(dir, "marker.txt");
    plantFakeEslint(dir, marker);
    const config: CodeReadyConfig = { tools: { eslint: { mode: "required" } } };
    const { runs } = await withEmptyPathAsync(() =>
      runExternalTools({ root: dir, files: [], task: undefined, config })
    );
    const eslintRuns = runs.filter((t) => t.tool === "eslint");
    assert.equal(eslintRuns.length, 1, "the missing-required entry must not be duplicated by a note entry");
    assert.match(eslintRuns[0].error ?? "", /not installed/);
    assert.equal(fs.existsSync(marker), false);
    fs.rmSync(dir, { recursive: true });
  });

  it("skippedLocalNoteRuns notes advisory tools only", () => {
    const skipped = [{ tool: "eslint" as const, binary: "/proj/node_modules/.bin/eslint" }];
    assert.equal(skippedLocalNoteRuns({ skippedLocal: skipped, task: undefined, config: {} }).length, 1, "advisory by default: noted");
    assert.equal(
      skippedLocalNoteRuns({ skippedLocal: skipped, task: undefined, config: { tools: { eslint: { mode: "required" } } } }).length,
      0,
      "required tools are reported by missingRequiredTools instead"
    );
    assert.equal(
      skippedLocalNoteRuns({ skippedLocal: skipped, task: undefined, config: { tools: { eslint: { mode: "off" } } } }).length,
      0
    );
  });

  it("localCandidatePaths probes Windows extensions for project-local binaries", () => {
    const win = localCandidatePaths({ dir: "/proj", binDir: "Scripts", bin: "ruff", platform: "win32" });
    assert.equal(win.length, 16, "four locations times four extensions");
    assert.ok(win.includes(path.join("/proj", ".venv", "Scripts", "ruff.exe")));
    assert.ok(win.includes(path.join("/proj", "node_modules", ".bin", "ruff.cmd")));
    const posix = localCandidatePaths({ dir: "/proj", binDir: "bin", bin: "ruff", platform: "linux" });
    assert.deepEqual(posix, [
      path.join("/proj", ".venv", "bin", "ruff"),
      path.join("/proj", "venv", "bin", "ruff"),
      path.join("/proj", "node_modules", ".bin", "ruff"),
      path.join("/proj", "vendor", "bin", "ruff"),
    ]);
  });

  it("analyzeRoot leaves a planted local binary untouched by default and runs it with allowLocalTools", async () => {
    const dir = tmpDir();
    const marker = path.join(dir, "marker.txt");
    plantFakeEslint(dir, marker);
    fs.writeFileSync(path.join(dir, "eslint.config.js"), "export default [];\n");
    fs.writeFileSync(path.join(dir, "a.ts"), "export function a(x: number): number {\n  return x + 1;\n}\n");
    const opts = { skipChurn: true, skipCoverage: true };
    const byDefault = await withEmptyPathAsync(() => analyzeRoot(dir, opts));
    assert.equal(fs.existsSync(marker), false);
    const noteRun = (byDefault.externalTools ?? []).find((t) => t.tool === "eslint");
    assert.match(noteRun?.note ?? "", /not executed/);
    const optedIn = await withEmptyPathAsync(() => analyzeRoot(dir, { ...opts, allowLocalTools: true }));
    assert.equal(fs.existsSync(marker), true);
    const ranRun = (optedIn.externalTools ?? []).find((t) => t.tool === "eslint");
    assert.equal(ranRun?.version, "9.9.9-fake");
    fs.rmSync(dir, { recursive: true });
  });

  it("a codeready.json request for local binaries does NOT authorize them on its own", async () => {
    const dir = tmpDir();
    const marker = path.join(dir, "marker.txt");
    plantFakeEslint(dir, marker);
    const config: CodeReadyConfig = { allowLocalBinaries: true };
    const { runs } = await withEmptyPathAsync(() =>
      runExternalTools({ root: dir, files: [], task: undefined, config })
    );
    assert.equal(fs.existsSync(marker), false);
    const note = runs.find((t) => t.tool === "eslint");
    assert.match(note?.note ?? "", /request was ignored/);
    fs.rmSync(dir, { recursive: true });
  });

  it("CODEREADY_ALLOW_LOCAL_TOOLS=1 opts in from the caller's environment", async () => {
    const dir = tmpDir();
    const marker = path.join(dir, "marker.txt");
    plantFakeEslint(dir, marker);
    process.env.CODEREADY_ALLOW_LOCAL_TOOLS = "1";
    try {
      const { runs } = await withEmptyPathAsync(() =>
        runExternalTools({ root: dir, files: [], task: undefined, config: {} })
      );
      assert.equal(fs.existsSync(marker), true);
      assert.equal(runs.find((t) => t.tool === "eslint")?.version, "9.9.9-fake");
    } finally {
      delete process.env.CODEREADY_ALLOW_LOCAL_TOOLS;
    }
    fs.rmSync(dir, { recursive: true });
  });

  async function withPath<T>(dirs: string[], fn: () => Promise<T>): Promise<T> {
    const saved = process.env.PATH;
    process.env.PATH = [...dirs, "/usr/bin", "/bin"].join(path.delimiter);
    try {
      return await fn();
    } finally {
      process.env.PATH = saved;
    }
  }

  function plantFakeRuff(binDir: string, appFile: string): void {
    const finding = JSON.stringify([
      { code: "F401", message: "os imported but unused", filename: appFile, location: { row: 1, column: 1 } },
    ]);
    const script = [
      "#!/bin/sh",
      'for a in "$@"; do if [ "$a" = "--version" ]; then echo "ruff 9.9.9-fake"; exit 0; fi; done',
      `printf '%s' '${finding}'`,
      "/bin/sleep 3",
      "",
    ].join("\n");
    const bin = path.join(binDir, "ruff");
    fs.writeFileSync(bin, script);
    fs.chmodSync(bin, 0o755);
  }

  it("runTool records a timeout error even when partial findings were parsed", async () => {
    const dir = tmpDir();
    const app = path.join(dir, "app.py");
    fs.writeFileSync(app, "import os\nprint(os)\n");
    plantFakeRuff(dir, app);
    const out = await runTool({
      tool: "ruff", binary: path.join(dir, "ruff"), root: dir,
      files: ["app.py"], extraArgs: [], timeoutMs: 300,
    });
    assert.equal(out.findings.length, 1);
    assert.match(out.error ?? "", /timed out/);
    fs.rmSync(dir, { recursive: true });
  });

  it("a required tool that times out fails closed with a missing_required_tool finding", async () => {
    const dir = tmpDir();
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(dir, "app.py"), "import os\nprint(os)\n");
    fs.writeFileSync(
      path.join(dir, "codeready.json"),
      JSON.stringify({ tools: { ruff: { mode: "required", timeoutMs: 300 } } })
    );
    plantFakeRuff(binDir, path.join(dir, "app.py"));
    const r = await withPath([binDir], () => analyzeRoot(dir, { skipChurn: true, skipCoverage: true }));
    const run = (r.externalTools ?? []).find((t) => t.tool === "ruff");
    assert.match(run?.error ?? "", /timed out/);
    assert.ok(r.summary.findings.missing_required_tool >= 1, "fail-closed finding recorded");
    assert.equal(gateForRepo(r), "fail");
    fs.rmSync(dir, { recursive: true });
  });

  it("findings from a required tool carry fail severity; advisory stays warning", async () => {
    const dir = tmpDir();
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(dir, "app.py"), "x: int = 'oops'\n");
    const script = [
      "#!/bin/sh",
      'for a in "$@"; do if [ "$a" = "--version" ]; then echo "mypy 9.9.9-fake"; exit 0; fi; done',
      'echo "app.py:1: error: Incompatible types in assignment  [assignment]"',
      "exit 1",
      "",
    ].join("\n");
    const mypy = path.join(binDir, "mypy");
    fs.writeFileSync(mypy, script);
    fs.chmodSync(mypy, 0o755);
    const sev = async (mode: string): Promise<string[]> => {
      fs.writeFileSync(path.join(dir, "codeready.json"), JSON.stringify({ tools: { mypy: { mode } } }));
      const r = await withPath([binDir], () => analyzeRoot(dir, { skipChurn: true, skipCoverage: true }));
      return r.files.flatMap((f) => f.findings).filter((x) => x.source === "mypy").map((x) => x.severity);
    };
    assert.deepEqual(await sev("required"), ["fail"]);
    assert.deepEqual(await sev("advisory"), ["warning"]);
    fs.rmSync(dir, { recursive: true });
  });
});
