import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { analyzeRoot } from "../src/engine";
import { FIXTURES_DIR as FIX, fileResult, kindsMap as kinds } from "./helpers";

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

describe("determinism", () => {
  it("byte-identical reruns", async () => {
    const a = JSON.stringify(await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true }));
    const b = JSON.stringify(await analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true }));
    assert.equal(a, b);
  });
});
