import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import { analyzeRoot } from "../src/engine";

const FIX = path.join(__dirname, "..", "..", "tests", "fixtures");

describe("duplication", () => {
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
