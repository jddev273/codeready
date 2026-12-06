import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { analyzeRoot } from "../src/engine";
import { gateForRepo } from "../src/output";
import { FIXTURES_DIR as FIX, fileResult, kindsMap as kinds } from "./helpers";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const NO_PASSES = { skipExternal: true, skipChurn: true, skipCoverage: true } as const;

describe("completeness", () => {
  it("python: stubs, satd, empty catch", async () => {
    const r = await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const fr = fileResult(r, "complete.py");
    const k = kinds(fr);
    assert.equal((k.get("stub") ?? []).length, 3);
    assert.equal((k.get("satd") ?? []).length, 1);
    assert.equal((k.get("empty_catch") ?? []).length, 1);
    // readiness = 100 - 12*3 - 4*1 - 6*1 = 54
    assert.equal(fr.readiness, 54);
    assert.equal(fr.stubCount, 3);
    assert.equal(fr.satdCount, 1);
    // every completeness finding names its evidence tier
    const completeKinds = new Set(["stub", "satd", "empty_catch", "placeholder_return"]);
    for (const f of fr.findings.filter((x: any) => completeKinds.has(x.kind)))
      assert.equal(f.evidence, "codeready");
  });

  it("typescript: empty-body and not-implemented stubs", async () => {
    const r = await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const fr = fileResult(r, "complete.ts");
    const k = kinds(fr);
    assert.equal((k.get("stub") ?? []).length, 2);
    assert.equal((k.get("satd") ?? []).length, 1);
    // readiness = 100 - 12*2 - 4*1 = 72
    assert.equal(fr.readiness, 72);
  });
});

describe("smells", () => {
  it("python: magic numbers, unreachable code, unused function", async () => {
    const r = await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const fr = fileResult(r, "smells.py");
    const k = kinds(fr);
    // 3, 7, ... are magic; 5 is a named constant; only fires in CC>10 functions
    const magic = k.get("magic_number") ?? [];
    assert.ok(magic.length >= 2);
    assert.ok(magic.every((f: any) => (f.functionId ?? "").includes("uses_magic")));
    assert.equal((k.get("unreachable_code") ?? []).length, 1);
    const unused = (k.get("unused_function") ?? []).map((f: any) => f.message);
    assert.ok(unused.some((m: string) => m.includes("_unused_helper")));
    assert.ok(!unused.some((m: string) => m.includes("_used_inner")));
    assert.ok(!unused.some((m: string) => m.includes('"used"')));
  });
});

describe("exemptions", () => {
  it("abstractmethods, documented no-ops and explained empty catches are not stubs", async () => {
    const r = await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const fr = fileResult(r, "exemptions.py");
    const k = kinds(fr);
    // abstractmethod charge: exempt. documented_noop: exempt (intent comment).
    // todo_stub: still a stub (a marker comment is not an intent comment) + SATD fires.
    assert.equal((k.get("stub") ?? []).length, 1);
    assert.ok((k.get("stub") ?? [])[0].message.includes("todo_stub"));
    assert.equal((k.get("satd") ?? []).length, 1);
    // explained empty catch: exempt
    assert.equal((k.get("empty_catch") ?? []).length, 0);
  });
});

describe("sole-statement placeholder returns", () => {
  it("a function whose only statement returns an empty literal is flagged at any size", async () => {
    const dir = tmpDir("cr-sole-");
    fs.writeFileSync(path.join(dir, "orders.ts"), "export function getCustomerOrders() {\n  return [];\n}\n");
    fs.writeFileSync(path.join(dir, "nothing.ts"), "export function getNothing(): null {\n  return null;\n}\n");
    fs.writeFileSync(
      path.join(dir, "wide.ts"),
      "export function lookup(\n  alpha: string,\n  beta: string,\n  gamma: string,\n  delta: string,\n" +
        "  epsilon: string,\n  zeta: string,\n  eta: string,\n  theta: string\n): null {\n  return null;\n}\n"
    );
    fs.writeFileSync(
      path.join(dir, "legit.ts"),
      "export function pick(flag: boolean): number[] {\n  if (!flag) return [];\n  return [1, 2, 3];\n}\n" +
        "export function total(): number {\n  return computeTotal();\n}\n" +
        "function computeTotal(): number {\n  return 42;\n}\n"
    );
    const r = await analyzeRoot(dir, NO_PASSES);
    const ph = (name: string) => (kinds(fileResult(r, name)).get("placeholder_return") ?? []).length;
    assert.equal(ph("orders.ts"), 1);
    assert.equal(ph("nothing.ts"), 1);
    assert.equal(ph("wide.ts"), 1);
    assert.equal(ph("legit.ts"), 0);
    fs.rmSync(dir, { recursive: true });
  });
});

describe("worst-file readiness", () => {
  it("summary reports the minimum per-file readiness next to the weighted average", async () => {
    const dir = tmpDir("cr-worst-");
    const clean: string[] = [];
    for (let i = 0; i < 50; i++) {
      clean.push(`export function fn${i}(x: number): number {\n  const y = x + ${i};\n  return y * 2;\n}\n`);
    }
    fs.writeFileSync(path.join(dir, "clean.ts"), clean.join("\n"));
    fs.writeFileSync(path.join(dir, "bad.ts"), "export function a(): void {\n}\n\nexport function b(): void {\n}\n");
    const r = await analyzeRoot(dir, NO_PASSES);
    assert.equal(r.summary.minReadinessFile, "bad.ts");
    assert.equal(r.summary.minReadiness, 76);
    assert.ok(r.summary.readiness > r.summary.minReadiness);
    fs.rmSync(dir, { recursive: true });
  });
});

describe("no vacuous passes", () => {
  it("a file with syntax errors yields a parse_error finding and fails the gate", async () => {
    const dir = tmpDir("cr-parse-");
    fs.writeFileSync(path.join(dir, "broken.ts"), "export function f( { return 1;\nconst x = ;\n");
    fs.writeFileSync(path.join(dir, "good.ts"), "export function g(x: number): number {\n  return x + 1;\n}\n");
    const r = await analyzeRoot(dir, NO_PASSES);
    const broken = fileResult(r, "broken.ts");
    const errs = (kinds(broken).get("parse_error") ?? []) as any[];
    assert.equal(errs.length, 1);
    assert.equal(errs[0].severity, "fail");
    assert.equal((kinds(fileResult(r, "good.ts")).get("parse_error") ?? []).length, 0);
    assert.equal(gateForRepo(r), "fail");
    fs.rmSync(dir, { recursive: true });
  });

  it("an empty directory cannot pass: no_analyzable_files, readiness 0, gate fail", async () => {
    const dir = tmpDir("cr-empty-");
    const r = await analyzeRoot(dir, NO_PASSES);
    assert.equal(r.summary.findings.no_analyzable_files, 1);
    assert.equal(r.summary.readiness, 0);
    assert.equal(gateForRepo(r), "fail");
    fs.rmSync(dir, { recursive: true });
  });

  it("a directory with only non-source files cannot pass either", async () => {
    const dir = tmpDir("cr-readme-");
    fs.writeFileSync(path.join(dir, "README.md"), "# nothing to analyze\n");
    const r = await analyzeRoot(dir, NO_PASSES);
    assert.equal(r.summary.findings.no_analyzable_files, 1);
    assert.equal(gateForRepo(r), "fail");
    fs.rmSync(dir, { recursive: true });
  });

  it("tsx files parse with the TSX grammar: JSX is not a parse error", async () => {
    const dir = tmpDir("cr-tsx-");
    fs.writeFileSync(
      path.join(dir, "widget.tsx"),
      "export function Widget(props: { label: string }) {\n  return <div className=\"w\">{props.label}</div>;\n}\n"
    );
    const r = await analyzeRoot(dir, NO_PASSES);
    const fr = fileResult(r, "widget.tsx");
    assert.equal((kinds(fr).get("parse_error") ?? []).length, 0);
    assert.ok(fr.functions.some((f: any) => f.name === "Widget"));
    fs.rmSync(dir, { recursive: true });
  });
});

describe("determinism", () => {
  it("byte-identical reruns", async () => {
    const a = JSON.stringify(await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true }));
    const b = JSON.stringify(await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true }));
    assert.equal(a, b);
  });
});
