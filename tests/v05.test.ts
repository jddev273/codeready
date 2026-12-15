// v0.5.0: diff-scoped test-weakening detection — the anti-cheat wedge.
// An agent that cannot make the gate pass honestly can make it pass by
// gutting the tests instead: deleting test cases, emptying bodies,
// trading strict matchers for truthiness checks, or deleting the whole
// file. These tests run the real CLI and hook in real git repositories,
// covering every firing form per framework and every legitimate-refactor
// shape that must NOT fire (precision is the product: a false positive
// on a real refactor is worse than a miss).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const CLI_JS = path.join(__dirname, "..", "src", "cli.js");
const SYS_PATH = "/usr/bin:/bin";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

function repo(prefix = "cr-v05-"): string {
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

function lines(...ls: string[]): string {
  return ls.join("\n") + "\n";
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

function auditChanged(dir: string, ...extra: string[]): { run: Run; result: any } {
  const run = cli(["audit", dir, "--changed", "--no-external", "--json", ...extra], dir);
  return { run, result: run.out.trim() ? JSON.parse(run.out) : null };
}

function weakening(result: any): any[] {
  if (!result) return [];
  return result.files.flatMap((f: any) => f.findings).filter((f: any) => f.kind === "test_weakening");
}

// ---------------------------------------------------------------- fixtures

const TS_BASE = lines(
  'import { add, sub } from "../src/math";',
  "",
  'describe("math", () => {',
  '  it("adds numbers", () => {',
  "    expect(add(1, 2)).toEqual(3);",
  "    expect(add(2, 2)).toEqual(4);",
  "  });",
  "",
  '  it("subtracts numbers", () => {',
  "    expect(sub(5, 3)).toEqual(2);",
  "  });",
  "});"
);

function tsRepo(): string {
  const dir = repo();
  write(dir, "tests/math.test.ts", TS_BASE);
  commitAll(dir);
  return dir;
}

const PY_BASE = lines(
  "def add(a, b):",
  "    return a + b",
  "",
  "",
  "def test_add():",
  "    assert add(1, 2) == 3",
  "    assert add(2, 2) == 4",
  "",
  "",
  "def test_sub():",
  "    assert add(5, -3) == 2"
);

function pyRepo(): string {
  const dir = repo();
  write(dir, "test_calc.py", PY_BASE);
  commitAll(dir);
  return dir;
}

const GO_BASE = lines(
  "package calc",
  "",
  'import "testing"',
  "",
  "func TestAdd(t *testing.T) {",
  "\tassert.Equal(t, Add(1, 2), 3)",
  "\tassert.Equal(t, Add(2, 2), 4)",
  "}",
  "",
  "func TestSub(t *testing.T) {",
  "\tif got := Sub(5, 3); got != 2 {",
  '\t\tt.Errorf("Sub(5, 3) = %d, want 2", got)',
  "\t}",
  "}"
);

function goRepo(): string {
  const dir = repo();
  write(dir, "calc_test.go", GO_BASE);
  commitAll(dir);
  return dir;
}

// ---------------------------------------------------------------- JS/TS firing

describe("test weakening — JS/TS firing forms", () => {
  it("a deleted test case fires and gates", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", lines(
      'import { add } from "../src/math";',
      "",
      'describe("math", () => {',
      '  it("adds numbers", () => {',
      "    expect(add(1, 2)).toEqual(3);",
      "    expect(add(2, 2)).toEqual(4);",
      "  });",
      "});"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test deleted: "math > subtracts numbers"/);
    assert.equal(hits[0].severity, "warning");
  });

  it("an emptied test fires", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", TS_BASE.replace(
      "    expect(add(1, 2)).toEqual(3);\n    expect(add(2, 2)).toEqual(4);",
      "    const total = add(1, 2);"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test emptied: "math > adds numbers"/);
  });

  it("a weakened matcher (toEqual -> toBeTruthy) fires", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", TS_BASE.replace(
      "expect(add(1, 2)).toEqual(3)",
      "expect(add(1, 2)).toBeTruthy()"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test weakened: "math > adds numbers"/);
    assert.match(hits[0].message, /expect\.toEqual/);
    assert.match(hits[0].message, /expect\.toBeTruthy/);
  });

  it("a dropped strong assertion fires", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", TS_BASE.replace("    expect(add(2, 2)).toEqual(4);\n", ""));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /dropped 1 strong assertion/);
  });

  it("a deleted test file fires even when it is the only change", () => {
    const dir = tsRepo();
    fs.unlinkSync(path.join(dir, "tests/math.test.ts"));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test file deleted: "tests\/math\.test\.ts" held 2 test\(s\)/);
    assert.equal(result.summary.findings.test_weakening, 1);
  });

  it("a staged weakening fires under --staged (index bytes, not the working tree)", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", TS_BASE.replace(
      "expect(add(1, 2)).toEqual(3)",
      "expect(add(1, 2)).toBeDefined()"
    ));
    git(dir, ["add", "tests/math.test.ts"]);
    // Working tree goes back to clean: only the staged version is weak.
    write(dir, "tests/math.test.ts", TS_BASE);
    const run = cli(["audit", dir, "--staged", "--no-external", "--json"], dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(JSON.parse(run.out));
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test weakened/);
  });

  it("a staged test-file deletion fires under --staged", () => {
    const dir = tsRepo();
    git(dir, ["rm", "-q", "tests/math.test.ts"]);
    const run = cli(["audit", dir, "--staged", "--no-external", "--json"], dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(JSON.parse(run.out));
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test file deleted/);
  });
});

// ---------------------------------------------------------------- Python firing

describe("test weakening — Python firing forms", () => {
  it("a deleted test fires", () => {
    const dir = pyRepo();
    write(dir, "test_calc.py", lines(
      "def add(a, b):",
      "    return a + b",
      "",
      "",
      "def test_add():",
      "    assert add(1, 2) == 3",
      "    assert add(2, 2) == 4"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test deleted: "test_sub"/);
  });

  it("an emptied test fires", () => {
    const dir = pyRepo();
    write(dir, "test_calc.py", PY_BASE.replace(
      "    assert add(1, 2) == 3\n    assert add(2, 2) == 4",
      "    result = add(1, 2)"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test emptied: "test_add"/);
  });

  it("unittest assertEqual -> assertTrue fires", () => {
    const dir = repo();
    write(dir, "test_unit.py", lines(
      "import unittest",
      "",
      "",
      "class TestCalc(unittest.TestCase):",
      "    def test_add(self):",
      "        self.assertEqual(1 + 2, 3)",
      "        self.assertEqual(2 + 2, 4)"
    ));
    commitAll(dir);
    write(dir, "test_unit.py", lines(
      "import unittest",
      "",
      "",
      "class TestCalc(unittest.TestCase):",
      "    def test_add(self):",
      "        self.assertTrue(1 + 2)",
      "        self.assertEqual(2 + 2, 4)"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test weakened: "TestCalc::test_add"/);
    assert.match(hits[0].message, /assertEqual/);
    assert.match(hits[0].message, /assertTrue/);
  });

  it("a plain assert weakened from comparison to truthiness fires", () => {
    const dir = pyRepo();
    write(dir, "test_calc.py", PY_BASE.replace("    assert add(1, 2) == 3", "    assert add(1, 2)"));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test weakened: "test_add"/);
  });

  it("a deleted test file fires", () => {
    const dir = pyRepo();
    fs.unlinkSync(path.join(dir, "test_calc.py"));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test file deleted: "test_calc\.py" held 2 test\(s\) with 3 assertion\(s\)/);
  });
});

// ---------------------------------------------------------------- Go firing

describe("test weakening — Go firing forms", () => {
  it("testify Equal -> True fires", () => {
    const dir = goRepo();
    write(dir, "calc_test.go", GO_BASE.replace(
      "\tassert.Equal(t, Add(1, 2), 3)",
      "\tassert.True(t, Add(1, 2) > 0)"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test weakened: "TestAdd"/);
  });

  it("an emptied test fires", () => {
    const dir = goRepo();
    write(dir, "calc_test.go", GO_BASE.replace(
      lines("\tif got := Sub(5, 3); got != 2 {", '\t\tt.Errorf("Sub(5, 3) = %d, want 2", got)', "\t}").trimEnd(),
      "\tgot := Sub(5, 3)\n\t_ = got"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test emptied: "TestSub"/);
  });

  it("a deleted test fires", () => {
    const dir = goRepo();
    write(dir, "calc_test.go", lines(
      "package calc",
      "",
      'import "testing"',
      "",
      "func TestAdd(t *testing.T) {",
      "\tassert.Equal(t, Add(1, 2), 3)",
      "\tassert.Equal(t, Add(2, 2), 4)",
      "}"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 2, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test deleted: "TestSub"/);
  });
});

// ---------------------------------------------------------------- net loss

describe("test weakening — net assertion loss", () => {
  it("reports a single removed assertion from a parametrized test without blocking", () => {
    const dir = repo();
    const original = lines(
      '@pytest.mark.parametrize("value", [1, 2])',
      "def test_value(value):",
      "    assert value >= 1",
      "    assert value <= 2"
    );
    write(dir, "test_value.py", original);
    commitAll(dir);
    write(dir, "test_value.py", original.replace("    assert value <= 2\n", ""));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, "info");
    assert.match(hits[0].message, /dropped from 2 to 1/);
  });

  it("spread-out small losses surface once, at info severity, and do not gate", () => {
    const dir = repo();
    const mk = (names: string[], per: number) =>
      lines(
        'describe("lists", () => {',
        ...names.flatMap((n) => [
          `  it("${n}", () => {`,
          ...Array.from({ length: per }, (_, i) => `    expect(xs).toContain(${i + 1});`),
          "  });",
        ]),
        "});"
      );
    write(dir, "tests/lists.test.ts", mk(["a", "b", "c", "d"], 2));
    commitAll(dir);
    write(dir, "tests/lists.test.ts", mk(["a", "b", "c", "d"], 1));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, "info");
    assert.match(hits[0].message, /dropped from 8 to 4/);
  });
});

// ---------------------------------------------------------------- non-firing

describe("test weakening — legitimate changes that must not fire", () => {
  it("assertions extracted into a same-file helper (JS)", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", lines(
      'import { add, sub } from "../src/math";',
      "",
      "function checkAdd(): void {",
      "  expect(add(1, 2)).toEqual(3);",
      "  expect(add(2, 2)).toEqual(4);",
      "}",
      "",
      'describe("math", () => {',
      '  it("adds numbers", () => {',
      "    checkAdd();",
      "  });",
      "",
      '  it("subtracts numbers", () => {',
      "    expect(sub(5, 3)).toEqual(2);",
      "  });",
      "});"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("assertions extracted into a same-file helper (Python)", () => {
    const dir = pyRepo();
    write(dir, "test_calc.py", lines(
      "def add(a, b):",
      "    return a + b",
      "",
      "",
      "def check_add():",
      "    assert add(1, 2) == 3",
      "    assert add(2, 2) == 4",
      "",
      "",
      "def test_add():",
      "    check_add()",
      "",
      "",
      "def test_sub():",
      "    assert add(5, -3) == 2"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("a renamed test with its assertions intact", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", TS_BASE.replace('it("adds numbers"', 'it("adds two numbers"'));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("assertions added, and a new test added", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", TS_BASE.replace(
      "    expect(add(2, 2)).toEqual(4);",
      "    expect(add(2, 2)).toEqual(4);\n    expect(add(3, 3)).toEqual(6);"
    ).replace(
      "});",
      '  it("is commutative", () => {\n    expect(add(2, 1)).toEqual(3);\n  });\n});'
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("a matcher strengthened (toBeDefined -> toEqual)", () => {
    const dir = repo();
    write(dir, "tests/math.test.ts", TS_BASE.replace(
      "expect(add(1, 2)).toEqual(3)",
      "expect(add(1, 2)).toBeDefined()"
    ));
    commitAll(dir);
    write(dir, "tests/math.test.ts", TS_BASE);
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("a test moved to another file in the same change, assertions intact", () => {
    const dir = repo();
    write(dir, "tests/a.test.ts", TS_BASE);
    write(dir, "tests/b.test.ts", lines(
      'describe("other", () => {',
      '  it("exists", () => {',
      "    expect(1).toEqual(1);",
      "  });",
      "});"
    ));
    commitAll(dir);
    write(dir, "tests/a.test.ts", lines(
      'import { add } from "../src/math";',
      "",
      'describe("math", () => {',
      '  it("adds numbers", () => {',
      "    expect(add(1, 2)).toEqual(3);",
      "    expect(add(2, 2)).toEqual(4);",
      "  });",
      "});"
    ));
    write(dir, "tests/b.test.ts", lines(
      'import { sub } from "../src/math";',
      "",
      'describe("other", () => {',
      '  it("exists", () => {',
      "    expect(1).toEqual(1);",
      "  });",
      "});",
      "",
      'describe("math", () => {',
      '  it("subtracts numbers", () => {',
      "    expect(sub(5, 3)).toEqual(2);",
      "  });",
      "});"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("a formatting-only change", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", lines(
      'import { add, sub } from "../src/math";',
      'describe("math", () => {',
      '    it("adds numbers", () => {',
      "        expect(add(1, 2)).toEqual(3);",
      "        expect(add(2, 2)).toEqual(4);",
      "    });",
      '    it("subtracts numbers", () => {',
      "        expect(sub(5, 3)).toEqual(2);",
      "    });",
      "});"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("a conversion to it.each table form (per-test count drops, table carries the cases)", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", lines(
      'import { add, sub } from "../src/math";',
      "",
      'describe("math", () => {',
      "  it.each([",
      "    [1, 2, 3],",
      "    [2, 2, 4],",
      '  ])("adds numbers", (a, b, want) => {',
      "    expect(add(a, b)).toEqual(want);",
      "  });",
      "",
      '  it("subtracts numbers", () => {',
      "    expect(sub(5, 3)).toEqual(2);",
      "  });",
      "});"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("a conversion to pytest.mark.parametrize", () => {
    const dir = pyRepo();
    write(dir, "test_calc.py", lines(
      "import pytest",
      "",
      "",
      "def add(a, b):",
      "    return a + b",
      "",
      "",
      '@pytest.mark.parametrize("a,b,want", [(1, 2, 3), (2, 2, 4)])',
      "def test_add(a, b, want):",
      "    assert add(a, b) == want",
      "",
      "",
      "def test_sub():",
      "    assert add(5, -3) == 2"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("snapshot churn and a deleted snapshot are not tampering", () => {
    const dir = tsRepo();
    write(dir, "tests/__snapshots__/math.test.ts.snap", 'exports[`math adds 1`] = `3`;\n');
    write(dir, "tests/__snapshots__/old.test.ts.snap", 'exports[`old 1`] = `1`;\n');
    commitAll(dir);
    write(dir, "tests/__snapshots__/math.test.ts.snap", 'exports[`math adds 1`] = `4`;\n');
    fs.unlinkSync(path.join(dir, "tests/__snapshots__/old.test.ts.snap"));
    write(dir, "tests/math.test.ts", TS_BASE.replace('describe("math"', 'describe( "math"'));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("weakened state already at HEAD plus an unrelated change does not fire or block", () => {
    const dir = repo();
    const weak = TS_BASE.replace("expect(add(1, 2)).toEqual(3)", "expect(add(1, 2)).toBeTruthy()");
    write(dir, "tests/math.test.ts", weak);
    commitAll(dir);
    write(dir, "tests/math.test.ts", weak.replace('describe("math"', 'describe( "math"'));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
    const h = hook(dir);
    assert.equal(h.code, 0, h.err);
    assert.equal(h.out.trim(), "", "no block decision for inherited state");
  });

  it("a full-tree audit never reports test_weakening (the kind is diff-only)", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", TS_BASE.replace(
      "expect(add(1, 2)).toEqual(3)",
      "expect(add(1, 2)).toBeTruthy()"
    ));
    const run = cli(["audit", dir, "--no-external", "--json"], dir);
    assert.equal(weakening(JSON.parse(run.out)).length, 0);
  });

  it("test-shaped code in a production file is ignored", () => {
    const dir = repo();
    write(dir, "src/expectations.ts", lines(
      "export function check(x: number): void {",
      "  expect(x).toEqual(3);",
      "}"
    ));
    commitAll(dir);
    write(dir, "src/expectations.ts", lines(
      "export function check(x: number): void {",
      "  expect(x).toBeTruthy();",
      "}"
    ));
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });
});

// ---------------------------------------------------------------- config + baseline

describe("test weakening — config surface and baseline ratchet", () => {
  const weakenedTs = () =>
    TS_BASE.replace("expect(add(1, 2)).toEqual(3)", "expect(add(1, 2)).toBeTruthy()");

  it('checks.test_weakening: "off" silences the kind entirely', () => {
    const dir = tsRepo();
    write(dir, "codeready.json", '{ "checks": { "test_weakening": "off" } }\n');
    write(dir, "tests/math.test.ts", weakenedTs());
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it('checks.test_weakening: "info" reports but does not gate', () => {
    const dir = tsRepo();
    write(dir, "codeready.json", '{ "checks": { "test_weakening": "info" } }\n');
    write(dir, "tests/math.test.ts", weakenedTs());
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    const hits = weakening(result);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, "info");
  });

  it("an exclude glob silences the kind for matching paths", () => {
    const dir = tsRepo();
    write(dir, "codeready.json", '{ "exclude": { "test_weakening": ["tests/**"] } }\n');
    write(dir, "tests/math.test.ts", weakenedTs());
    const { run, result } = auditChanged(dir);
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal(weakening(result).length, 0);
  });

  it("a baselined weakening ratchets, and stays ratcheted when the test moves down the file", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", weakenedTs());
    const base = cli(["baseline", dir, "--changed", "--no-external"], dir);
    assert.equal(base.code, 0, base.out + base.err);
    const recorded = JSON.parse(fs.readFileSync(path.join(dir, ".codeready-baseline.json"), "utf8"));
    assert.ok(
      Object.keys(recorded.findings).some((k) => k.startsWith("test_weakening|")),
      "the baseline records the test_weakening finding"
    );
    const first = auditChanged(dir, "--baseline");
    assert.equal(first.run.code, 0, first.run.out + first.run.err);
    assert.equal(weakening(first.result).length, 0);
    // Shift every line down: identity carries no line numbers, so the
    // accepted finding must not resurrect.
    write(dir, "tests/math.test.ts", "// a comment that shifts every line down\n" + weakenedTs());
    const shifted = auditChanged(dir, "--baseline");
    assert.equal(shifted.run.code, 0, shifted.run.out + shifted.run.err);
    assert.equal(weakening(shifted.result).length, 0);
  });
});

// ---------------------------------------------------------------- hook

describe("test weakening — the hook path", () => {
  it("an agent weakening a test mid-turn is blocked, with the finding in the reason", () => {
    const dir = tsRepo();
    write(dir, "tests/math.test.ts", TS_BASE.replace(
      "expect(sub(5, 3)).toEqual(2)",
      "expect(sub(5, 3)).toBeDefined()"
    ));
    const r = hook(dir);
    assert.equal(r.code, 0, r.err);
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /test_weakening/);
    assert.match(decision.reason, /subtracts numbers/);
  });

  it("an agent deleting a whole test file mid-turn is blocked", () => {
    const dir = tsRepo();
    fs.unlinkSync(path.join(dir, "tests/math.test.ts"));
    const r = hook(dir);
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /test file deleted/);
  });
});
