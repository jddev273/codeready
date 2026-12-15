// Regression tests for the queued fix run (2026-12-13): the Monolog
// Level.php parse finding, and new-only gating generalized from the
// bypass kinds to stubs, SATD, empty catches, placeholder returns,
// parse failures and complexity in diff-scoped runs. Everything runs
// through the real CLI / hook entry points in real git repositories,
// mirroring the scenarios in the seven-repo spot-check report.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FIXTURES_DIR } from "./helpers";

const CLI_JS = path.join(__dirname, "..", "src", "cli.js");
const SYS_PATH = "/usr/bin:/bin";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

function repo(prefix = "cr-qfix-"): string {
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

function hook(dir: string): Run {
  return cli(["hook", "claude", dir], dir, { input: "{}", env: { PATH: SYS_PATH } });
}

function auditChangedJson(dir: string): any {
  const r = cli(["audit", dir, "--changed", "--no-external", "--json"], dir);
  assert.equal(r.code, 0, r.out + r.err);
  return JSON.parse(r.out);
}

/** A flat if-chain: cyclomatic = branches + 1, cognitive = branches. */
function complexPy(branches: number): string {
  const lines = ["def big(x):"];
  for (let i = 0; i < branches; i++) lines.push(`    if x == ${i}: return ${i}`);
  lines.push("    return -1", "");
  return lines.join("\n");
}

const STUB_PY =
  "class Base:\n" +
  "    def get(self):\n" +
  "        raise NotImplementedError\n" +
  "\n" +
  "\n" +
  "def add(a, b):\n" +
  "    return a + b\n";

// Fully unparseable in both versions (100% ERROR coverage, verified
// against the bundled grammar): a parse failure at HEAD and after the
// comment-only edit alike, so the two findings share one identity.
const GARBAGE_PY = "def f(:\n    return ]]]\nclass :\n    pass pass pass (((\n";

describe("partial parses warn, parse failures fail", () => {
  function auditDir(files: Record<string, string>): { run: Run; result: any } {
    const dir = tmp("cr-qfix-parse-");
    for (const [name, content] of Object.entries(files)) write(dir, name, content);
    const run = cli(["audit", dir, "--json", "--no-external"], dir);
    return { run, result: JSON.parse(run.out) };
  }

  function parseFindings(result: any): any[] {
    return result.files.flatMap((f: any) => f.findings).filter((f: any) => f.kind === "parse_error");
  }

  it("Monolog's Level.php (real fixture) yields a warning, not a parse failure", () => {
    const source = fs.readFileSync(path.join(FIXTURES_DIR, "Level.php"), "utf8");
    const { run, result } = auditDir({ "Level.php": source });
    const parses = parseFindings(result);
    assert.equal(parses.length, 1, "the partial parse is still surfaced");
    assert.equal(parses[0].severity, "warning");
    assert.match(parses[0].message, /part of this file did not parse/);
    assert.equal(run.code, 0, "a warning-level partial parse must not fail the audit");
    const file = result.files[0];
    assert.ok(file.functions.length >= 8, "the enum's methods were extracted");
  });

  it("a minimal enum with const declarations parses partially, not as a failure", () => {
    // Shaped like Level.php: cases and methods first, constants last —
    // the grammar gap swallows the constants, the rest of the enum parses.
    const source = [
      "<?php declare(strict_types=1);",
      "",
      "namespace Demo;",
      "",
      "enum Level: int",
      "{",
      "    case Debug = 100;",
      "",
      "    case Info = 200;",
      "",
      "    case Notice = 250;",
      "",
      "    case Warning = 300;",
      "",
      "    case Error = 400;",
      "",
      "    public function label(): string",
      "    {",
      "        return $this->name;",
      "    }",
      "",
      "    public function isHigherThan(self $other): bool",
      "    {",
      "        return $this->value >= $other->value;",
      "    }",
      "",
      "    public const VALUES = [",
      "        100,",
      "        200,",
      "        250,",
      "        300,",
      "        400,",
      "    ];",
      "",
      "    public const NAMES = [",
      "        'DEBUG',",
      "        'INFO',",
      "        'NOTICE',",
      "        'WARNING',",
      "        'ERROR',",
      "    ];",
      "}",
      "",
    ].join("\n");
    const { run, result } = auditDir({ "Level.php": source });
    const parses = parseFindings(result);
    assert.equal(parses.length, 1);
    assert.equal(parses[0].severity, "warning");
    assert.equal(run.code, 0);
    assert.ok(result.files[0].functions.length >= 2, "the enum's methods were extracted");
  });

  it("a file that does not parse at all still fails", () => {
    const { run, result } = auditDir({ "broken.php": "<?php this is not php {{{ ;;; ]]]\n" });
    const parses = parseFindings(result);
    assert.equal(parses.length, 1);
    assert.equal(parses[0].severity, "fail");
    assert.equal(run.code, 2);
  });
});

describe("new-only gating — completeness findings", () => {
  it("scenario 1: a comment-only edit passes a file holding a pre-existing stub, which is still reported", () => {
    const dir = repo("cr-qfix-stub-old-");
    write(dir, "base.py", STUB_PY);
    commitAll(dir);
    write(dir, "base.py", "# a comment\n" + STUB_PY);
    const h = hook(dir);
    assert.equal(h.code, 0, h.err);
    assert.equal(h.out.trim(), "", "no block decision for inherited debt");
    const result = auditChangedJson(dir);
    const stub = result.files
      .flatMap((f: any) => f.findings)
      .find((f: any) => f.kind === "stub");
    assert.ok(stub, "the stub is still reported in a diff-scoped run");
    assert.equal(stub.preExisting, true);
    // The full-tree audit is unchanged: the same tree still fails it.
    assert.equal(cli(["audit", dir, "--no-external"], dir).code, 2);
  });

  it("scenario 3: a newly added stub blocks the hook and fails audit --changed", () => {
    const dir = repo("cr-qfix-stub-new-");
    write(dir, "a.py", "def add(a, b):\n    return a + b\n");
    commitAll(dir);
    write(dir, "a.py", "def add(a, b):\n    return a + b\n\n\ndef later(x):\n    pass\n");
    const h = hook(dir);
    const decision = JSON.parse(h.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /stub/);
    assert.equal(cli(["audit", dir, "--changed", "--no-external"], dir).code, 2);
  });

  it("scenario 3 (staged): a newly staged stub fails audit --staged", () => {
    const dir = repo("cr-qfix-stub-staged-");
    write(dir, "a.py", "def add(a, b):\n    return a + b\n");
    commitAll(dir);
    write(dir, "a.py", "def add(a, b):\n    return a + b\n\n\ndef later(x):\n    pass\n");
    git(dir, ["add", "a.py"]);
    assert.equal(cli(["audit", dir, "--staged", "--no-external"], dir).code, 2);
  });

  it("a pre-existing empty catch and SATD marker do not gate a comment-only edit either", () => {
    const dir = repo("cr-qfix-mixed-old-");
    const source =
      "# TODO: revisit this later\n" +
      "def f(path):\n" +
      "    try:\n" +
      "        return open(path).read()\n" +
      "    except OSError:\n" +
      "        pass\n";
    write(dir, "f.py", source);
    commitAll(dir);
    write(dir, "f.py", "# header comment\n" + source);
    const h = hook(dir);
    assert.equal(h.code, 0, h.err);
    assert.equal(h.out.trim(), "");
    const result = auditChangedJson(dir);
    const marked = result.files
      .flatMap((f: any) => f.findings)
      .filter((f: any) => f.kind === "satd" || f.kind === "empty_catch");
    assert.equal(marked.length, 2, "both inherited findings are still reported");
    assert.ok(marked.every((f: any) => f.preExisting === true));
  });
});

describe("new-only gating — complexity", () => {
  it("scenario 2: pre-existing over-threshold complexity does not gate a comment-only edit", () => {
    const dir = repo("cr-qfix-cc-old-");
    write(dir, "big.py", complexPy(17)); // cyclomatic 18, cognitive 17 at HEAD
    commitAll(dir);
    write(dir, "big.py", "# a comment\n" + complexPy(17));
    const h = hook(dir);
    assert.equal(h.code, 0, h.err);
    assert.equal(h.out.trim(), "", "inherited complexity must not block an unrelated edit");
    assert.equal(cli(["audit", dir, "--changed", "--no-external"], dir).code, 0);
  });

  it("scenario 4: an edit pushing a function over the fail threshold blocks", () => {
    const dir = repo("cr-qfix-cc-cross-");
    write(dir, "big.py", complexPy(13)); // cyclomatic 14 at HEAD: warning level
    commitAll(dir);
    write(dir, "big.py", complexPy(16)); // cyclomatic 17: crossed the fail threshold by growing
    const h = hook(dir);
    const decision = JSON.parse(h.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /big/);
  });

  it("scenario 5: raising an already-over-threshold function further blocks (worsened)", () => {
    const dir = repo("cr-qfix-cc-worse-");
    write(dir, "big.py", complexPy(17)); // cyclomatic 18 at HEAD: already failing
    commitAll(dir);
    write(dir, "big.py", complexPy(19)); // cyclomatic 20: worse
    const h = hook(dir);
    const decision = JSON.parse(h.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /big/);
  });

  it("lowering an over-threshold function does not gate, even though it is still over", () => {
    const dir = repo("cr-qfix-cc-better-");
    write(dir, "big.py", complexPy(19));
    commitAll(dir);
    write(dir, "big.py", complexPy(17)); // still over the fail threshold, but improved
    const h = hook(dir);
    assert.equal(h.code, 0, h.err);
    assert.equal(h.out.trim(), "");
  });
});

describe("new-only gating — parse failures", () => {
  it("scenario 6a: a pre-existing parse failure does not gate a comment-only edit", () => {
    const dir = repo("cr-qfix-parse-old-");
    write(dir, "broken.py", GARBAGE_PY);
    commitAll(dir);
    write(dir, "broken.py", "# a comment\n" + GARBAGE_PY);
    const h = hook(dir);
    assert.equal(h.code, 0, h.err);
    assert.equal(h.out.trim(), "");
    const result = auditChangedJson(dir);
    const parse = result.files
      .flatMap((f: any) => f.findings)
      .find((f: any) => f.kind === "parse_error");
    assert.ok(parse, "the parse failure is still reported");
    assert.equal(parse.preExisting, true);
  });

  it("blocks a localized syntax error in a previously clean file, including staged bytes", () => {
    const dir = repo();
    const clean = "def total(value):\n    result = value * 2\n    return result\n";
    write(dir, "a.py", clean);
    commitAll(dir);
    write(dir, "a.py", clean.replace("return result", "return result +"));
    const changed = cli(["audit", dir, "--changed", "--no-external"], dir);
    assert.equal(changed.code, 2);
    assert.match(changed.out, /new parse error in a file that parsed cleanly at HEAD/);
    assert.equal(JSON.parse(hook(dir).out).decision, "block");
    git(dir, ["add", "a.py"]);
    write(dir, "a.py", clean);
    assert.equal(cli(["audit", dir, "--staged", "--no-external"], dir).code, 2);
  });

  it("scenario 6b: a parse failure introduced by the change gates", () => {
    const dir = repo("cr-qfix-parse-new-");
    write(dir, "a.py", "def add(a, b):\n    return a + b\n");
    commitAll(dir);
    write(dir, "a.py", GARBAGE_PY);
    const h = hook(dir);
    const decision = JSON.parse(h.out);
    assert.equal(decision.decision, "block");
    assert.equal(cli(["audit", dir, "--changed", "--no-external"], dir).code, 2);
  });
});

describe("new-only gating — the baselined workflow still behaves", () => {
  it("scenario 7: with a baseline recorded, a comment-only edit passes and a new stub blocks", () => {
    const dir = repo("cr-qfix-baseline-");
    write(dir, "base.py", STUB_PY);
    commitAll(dir);
    const base = cli(["baseline", dir, "--no-external"], dir, { env: { PATH: SYS_PATH } });
    assert.equal(base.code, 0, base.out + base.err);
    assert.ok(fs.existsSync(path.join(dir, ".codeready-baseline.json")));
    write(dir, "base.py", "# a comment\n" + STUB_PY);
    const pass = hook(dir);
    assert.equal(pass.code, 0, pass.err);
    assert.equal(pass.out.trim(), "", "baselined debt must not block an unrelated edit");
    write(dir, "base.py", "# a comment\n" + STUB_PY + "\n\ndef later(x):\n    pass\n");
    const blocked = hook(dir);
    const decision = JSON.parse(blocked.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /stub/);
  });
});
