import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { analyzeRoot } from "../src/engine";
import { compareAnalyses } from "../src/compare";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cr-compare-"));
}

const BEFORE = `def handle(items):
    total = 0
    for i in items:
        if i > 0:
            total += i
    return total
`;

const AFTER_FEATURE = `def handle(items):
    total = 0
    for i in items:
        if i > 0:
            total += i
    return total


def new_feature(flag):
    # TODO: implement properly
    pass
`;

const AFTER_REFACTOR = `def handle(items):
    return sum(i for i in items if i > 0)
`;

describe("compare validity gate", () => {
  const OPTS = { skipExternal: true, skipChurn: true, skipCoverage: true } as const;

  it("identical parse errors in both snapshots fail the comparison", async () => {
    const dir = tmpDir();
    const b = path.join(dir, "before");
    const a = path.join(dir, "after");
    fs.mkdirSync(b);
    fs.mkdirSync(a);
    const broken = "export function f( { return 1;\nconst x = ;\n";
    fs.writeFileSync(path.join(b, "broken.ts"), broken);
    fs.writeFileSync(path.join(a, "broken.ts"), broken);
    const c = compareAnalyses(await analyzeRoot(b, OPTS), await analyzeRoot(a, OPTS), "feature_addition");
    assert.equal(c.gate.verdict, "fail");
    assert.ok(c.gate.reasons.some((r) => r.includes("parse_error")));
    fs.rmSync(dir, { recursive: true });
  });

  it("two empty trees fail the comparison", async () => {
    const dir = tmpDir();
    const b = path.join(dir, "before");
    const a = path.join(dir, "after");
    fs.mkdirSync(b);
    fs.mkdirSync(a);
    const c = compareAnalyses(await analyzeRoot(b, OPTS), await analyzeRoot(a, OPTS), "feature_addition");
    assert.equal(c.gate.verdict, "fail");
    assert.ok(c.gate.reasons.some((r) => r.includes("no_analyzable_files")));
    fs.rmSync(dir, { recursive: true });
  });
});

describe("compare gate", () => {
  it("feature_addition fails on new stub", async () => {
    const dir = tmpDir();
    const b = path.join(dir, "before");
    const a = path.join(dir, "after");
    fs.mkdirSync(b);
    fs.mkdirSync(a);
    fs.writeFileSync(path.join(b, "m.py"), BEFORE);
    fs.writeFileSync(path.join(a, "m.py"), AFTER_FEATURE);
    const r1 = await analyzeRoot(b, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const r2 = await analyzeRoot(a, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const c = compareAnalyses(r1, r2, "feature_addition");
    assert.equal(c.gate.verdict, "fail");
    assert.ok(c.gate.reasons.some((r) => r.includes("stub")));
    assert.equal(c.newFindings.filter((f) => f.kind === "stub").length, 1);
    fs.rmSync(dir, { recursive: true });
  });

  it("refactor passes when complexity drops", async () => {
    const dir = tmpDir();
    const b = path.join(dir, "before");
    const a = path.join(dir, "after");
    fs.mkdirSync(b);
    fs.mkdirSync(a);
    fs.writeFileSync(path.join(b, "m.py"), BEFORE);
    fs.writeFileSync(path.join(a, "m.py"), AFTER_REFACTOR);
    const r1 = await analyzeRoot(b, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const r2 = await analyzeRoot(a, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const c = compareAnalyses(r1, r2, "refactor");
    assert.equal(c.gate.verdict, "pass");
    assert.ok(c.complexityDelta <= 0); // comprehension: same branches, no increase
    fs.rmSync(dir, { recursive: true });
  });

  it("ai_generated_review fails on leftover stubs", async () => {
    const dir = tmpDir();
    const b = path.join(dir, "before");
    const a = path.join(dir, "after");
    fs.mkdirSync(b);
    fs.mkdirSync(a);
    fs.writeFileSync(path.join(b, "m.py"), BEFORE);
    fs.writeFileSync(path.join(a, "m.py"), AFTER_FEATURE);
    const r1 = await analyzeRoot(b, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const r2 = await analyzeRoot(a, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const c = compareAnalyses(r1, r2, "ai_generated_review");
    assert.equal(c.gate.verdict, "fail");
    fs.rmSync(dir, { recursive: true });
  });

  it("line shifts do not create false newFindings", async () => {
    const dir = tmpDir();
    const b = path.join(dir, "before");
    const a = path.join(dir, "after");
    fs.mkdirSync(b);
    fs.mkdirSync(a);
    fs.writeFileSync(path.join(b, "m.py"), "def f():\n    pass\n");
    fs.writeFileSync(path.join(a, "m.py"), "\n\n\ndef f():\n    pass\n");
    const r1 = await analyzeRoot(b, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const r2 = await analyzeRoot(a, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const c = compareAnalyses(r1, r2, "feature_addition");
    assert.equal(c.newFindings.length, 0);
    assert.equal(c.resolvedFindings.length, 0);
    assert.equal(c.gate.verdict, "pass");
    fs.rmSync(dir, { recursive: true });
  });

  it("reordering duplicate definitions of one name reports zero complexity delta", async () => {
    const dir = tmpDir();
    const b = path.join(dir, "before");
    const a = path.join(dir, "after");
    fs.mkdirSync(b);
    fs.mkdirSync(a);
    const simple = "def dup(x):\n    return x\n";
    const branchy =
      "def dup(x):\n    if x > 0:\n        return 1\n    if x > 1:\n        return 2\n" +
      "    if x > 2:\n        return 3\n    if x > 3:\n        return 4\n    if x > 4:\n        return 5\n    return 0\n";
    fs.writeFileSync(path.join(b, "m.py"), simple + "\n" + branchy);
    fs.writeFileSync(path.join(a, "m.py"), branchy + "\n" + simple);
    const r1 = await analyzeRoot(b, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const r2 = await analyzeRoot(a, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const c = compareAnalyses(r1, r2, "refactor");
    assert.equal(c.complexityDelta, 0);
    assert.equal(c.cognitiveDelta, 0);
    assert.equal(c.gate.verdict, "pass");
    fs.rmSync(dir, { recursive: true });
  });

  it("a genuine complexity change in one of two same-named functions is detected", async () => {
    const dir = tmpDir();
    const b = path.join(dir, "before");
    const a = path.join(dir, "after");
    fs.mkdirSync(b);
    fs.mkdirSync(a);
    const simple = "def dup(x):\n    return x\n";
    const branchy =
      "def dup(x):\n    if x > 0:\n        return 1\n    if x > 1:\n        return 2\n    return 0\n";
    const branchier =
      "def dup(x):\n    if x > 0:\n        return 1\n    if x > 1:\n        return 2\n" +
      "    if x > 2:\n        return 3\n    return 0\n";
    fs.writeFileSync(path.join(b, "m.py"), simple + "\n" + branchy);
    fs.writeFileSync(path.join(a, "m.py"), simple + "\n" + branchier);
    const r1 = await analyzeRoot(b, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const r2 = await analyzeRoot(a, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const c = compareAnalyses(r1, r2, "refactor");
    assert.equal(c.complexityDelta, 1);
    assert.equal(c.gate.verdict, "fail");
    fs.rmSync(dir, { recursive: true });
  });

  it("same-named methods in two classes do not collide and deleted fns subtract complexity", async () => {
    const dir = tmpDir();
    const b = path.join(dir, "before");
    const a = path.join(dir, "after");
    fs.mkdirSync(b);
    fs.mkdirSync(a);
    fs.writeFileSync(
      path.join(b, "m.py"),
      `class A:\n    def run(self, x):\n        return 1 if x else 0\n\nclass B:\n    def run(self, x):\n        if x > 1:\n            return 2\n        return 0\n\ndef obsolete(x):\n    if x:\n        return 1\n    return 0\n`
    );
    fs.writeFileSync(
      path.join(a, "m.py"),
      `class A:\n    def run(self, x):\n        return 1 if x else 0\n\nclass B:\n    def run(self, x):\n        if x > 1:\n            return 2\n        return 0\n`
    );
    const r1 = await analyzeRoot(b, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const r2 = await analyzeRoot(a, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const c = compareAnalyses(r1, r2, "refactor");
    assert.ok(c.complexityDelta < 0);
    assert.ok(c.cognitiveDelta < 0);
    assert.equal(c.gate.verdict, "pass");
    fs.rmSync(dir, { recursive: true });
  });
});

function injectMissingRequired(r: any): void {
  r.files[0].findings.push({
    kind: "missing_required_tool",
    file: "codeready.json",
    line: 1,
    column: 0,
    message: "required tool 'ruff' is not installed",
    severity: "fail",
    evidence: "external",
    source: "ruff",
    ruleId: "missing_required_tool",
  });
  r.summary.findings.missing_required_tool = 1;
}

async function cleanPair(dir: string): Promise<{ r1: any; r2: any }> {
  const b = path.join(dir, "before");
  const a = path.join(dir, "after");
  fs.mkdirSync(b);
  fs.mkdirSync(a);
  fs.writeFileSync(path.join(b, "m.py"), BEFORE);
  fs.writeFileSync(path.join(a, "m.py"), BEFORE);
  const opts = { skipExternal: true, skipChurn: true, skipCoverage: true };
  return { r1: await analyzeRoot(b, opts), r2: await analyzeRoot(a, opts) };
}

describe("compare required-tool state", () => {
  it("a required tool missing in BOTH snapshots still fails the compare gate", async () => {
    const dir = tmpDir();
    const { r1, r2 } = await cleanPair(dir);
    injectMissingRequired(r1);
    injectMissingRequired(r2);
    for (const task of ["feature_addition", "ai_generated_review"] as const) {
      const c = compareAnalyses(r1, r2, task);
      assert.equal(c.gate.verdict, "fail", `task ${task}`);
      assert.ok(c.gate.reasons.some((r) => r.includes("required tool")), `task ${task} names the cause`);
    }
    fs.rmSync(dir, { recursive: true });
  });

  it("a required tool missing only in the after snapshot fails the compare gate", async () => {
    const dir = tmpDir();
    const { r1, r2 } = await cleanPair(dir);
    injectMissingRequired(r2);
    const c = compareAnalyses(r1, r2, "ai_generated_review");
    assert.equal(c.gate.verdict, "fail");
    assert.ok(c.gate.reasons.some((r) => r.includes("required tool")));
    fs.rmSync(dir, { recursive: true });
  });

  it("no missing required tool: identical clean trees pass unchanged", async () => {
    const dir = tmpDir();
    const { r1, r2 } = await cleanPair(dir);
    const c = compareAnalyses(r1, r2, "ai_generated_review");
    assert.equal(c.gate.verdict, "pass");
    fs.rmSync(dir, { recursive: true });
  });
});
