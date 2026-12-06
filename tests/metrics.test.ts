import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { analyzeRoot } from "../src/engine";
import { FIXTURES_DIR as FIX, fnsFor } from "./helpers";

describe("python complexity metrics", () => {
  it("hand-computed cyclomatic/cognitive values", async () => {
    const r = await analyzeRoot(FIX);
    const m = fnsFor(r, "metrics.py");
    // simple: if + and
    assert.equal(m.get("simple").cyclomatic, 3);
    assert.equal(m.get("simple").cognitive, 2); // if(+1) boolseq(+1)
    assert.equal(m.get("simple").nestingDepth, 1);
    assert.equal(m.get("simple").returns, 2);
    assert.equal(m.get("simple").params, 2);
    // nested ifs
    assert.equal(m.get("nested").cyclomatic, 3);
    assert.equal(m.get("nested").cognitive, 3); // 1 + 2
    assert.equal(m.get("nested").nestingDepth, 2);
    // for + nested if
    assert.equal(m.get("loop_fn").cyclomatic, 3);
    assert.equal(m.get("loop_fn").cognitive, 3);
    // recursion adds +1 cognitive
    assert.equal(m.get("fact").cyclomatic, 2);
    assert.equal(m.get("fact").cognitive, 2);
    // elif is flat: no extra nesting
    assert.equal(m.get("flat_elif").cyclomatic, 3);
    assert.equal(m.get("flat_elif").cognitive, 3); // if + elif + else, all flat
    assert.equal(m.get("flat_elif").nestingDepth, 1);
  });
});

describe("typescript complexity metrics", () => {
  it("hand-computed cyclomatic/cognitive values", async () => {
    const r = await analyzeRoot(FIX);
    const m = fnsFor(r, "metrics.ts");
    assert.equal(m.get("simple").cyclomatic, 3);
    assert.equal(m.get("simple").cognitive, 2);
    assert.equal(m.get("nested").cyclomatic, 3);
    assert.equal(m.get("nested").cognitive, 3);
    assert.equal(m.get("nested").nestingDepth, 2);
    // else-if chain is flat: 3 total, nesting stays 1
    assert.equal(m.get("elifChain").cyclomatic, 3);
    assert.equal(m.get("elifChain").cognitive, 3);
    assert.equal(m.get("elifChain").nestingDepth, 1);
    // a && b || c: two operators, one alternation
    assert.equal(m.get("boolMix").cyclomatic, 3);
    assert.equal(m.get("boolMix").cognitive, 2); // 1 + 1 alternation
    assert.equal(m.get("looped").cyclomatic, 3);
    assert.equal(m.get("looped").cognitive, 3);
    // switch: +1 switch, +1 per case, no compounding; CC = 1 + 1 + 2
    assert.equal(m.get("withSwitch").cyclomatic, 4);
    assert.equal(m.get("withSwitch").cognitive, 3);
  });
});

describe("boolean chain spine identity (regression)", () => {
  it("bare return-expression chains score by operator count and alternations", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-boolchain-"));
    fs.writeFileSync(
      path.join(dir, "chains.ts"),
      [
        "export function chainAnd3(a: boolean, b: boolean, c: boolean): boolean {",
        "  return a && b && c;",
        "}",
        "export function chainOr4(a: boolean, b: boolean, c: boolean, d: boolean): boolean {",
        "  return a || b || c || d;",
        "}",
        "export function chainAnd4(a: boolean, b: boolean, c: boolean, d: boolean): boolean {",
        "  return a && b && c && d;",
        "}",
        "export function mixAlt(a: boolean, b: boolean, c: boolean): boolean {",
        "  return a && b || c;",
        "}",
        "export function parenMix(a: boolean, b: boolean, c: boolean): boolean {",
        "  return a && (b || c);",
        "}",
        "",
      ].join("\n")
    );
    const r = await analyzeRoot(dir, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const m = fnsFor(r, "chains.ts");
    // a && b && c: 2 operators, no alternation
    assert.equal(m.get("chainAnd3").cyclomatic, 3);
    assert.equal(m.get("chainAnd3").cognitive, 1);
    // a || b || c || d: 3 operators, no alternation
    assert.equal(m.get("chainOr4").cyclomatic, 4);
    assert.equal(m.get("chainOr4").cognitive, 1);
    // a && b && c && d: 3 operators, no alternation
    assert.equal(m.get("chainAnd4").cyclomatic, 4);
    assert.equal(m.get("chainAnd4").cognitive, 1);
    // a && b || c: 2 operators, 1 alternation
    assert.equal(m.get("mixAlt").cyclomatic, 3);
    assert.equal(m.get("mixAlt").cognitive, 2);
    // a && (b || c): outer chain + nested chain, scored separately
    assert.equal(m.get("parenMix").cyclomatic, 3);
    assert.equal(m.get("parenMix").cognitive, 2);
  });
});
