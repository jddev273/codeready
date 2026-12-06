import { describe, it } from "node:test";
import assert from "node:assert/strict";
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
