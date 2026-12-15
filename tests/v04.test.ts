// v0.4.0 integration tests: hook external tools, anti-bypass findings,
// the codeready.json config surface, custom CLI tools, and hook commands.
// Like the v0.3 suite, everything runs through the real CLI entry point —
// hooks are executed with real payloads, fake tools are real executables
// on a controlled PATH, and exit codes are asserted, not just output.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const CLI_JS = path.join(__dirname, "..", "src", "cli.js");
const CLEAN_PY = '"""Module."""\n\n\ndef add(a, b):\n    """Add."""\n    return a + b\n';
const CLEAN_TS = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
const SYS_PATH = "/usr/bin:/bin";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

function repo(prefix = "cr-v04-"): string {
  const dir = tmp(prefix);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  return dir;
}

function commitAll(dir: string, message = "initial"): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
}

function write(dir: string, name: string, content: string): void {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function writeConfig(dir: string, config: unknown): void {
  write(dir, "codeready.json", JSON.stringify(config, null, 2) + "\n");
}

interface Run {
  code: number;
  out: string;
  err: string;
}

interface CliCall {
  args: string[];
  cwd: string;
  input?: string;
  env?: Record<string, string>;
}

function cli(call: CliCall): Run {
  const r = spawnSync(process.execPath, [CLI_JS, ...call.args], {
    cwd: call.cwd,
    encoding: "utf8",
    input: call.input,
    env: call.env ? { ...process.env, ...call.env } : process.env,
  });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function hook(dir: string, env?: Record<string, string>): Run {
  return cli({ args: ["hook", "claude", dir], cwd: dir, input: JSON.stringify({ stop_hook_active: false }), env });
}

function analyzeJson(dir: string, extra: string[] = [], env?: Record<string, string>): any {
  const r = cli({ args: ["analyze", dir, "--json", ...extra], cwd: dir, env });
  assert.equal(r.code !== -1, true, r.err);
  return JSON.parse(r.out);
}

function findingsOf(result: any, file: string, kinds: string[]): any[] {
  const fr = result.files.find((f: any) => f.file === file);
  assert.ok(fr, `${file} analyzed`);
  return fr.findings.filter((f: any) => kinds.includes(f.kind));
}

/** A directory of fake tool executables; returns the dir and the shared invocation log path. */
function fakeBin(scripts: Record<string, string>): { binDir: string; log: string } {
  const binDir = tmp("cr-fakebin-");
  const log = path.join(binDir, "invocations.log");
  for (const [name, body] of Object.entries(scripts)) {
    const file = path.join(binDir, name);
    fs.writeFileSync(file, body.replaceAll("__LOG__", log) + "\n");
    fs.chmodSync(file, 0o755);
  }
  return { binDir, log };
}

const FAKE_RUFF = [
  "#!/bin/sh",
  'for a in "$@"; do if [ "$a" = "--version" ]; then echo "ruff 9.9.9-fake"; exit 0; fi; done',
  'echo "ruff: $@" >> "__LOG__"',
  'last=""; for a in "$@"; do last="$a"; done',
  'printf \'[{"filename":"%s","code":"E999","message":"fake ruff boom","location":{"row":1,"column":1}}]\\n\' "$last"',
].join("\n");

function fakeTsc(file: string): string {
  return [
    "#!/bin/sh",
    'for a in "$@"; do if [ "$a" = "--version" ]; then echo "Version 9.9.9-fake"; exit 0; fi; done',
    'echo "tsc: $@" >> "__LOG__"',
    `printf '${file}(1,1): error TS9999: fake tsc boom\\n'`,
  ].join("\n");
}

describe("hook external tools", () => {
  it("skips even version probes for disabled, unrelated and project-only tools", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN_PY);
    writeConfig(dir, { tools: { ruff: { mode: "off" } } });
    const probe = '#!/bin/sh\necho "$0 $@" >> "__LOG__"';
    const { binDir, log } = fakeBin({ ruff: probe, eslint: probe, mypy: probe });
    const result = hook(dir, { PATH: `${binDir}:${SYS_PATH}` });
    assert.equal(result.code, 0, result.err);
    assert.equal(result.out.trim(), "");
    assert.equal(fs.existsSync(log), false);
  });

  it("runs the fast file-scoped tool on changed files and blocks on its findings", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN_PY);
    commitAll(dir);
    writeConfig(dir, { tools: { ruff: { mode: "required" } } });
    write(dir, "a.py", CLEAN_PY + "\n\ndef sub(a, b):\n    \"\"\"Subtract.\"\"\"\n    return a - b\n");
    const { binDir, log } = fakeBin({ ruff: FAKE_RUFF });
    const r = hook(dir, { PATH: `${binDir}:${SYS_PATH}` });
    assert.equal(r.code, 0, r.err);
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /ruff/);
    assert.match(decision.reason, /fake ruff boom/);
    const invocations = fs.readFileSync(log, "utf8");
    assert.match(invocations, /ruff: check .*a\.py/, "the fake ruff was run on the changed file");
  });

  it("blocks on an advisory tool's fail-severity diagnostic, not on its warnings", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN_PY);
    commitAll(dir);
    write(dir, "a.py", CLEAN_PY + "\n\ndef sub(a, b):\n    \"\"\"Subtract.\"\"\"\n    return a - b\n");
    // FAKE_RUFF emits E999 (fail severity); ruff's default mode is advisory.
    const { binDir } = fakeBin({ ruff: FAKE_RUFF });
    const blocked = hook(dir, { PATH: `${binDir}:${SYS_PATH}` });
    assert.equal(JSON.parse(blocked.out).decision, "block");
    // The same tool emitting a warning-level code (F401) does not block.
    const warnBin = fakeBin({ ruff: FAKE_RUFF.replace("E999", "F401") });
    const passed = hook(dir, { PATH: `${warnBin.binDir}:${SYS_PATH}` });
    assert.equal(passed.out.trim(), "", "warning-level diagnostics never block a turn on their own");
  });

  it("passes a clean change when no fast tool is installed", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN_PY);
    commitAll(dir);
    write(dir, "a.py", CLEAN_PY + "\n\ndef sub(a, b):\n    \"\"\"Subtract.\"\"\"\n    return a - b\n");
    const emptyBin = tmp("cr-emptybin-");
    const r = hook(dir, { PATH: `${emptyBin}:${SYS_PATH}` });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), "", "no tool, no findings: the turn ends in silence");
  });

  it("keeps project-scoped tools out of the hook by default", () => {
    const dir = repo();
    write(dir, "a.ts", CLEAN_TS);
    commitAll(dir);
    writeConfig(dir, { tools: { tsc: { mode: "required" } } });
    write(dir, "a.ts", CLEAN_TS + "\nexport function sub(a: number, b: number): number {\n  return a - b;\n}\n");
    const { binDir, log } = fakeBin({ tsc: fakeTsc("a.ts") });
    const r = hook(dir, { PATH: `${binDir}:${SYS_PATH}` });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), "", "tsc is project-scoped: not a hook tool unless opted in");
    assert.equal(fs.existsSync(log), false, "the fake tsc was never executed");
  });

  it("runs a project-scoped tool in the hook when hooks.external opts it in", () => {
    const dir = repo();
    write(dir, "a.ts", CLEAN_TS);
    commitAll(dir);
    writeConfig(dir, { tools: { tsc: { mode: "required" } }, hooks: { external: { tsc: true } } });
    write(dir, "a.ts", CLEAN_TS + "\nexport function sub(a: number, b: number): number {\n  return a - b;\n}\n");
    const { binDir, log } = fakeBin({ tsc: fakeTsc("a.ts") });
    const r = hook(dir, { PATH: `${binDir}:${SYS_PATH}` });
    assert.equal(r.code, 0, r.err);
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /fake tsc boom/);
    assert.match(fs.readFileSync(log, "utf8"), /tsc: .*a\.ts/);
  });
});

describe("anti-bypass findings", () => {
  it("flags blanket suppressions as warnings and rule-naming ones as info", () => {
    const dir = tmp("cr-bypass-");
    write(dir, "a.py", [
      "# noqa",
      "# noqa: F401",
      "# type: ignore",
      "# type: ignore[attr-defined]",
      "value = 1",
      "",
    ].join("\n"));
    write(dir, "b.ts", [
      "// @ts-ignore",
      "const a = 1;",
      "// eslint-disable",
      "const b = 2;",
      "// eslint-disable-next-line no-console",
      "console.log(a, b);",
      "",
    ].join("\n"));
    const result = analyzeJson(dir, ["--no-external"]);
    const py = findingsOf(result, "a.py", ["suppression"]).map((f) => [f.line, f.severity, f.ruleId]);
    assert.deepEqual(py, [
      [1, "warning", "noqa"],
      [2, "info", "noqa:F401"],
      [3, "warning", "type: ignore"],
      [4, "info", "type: ignore:attr-defined"],
    ]);
    const ts = findingsOf(result, "b.ts", ["suppression"]).map((f) => [f.line, f.severity, f.ruleId]);
    assert.deepEqual(ts, [
      [1, "warning", "@ts-ignore"],
      [3, "warning", "eslint-disable"],
      [5, "info", "eslint-disable-next-line:no-console"],
    ]);
  });

  it("flags skipped tests in Python and TypeScript", () => {
    const dir = tmp("cr-skip-");
    write(dir, "test_a.py", [
      "import pytest",
      "",
      "",
      "@pytest.mark.skip(reason=\"broken\")",
      "def test_one():",
      "    assert True",
      "",
    ].join("\n"));
    write(dir, "a.test.ts", [
      'describe.skip("suite", () => {});',
      'it.skip("case", () => {});',
      'xit("old case", () => {});',
      "",
    ].join("\n"));
    const result = analyzeJson(dir, ["--no-external"]);
    const py = findingsOf(result, "test_a.py", ["skipped_test"]);
    assert.equal(py.length, 1);
    assert.equal(py[0].severity, "warning");
    assert.match(py[0].message, /pytest\.mark\.skip/);
    const ts = findingsOf(result, "a.test.ts", ["skipped_test"]);
    assert.equal(ts.length, 3);
    assert.ok(ts.every((f: any) => f.severity === "warning"));
  });

  it("does not fire on prose, string literals, documentation, or self-correcting markers", () => {
    const dir = tmp("cr-lookalike-");
    write(dir, "a.py", [
      "# This comment explains why the old noqa marker was removed last week.",
      "# note: a type: ignore belongs on the line it silences, not here.",
      'value = "noqa"',
      'other = "# eslint-disable"',
      "import pytest",
      "",
      "",
      "@pytest.mark.xfail(reason=\"known bug\")",
      "def test_x():",
      "    assert True",
      "",
      "",
      "@pytest.mark.parametrize(\"n\", [1, 2])",
      "def test_p(n):",
      "    assert n > 0",
      "",
    ].join("\n"));
    write(dir, "b.ts", [
      "// @ts-expect-error: the next line errors on purpose, and this fails the build if it stops",
      "const a: number = \"not a number\";",
      'const s = "// eslint-disable in a string literal";',
      "stream.skip(2);",
      'it("runs", () => { expect(a).toBeDefined(); });',
      "",
    ].join("\n"));
    const result = analyzeJson(dir, ["--no-external"]);
    assert.deepEqual(findingsOf(result, "a.py", ["suppression", "skipped_test"]), []);
    assert.deepEqual(findingsOf(result, "b.ts", ["suppression", "skipped_test"]), []);
  });

  it("a new suppression in the changed files blocks the hook", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN_PY);
    commitAll(dir);
    write(dir, "a.py", CLEAN_PY + "\n# noqa\nvalue = 1\n");
    const r = hook(dir);
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /suppression/);
  });
});

describe("config surface: checks, thresholds, readiness, satdAllow, exclude", () => {
  const STUB = "def unfinished():\n    pass\n";
  const TODO_FILE = "# TODO(JIRA-123): ticketed follow-up\n# TODO: unticketed follow-up\n\n\ndef add(a, b):\n    return a + b\n";

  it("checks.<kind>: off silences a kind that otherwise fails the audit", () => {
    const dir = tmp("cr-cfg-");
    write(dir, "a.py", STUB);
    assert.equal(cli({ args: ["audit", dir, "--no-external"], cwd: dir }).code, 2);
    writeConfig(dir, { checks: { stub: "off" } });
    const r = cli({ args: ["audit", dir, "--no-external"], cwd: dir });
    assert.equal(r.code, 0, r.out + r.err);
  });

  it("checks.<kind>: a severity override can raise a kind to failing", () => {
    const dir = tmp("cr-cfg-");
    write(dir, "a.py", TODO_FILE);
    assert.equal(cli({ args: ["analyze", dir, "--no-external"], cwd: dir }).code, 0);
    writeConfig(dir, { checks: { satd: "fail" } });
    const r = cli({ args: ["analyze", dir, "--no-external"], cwd: dir });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /gate: FAIL/);
  });

  it("complexity thresholds move the same function between pass, warning, and fail", () => {
    const dir = tmp("cr-cfg-");
    const chain = Array.from({ length: 11 }, (_, i) => `${i} if x == ${i}`).join(" else ");
    write(dir, "pick.py", `# Chained conditional lookup.\ndef pick(x):\n    return ${chain} else 11\n`);
    assert.equal(cli({ args: ["analyze", dir, "--no-external"], cwd: dir }).code, 1, "cc 12 warns at the default 10");
    writeConfig(dir, { complexity: { cyclomaticFail: 11 } });
    assert.equal(cli({ args: ["analyze", dir, "--no-external"], cwd: dir }).code, 2, "cc 12 fails when the fail limit drops to 11");
    writeConfig(dir, { complexity: { cyclomaticWarn: 13, cognitiveWarn: 13 } });
    assert.equal(cli({ args: ["analyze", dir, "--no-external"], cwd: dir }).code, 0, "cc 12 passes when both warn limits rise above it");
  });

  it("readiness.warnBelow turns a passing audit into a warning", () => {
    const dir = tmp("cr-cfg-");
    write(dir, "a.py", TODO_FILE);
    assert.equal(cli({ args: ["audit", dir, "--no-external"], cwd: dir }).code, 0);
    writeConfig(dir, { readiness: { warnBelow: 99 } });
    assert.equal(cli({ args: ["audit", dir, "--no-external"], cwd: dir }).code, 1);
  });

  it("satdAllow silences ticketed markers and keeps unticketed ones", () => {
    const dir = tmp("cr-cfg-");
    write(dir, "a.py", TODO_FILE);
    writeConfig(dir, { satdAllow: "TODO\\(JIRA-\\d+\\)" });
    const result = analyzeJson(dir, ["--no-external"]);
    const satd = findingsOf(result, "a.py", ["satd"]);
    assert.equal(satd.length, 1);
    assert.match(satd[0].message, /unticketed/);
  });

  it("exclude globs silence a kind only under the matching paths", () => {
    const dir = tmp("cr-cfg-");
    write(dir, "fixtures/x.py", STUB);
    write(dir, "src/y.py", STUB);
    writeConfig(dir, { exclude: { stub: ["fixtures/**"] } });
    const result = analyzeJson(dir, ["--no-external"]);
    assert.deepEqual(findingsOf(result, "fixtures/x.py", ["stub"]), []);
    assert.equal(findingsOf(result, "src/y.py", ["stub"]).length, 1);
  });
});

describe("custom CLI tools", () => {
  const JSON_TOOL = [
    "#!/bin/sh",
    'echo "mycheck: $@" >> "__LOG__"',
    'printf \'[{"file":"a.py","line":2,"message":"custom json finding","severity":"warning","ruleId":"MC001"}]\\n\'',
  ].join("\n");
  const REGEX_TOOL = [
    "#!/bin/sh",
    "printf 'a.py:1: regex format finding\\n'",
  ].join("\n");

  function customRepo(): { dir: string; binDir: string; log: string } {
    const dir = tmp("cr-custom-");
    write(dir, "a.py", CLEAN_PY);
    const { binDir, log } = fakeBin({ mycheck: JSON_TOOL, myregex: REGEX_TOOL });
    writeConfig(dir, {
      customTools: [
        { id: "mycheck", command: "mycheck", format: { type: "json" }, mode: "advisory" },
        {
          id: "myregex",
          command: "myregex",
          format: { type: "regex", pattern: "^(?<file>[^:]+):(?<line>\\d+): (?<message>.*)$" },
          mode: "advisory",
        },
      ],
    });
    return { dir, binDir, log };
  }

  it("executes declared tools under the caller's opt-in and parses both formats", () => {
    const { dir, binDir, log } = customRepo();
    const result = analyzeJson(dir, ["--allow-custom-tools"], { PATH: `${binDir}:${SYS_PATH}` });
    const ext = findingsOf(result, "a.py", ["external"]);
    const bySource = new Map(ext.map((f: any) => [f.source, f]));
    assert.equal(bySource.get("mycheck")?.ruleId, "MC001");
    assert.equal(bySource.get("mycheck")?.line, 2);
    assert.match(bySource.get("myregex")?.message ?? "", /regex format finding/);
    assert.match(fs.readFileSync(log, "utf8"), /mycheck: a\.py/, "the run's files were passed to the tool");
  });

  it("never executes a declared tool without the caller's opt-in", () => {
    const { dir, binDir, log } = customRepo();
    const result = analyzeJson(dir, [], { PATH: `${binDir}:${SYS_PATH}` });
    assert.equal(fs.existsSync(log), false, "no tool ran");
    assert.deepEqual(findingsOf(result, "a.py", ["external"]), []);
    const notes = (result.externalTools ?? []).filter((t: any) => t.tool === "mycheck" || t.tool === "myregex");
    assert.equal(notes.length, 2);
    assert.ok(notes.every((t: any) => t.version === "not executed" && /not executed/.test(t.note ?? "")));
  });

  it("executes under the env-var opt-in as well as the flag", () => {
    const { dir, binDir, log } = customRepo();
    const result = analyzeJson(dir, [], { PATH: `${binDir}:${SYS_PATH}`, CODEREADY_ALLOW_CUSTOM_TOOLS: "1" });
    assert.ok(findingsOf(result, "a.py", ["external"]).length >= 2);
    assert.equal(fs.existsSync(log), true);
  });

  it("a required custom tool that cannot run fails the gate closed", () => {
    const dir = tmp("cr-custom-");
    write(dir, "a.py", CLEAN_PY);
    writeConfig(dir, {
      customTools: [
        { id: "ghost", command: "codeready-no-such-command-xyz", format: { type: "json" }, mode: "required" },
      ],
    });
    const emptyBin = tmp("cr-emptybin-");
    const r = cli({ args: ["analyze", dir, "--allow-custom-tools"], cwd: dir, env: { PATH: `${emptyBin}:${SYS_PATH}` } });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /gate: FAIL/);
    const result = analyzeJson(dir, ["--allow-custom-tools"], { PATH: `${emptyBin}:${SYS_PATH}` });
    const missing = result.files.flatMap((f: any) => f.findings).filter((f: any) => f.kind === "missing_required_tool");
    assert.equal(missing.length, 1);
    assert.equal(missing[0].source, "ghost");
  });
});

describe("hook extra commands", () => {
  it("a failing hooks.commands entry blocks even when the gate itself passes", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN_PY);
    commitAll(dir);
    writeConfig(dir, { hooks: { commands: [{ command: "false" }] } });
    const r = hook(dir, { CODEREADY_ALLOW_HOOK_COMMANDS: "1" });
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /hook commands failed/);
    assert.match(decision.reason, /false/);
  });

  it("a passing hooks.commands entry leaves a clean turn alone", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN_PY);
    commitAll(dir);
    writeConfig(dir, { hooks: { commands: [{ command: "true" }] } });
    write(dir, "a.py", CLEAN_PY + "\n\ndef sub(a, b):\n    \"\"\"Subtract.\"\"\"\n    return a - b\n");
    const r = hook(dir, { CODEREADY_ALLOW_HOOK_COMMANDS: "1" });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), "");
  });
});
