// Regression tests for the v0.4.0 release-review fixes: pre-commit config
// generation, anti-bypass HEAD comparison, config strictness at every
// entry point, MCP gate parity and protocol negotiation, the
// hooks.commands caller opt-in, CLI usage completeness, the generated CI
// pin, and npm keywords. Everything runs through the real CLI / MCP entry
// points in real git repositories, like the v0.3/v0.4 suites.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const CLI_JS = path.join(__dirname, "..", "src", "cli.js");
const MCP_JS = path.join(__dirname, "..", "src", "mcp.js");
const REPO_ROOT = path.join(__dirname, "..", "..");
const SYS_PATH = "/usr/bin:/bin";
const CLEAN_PY = "def add(a, b):\n    return a + b\n";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

function repo(prefix = "cr-fix-"): string {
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

interface Run {
  code: number;
  out: string;
  err: string;
}

function cli(args: string[], cwd: string, opts?: { input?: string; env?: Record<string, string> }): Run {
  const r = spawnSync(process.execPath, [CLI_JS, ...args], {
    cwd,
    encoding: "utf8",
    input: opts?.input,
    env: opts?.env ? { ...process.env, ...opts.env } : process.env,
  });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function hook(dir: string, env?: Record<string, string>): Run {
  return cli(["hook", "claude", dir], dir, { input: "{}", env: { PATH: SYS_PATH, ...env } });
}

/** Parse YAML with the real parser (python3 + PyYAML); null when that toolchain is unavailable. */
function parseYaml(text: string): any {
  const script = "import sys, json, yaml\nsys.stdout.write(json.dumps(yaml.safe_load(sys.stdin.read())))";
  const r = spawnSync("python3", ["-c", script], { input: text, encoding: "utf8" });
  if (r.status !== 0) return null;
  return JSON.parse(r.stdout);
}

describe("pre-commit generation", () => {
  it("fresh init emits a complete config that parses as a repos map", (t) => {
    const dir = repo("cr-fix-pc-fresh-");
    const r = cli(["init", dir, "--pre-commit"], dir);
    assert.equal(r.code, 0, r.out + r.err);
    const text = fs.readFileSync(path.join(dir, ".pre-commit-config.yaml"), "utf8");
    assert.match(text, /^repos:/);
    const parsed = parseYaml(text);
    if (parsed === null) return t.skip("python3 + PyYAML unavailable for the real YAML parse");
    assert.ok(Array.isArray(parsed.repos), "top level is a map with a repos list");
    const local = parsed.repos.find((e: any) => e.repo === "local");
    assert.ok(local, "local repo entry present");
    assert.equal(local.hooks[0].id, "codeready");
    assert.equal(local.hooks[0].language, "system");
    assert.match(local.hooks[0].entry, /hook pre-commit/);
  });

  it("merge into an existing valid config keeps both repos and still parses", (t) => {
    const dir = repo("cr-fix-pc-merge-");
    write(dir, ".pre-commit-config.yaml",
      "repos:\n  - repo: https://github.com/pre-commit/pre-commit-hooks\n    rev: v4.6.0\n    hooks:\n      - id: trailing-whitespace\n");
    const r = cli(["init", dir, "--pre-commit"], dir);
    assert.equal(r.code, 0, r.out + r.err);
    const parsed = parseYaml(fs.readFileSync(path.join(dir, ".pre-commit-config.yaml"), "utf8"));
    if (parsed === null) return t.skip("python3 + PyYAML unavailable for the real YAML parse");
    assert.equal(parsed.repos.length, 2);
    assert.equal(parsed.repos[0].hooks[0].id, "trailing-whitespace");
    assert.equal(parsed.repos[1].repo, "local");
    assert.equal(parsed.repos[1].hooks[0].id, "codeready");
  });

  it("merge matches a deeper repo-item indent", (t) => {
    const dir = repo("cr-fix-pc-indent-");
    write(dir, ".pre-commit-config.yaml",
      "repos:\n    - repo: https://example.com/hooks\n      rev: v1\n      hooks:\n        - id: other\n");
    const r = cli(["init", dir, "--pre-commit"], dir);
    assert.equal(r.code, 0, r.out + r.err);
    const parsed = parseYaml(fs.readFileSync(path.join(dir, ".pre-commit-config.yaml"), "utf8"));
    if (parsed === null) return t.skip("python3 + PyYAML unavailable for the real YAML parse");
    assert.equal(parsed.repos.length, 2);
    assert.equal(parsed.repos[1].hooks[0].id, "codeready");
  });

  it("second init is a no-op and an unappendable config is refused untouched", () => {
    const dir = repo("cr-fix-pc-idem-");
    cli(["init", dir, "--pre-commit"], dir);
    const file = path.join(dir, ".pre-commit-config.yaml");
    const before = fs.readFileSync(file, "utf8");
    const again = cli(["init", dir, "--pre-commit"], dir);
    assert.equal(again.code, 0, again.out + again.err);
    assert.match(again.out, /\[skip\] pre-commit/);
    assert.equal(fs.readFileSync(file, "utf8"), before);

    const odd = repo("cr-fix-pc-refuse-");
    write(odd, ".pre-commit-config.yaml", "default_language_version:\n  python: python3\n");
    const refused = cli(["init", odd, "--pre-commit"], odd);
    assert.equal(refused.code, 2, refused.out + refused.err);
    assert.match(refused.out, /\[refuse\] pre-commit/);
    assert.equal(fs.readFileSync(path.join(odd, ".pre-commit-config.yaml"), "utf8"),
      "default_language_version:\n  python: python3\n");
  });
});

describe("anti-bypass HEAD comparison", () => {
  const NOQA_FILE = "x = 1  # noqa\n\ny = 2 + 3\n";

  function noqaRepo(): string {
    const dir = repo("cr-fix-bypass-");
    write(dir, "a.py", NOQA_FILE);
    commitAll(dir);
    return dir;
  }

  it("a pre-existing suppression does not block an unrelated change, but is still reported", () => {
    const dir = noqaRepo();
    write(dir, "a.py", "x = 1  # noqa\n\ny = 2+3\n");
    const r = hook(dir);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), "", "no block decision for inherited debt");
    const audit = cli(["audit", dir, "--changed", "--no-external", "--json"], dir);
    assert.equal(audit.code, 0, audit.out + audit.err);
    const result = JSON.parse(audit.out);
    const suppression = result.files
      .flatMap((f: any) => f.findings)
      .find((f: any) => f.kind === "suppression");
    assert.ok(suppression, "the suppression is still reported in a diff-scoped run");
    assert.equal(suppression.preExisting, true);
  });

  it("a new suppression added by the change still blocks", () => {
    const dir = noqaRepo();
    write(dir, "a.py", "x = 1  # noqa\n\nz = 3  # noqa\n\ny = 2 + 3\n");
    const r = hook(dir);
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /suppression/);
  });

  const SKIPPED_FILE =
    "import pytest\n\n\n@pytest.mark.skip(reason=\"broken\")\ndef test_one():\n    assert True\n";

  it("a pre-existing skipped test does not block an unrelated change", () => {
    const dir = repo("cr-fix-skip-old-");
    write(dir, "test_a.py", SKIPPED_FILE);
    commitAll(dir);
    write(dir, "test_a.py", SKIPPED_FILE + "\n\ndef helper():\n    return 1\n");
    const r = hook(dir);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), "");
  });

  it("a new skipped test added by the change blocks", () => {
    const dir = repo("cr-fix-skip-new-");
    write(dir, "test_a.py", "def test_one():\n    assert True\n");
    commitAll(dir);
    write(dir, "test_a.py", SKIPPED_FILE);
    const r = hook(dir);
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /skipped_test/);
  });
});

describe("config strictness", () => {
  function badConfigRepo(content: string): string {
    const dir = tmp("cr-fix-cfg-");
    write(dir, "a.py", CLEAN_PY);
    write(dir, "codeready.json", content);
    return dir;
  }

  it("a JSON syntax error in codeready.json fails the run and names the file", () => {
    const dir = badConfigRepo('{\n  "checks": { "satd": "off", },\n}\n');
    const r = cli(["audit", dir, "--no-external"], dir);
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /codeready\.json: invalid JSON/);
  });

  it("an unknown top-level key fails instead of being silently ignored", () => {
    const dir = badConfigRepo('{ "check": { "satd": "off" } }\n');
    const r = cli(["audit", dir, "--no-external"], dir);
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /"check": unknown top-level key/);
  });

  it("unknown keys in nested sections fail too", () => {
    const cases: [string, RegExp][] = [
      ['{ "complexity": { "cyclomaticWarnX": 5 } }', /complexity: unknown key "cyclomaticWarnX"/],
      ['{ "hooks": { "command": [] } }', /hooks: unknown key "command"/],
      ['{ "tools": { "ruff": { "mod": "off" } } }', /tools\.ruff: unknown key "mod"/],
      ['{ "hooks": { "commands": [{ "command": "true", "arg": [] }] } }', /hooks\.commands\[0\]: unknown key "arg"/],
    ];
    for (const [content, pattern] of cases) {
      const dir = badConfigRepo(content);
      const r = cli(["audit", dir, "--no-external"], dir);
      assert.equal(r.code, 2, `${content} -> ${r.out} ${r.err}`);
      assert.match(r.err, pattern);
    }
  });

  it("compare and record validate the config too", () => {
    const before = repo("cr-fix-cmp-b-");
    write(before, "a.py", CLEAN_PY);
    commitAll(before);
    const after = badConfigRepo('{ "check": {} }\n');
    const cmp = cli(["compare", before, after, "--task", "bugfix"], before);
    assert.equal(cmp.code, 2, cmp.out + cmp.err);
    assert.match(cmp.err, /unknown top-level key/);
    const rec = cli(["record", after], after);
    assert.equal(rec.code, 2, rec.out + rec.err);
    assert.match(rec.err, /unknown top-level key/);
  });

  it("the documented config surface still validates clean", () => {
    const dir = tmp("cr-fix-cfg-ok-");
    write(dir, "a.py", CLEAN_PY);
    writeConfig(dir, {
      checks: { satd: "info", skipped_test: "fail" },
      complexity: { cyclomaticFail: 20 },
      readiness: { warnBelow: 85 },
      satdAllow: "TODO\\(JIRA-\\d+\\)",
      exclude: { stub: ["fixtures/**"] },
      customTools: [{ id: "mycheck", command: "mycheck", format: { type: "json" }, mode: "advisory" }],
      hooks: { external: { tsc: true }, commands: [{ command: "make", args: ["check-fast"] }] },
    });
    const r = cli(["audit", dir, "--no-external"], dir);
    assert.notEqual(r.code, 2, r.out + r.err);
  });
});

function writeConfig(dir: string, config: unknown): void {
  write(dir, "codeready.json", JSON.stringify(config, null, 2) + "\n");
}

function mcpSession(lines: unknown[]): any[] {
  const input = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  const res = spawnSync(process.execPath, [MCP_JS], { input, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim().split("\n").map((l) => JSON.parse(l));
}

describe("MCP gate parity and protocol negotiation", () => {
  const TODO_PY = "def f():\n    # TODO: later\n    return 1\n";

  it("audit honors readiness.warnBelow from config instead of a hardcoded 90", () => {
    const dir = tmp("cr-fix-mcp-warn-");
    write(dir, "a.py", TODO_PY);
    writeConfig(dir, { readiness: { warnBelow: 99 } });
    const replies = mcpSession([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "audit", arguments: { path: dir } } },
    ]);
    const sc = replies[1].result.structuredContent;
    assert.equal(sc.readiness, 96);
    assert.equal(sc.gate, "warning", "readiness 96 warns when warnBelow is 99");
    assert.equal(sc.status, 1);
  });

  it("audit returns an error result for a malformed config", () => {
    const dir = tmp("cr-fix-mcp-cfg-");
    write(dir, "a.py", CLEAN_PY);
    write(dir, "codeready.json", '{ "check": {} }\n');
    const replies = mcpSession([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "audit", arguments: { path: dir } } },
    ]);
    assert.equal(replies[1].result.isError, true);
    assert.match(replies[1].result.content[0].text, /unknown top-level key/);
  });

  it("a 2025-06-18 client gets outputSchema and structuredContent", () => {
    const dir = tmp("cr-fix-mcp-new-");
    write(dir, "a.py", CLEAN_PY);
    const replies = mcpSession([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "audit", arguments: { path: dir } } },
    ]);
    assert.equal(replies[0].result.protocolVersion, "2025-06-18");
    const analyze = replies[1].result.tools.find((t: any) => t.name === "analyze");
    assert.ok(analyze.outputSchema, "outputSchema advertised at 2025-06-18");
    assert.ok(replies[2].result.structuredContent, "structuredContent returned at 2025-06-18");
  });

  it("a 2024-11-05 client gets neither outputSchema nor structuredContent", () => {
    const dir = tmp("cr-fix-mcp-old-");
    write(dir, "a.py", CLEAN_PY);
    const replies = mcpSession([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "audit", arguments: { path: dir } } },
    ]);
    assert.equal(replies[0].result.protocolVersion, "2024-11-05");
    for (const tool of replies[1].result.tools) {
      assert.equal(tool.outputSchema, undefined, `${tool.name} must not advertise outputSchema at 2024-11-05`);
    }
    assert.equal(replies[2].result.structuredContent, undefined);
    assert.match(replies[2].result.content[0].text, /readiness/);
  });

  it("an unknown requested version negotiates down to the newest supported", () => {
    const replies = mcpSession([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2099-01-01" } },
    ]);
    assert.equal(replies[0].result.protocolVersion, "2025-06-18");
  });
});

describe("hooks.commands caller opt-in", () => {
  function commandRepo(command: string, args: string[] = []): string {
    const dir = repo("cr-fix-hookcmd-");
    write(dir, "a.py", CLEAN_PY);
    commitAll(dir);
    writeConfig(dir, { hooks: { commands: [{ command, args }] } });
    write(dir, "a.py", CLEAN_PY + "\ndef sub(a, b):\n    return a - b\n");
    return dir;
  }

  it("without the opt-in a configured command is never executed and the skip is noted", () => {
    const dir = commandRepo("touch", ["ran.txt"]);
    const r = hook(dir);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), "", "no block from a command that never ran");
    assert.equal(fs.existsSync(path.join(dir, "ran.txt")), false, "the command did not execute");
    assert.match(r.err, /hooks\.commands .* skipped/);
    assert.match(r.err, /CODEREADY_ALLOW_HOOK_COMMANDS=1/);
  });

  it("with the opt-in the command executes and a failure blocks", () => {
    const dir = commandRepo("touch", ["ran.txt"]);
    const ok = hook(dir, { CODEREADY_ALLOW_HOOK_COMMANDS: "1" });
    assert.equal(ok.code, 0, ok.err);
    assert.equal(fs.existsSync(path.join(dir, "ran.txt")), true, "the command executed under the opt-in");
    const failing = repo("cr-fix-hookcmd-fail-");
    write(failing, "a.py", CLEAN_PY);
    commitAll(failing);
    writeConfig(failing, { hooks: { commands: [{ command: "false" }] } });
    write(failing, "a.py", CLEAN_PY + "\ndef sub(a, b):\n    return a - b\n");
    const blocked = hook(failing, { CODEREADY_ALLOW_HOOK_COMMANDS: "1" });
    const decision = JSON.parse(blocked.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /hook commands failed/);
  });

  it("the skip note rides along when the gate itself blocks", () => {
    const dir = commandRepo("false");
    write(dir, "a.py", "def unfinished():\n    pass\n");
    const r = hook(dir);
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /stub/);
    assert.match(decision.reason, /skipped/);
  });
});

describe("usage, generated CI pin, and package metadata", () => {
  it("CLI usage lists --allow-custom-tools", () => {
    const r = cli(["--help"], REPO_ROOT);
    assert.equal(r.code, 0);
    assert.match(r.out, /--allow-custom-tools/);
    assert.match(r.out, /--allow-local-tools/);
  });

  it("the generated CI workflow clones this version's release tag, not unpinned main", () => {
    const dir = repo("cr-fix-ci-");
    const r = cli(["init", dir, "--ci"], dir);
    assert.equal(r.code, 0, r.out + r.err);
    const workflow = fs.readFileSync(path.join(dir, ".github", "workflows", "codeready.yml"), "utf8");
    const version = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;
    assert.match(workflow, new RegExp(`git clone --depth 1 --branch v${version.replace(/\./g, "\\.")} `));
    assert.doesNotMatch(workflow, /git clone --depth 1 https:/);
  });

  it("package keywords carry the discovery terms", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    for (const term of ["code-quality", "metrics", "complexity", "static-analysis", "cli",
      "mcp", "mcp-server", "claude-code", "codex", "cursor", "ai-agents", "stop-hook",
      "tree-sitter", "quality-gate"]) {
      assert.ok(pkg.keywords.includes(term), `keyword ${term} present`);
    }
  });
});
