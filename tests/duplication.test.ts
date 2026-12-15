import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import { analyzeRoot } from "../src/engine";
import { findClones } from "../src/metrics/duplication";

const FIX = path.join(__dirname, "..", "..", "tests", "fixtures");

describe("duplication", () => {
  it("groups chained overlaps without losing the farthest end to a nested range", () => {
    const hubTokens = Array.from({ length: 124 }, (_, i) => ({
      text: `token-${i + 1}`,
      line: i + 1,
    }));
    // In hub.ts, A overlaps B and B overlaps C by ten tokens each.
    // These overlaps are shorter than a clone window, so the A/B and B/C copies cannot link directly.
    // The nested range sorts between B and C and ends before C starts.
    const copies = [
      { file: "a.ts", start: 1, end: 34 },
      { file: "b.ts", start: 25, end: 100 },
      { file: "c.ts", start: 91, end: 124 },
      { file: "nested.ts", start: 45, end: 75 },
    ].map(({ file, start, end }) => ({
      file,
      tokens: hubTokens.slice(start - 1, end).map(({ text }, i) => ({ text, line: i + 1 })),
    }));
    const streams = [{ file: "hub.ts", tokens: hubTokens }, ...copies];
    const totalLoc = streams.reduce((total, stream) => total + stream.tokens.length, 0);
    const { classes } = findClones(streams, totalLoc);

    assert.equal(classes.length, 1);
    assert.deepEqual(classes[0].locations, [
      { file: "a.ts", line: 1, endLine: 34 },
      { file: "b.ts", line: 1, endLine: 76 },
      { file: "c.ts", line: 1, endLine: 34 },
      { file: "hub.ts", line: 1, endLine: 34 },
      { file: "hub.ts", line: 25, endLine: 100 },
      { file: "hub.ts", line: 91, endLine: 124 },
      { file: "nested.ts", line: 1, endLine: 31 },
    ]);
  });

  it("finds renamed (Type-2) clones and ignores unique code", async () => {
    const r = await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const fr = r.files.find((f: any) => f.file === "duplication.py");
    assert.ok(fr, "duplication.py analyzed");
    const dup = fr.findings.filter((f: any) => f.kind === "duplication");
    // the two near-identical calculators form one clone class (2 occurrences)
    assert.equal(r.clones.length, 1);
    assert.equal(r.clones[0].occurrences, 2);
    assert.ok(r.clones[0].lines >= 10);
    assert.equal(dup.length, 2);
    for (const d of dup) {
      assert.equal(d.severity, "warning");
      assert.equal(d.evidence, "strong");
    }
    assert.ok(r.summary.duplicationRate > 0);
    assert.equal(r.summary.findings.duplication, 2);
    // unique function is not flagged
    assert.ok(!dup.some((d: any) => d.line === 25));
  });

  it("no clones in the metrics fixture", async () => {
    const r = await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true });
    const fr = r.files.find((f: any) => f.file === "metrics.py");
    assert.ok(fr);
    assert.equal(fr.findings.filter((f: any) => f.kind === "duplication").length, 0);
  });

  it("determinism holds with clones present", async () => {
    const a = JSON.stringify(await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true }));
    const b = JSON.stringify(await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true }));
    assert.equal(a, b);
  });
});
