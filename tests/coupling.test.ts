// Unit tests for src/coupling.ts — a tiny 3-file import graph.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseSource } from "../src/parsers";
import { analyzeCoupling, CouplingInput } from "../src/coupling";

async function input(
  rel: string,
  language: "python" | "typescript",
  source: string
): Promise<CouplingInput> {
  const tree = await parseSource(language, source);
  return { rel, language, source, tree };
}

async function couplingFrom(specs: [string, "python" | "typescript", string][]) {
  const inputs = await Promise.all(specs.map(([rel, lang, src]) => input(rel, lang, src)));
  return analyzeCoupling(inputs);
}

describe("analyzeCoupling", () => {
  it("builds a 3-file python import graph, ignoring external imports", async () => {
    const r = await couplingFrom([
      ["a.py", "python", `import b\nimport os\n`],
      ["b.py", "python", `from . import c\n`],
      ["c.py", "python", `x = 1\n`],
    ]);
    assert.deepEqual(r.edges, [
      ["a.py", "b.py"],
      ["b.py", "c.py"],
    ]);
    assert.equal(r.fanOut.get("a.py"), 1);
    assert.equal(r.fanOut.get("b.py"), 1);
    assert.equal(r.fanOut.get("c.py"), 0);
    assert.equal(r.fanIn.get("a.py"), 0);
    assert.equal(r.fanIn.get("b.py"), 1);
    assert.equal(r.fanIn.get("c.py"), 1);
  });

  it("resolves TS relative imports and dotted python packages", async () => {
    const r = await couplingFrom([
      ["ui/app.ts", "typescript", `import { x } from "../lib/util";\nimport _ from "lodash";\n`],
      ["lib/util.ts", "typescript", `export const x = 1;\n`],
      ["pkg/mod.py", "python", `from pkg.sub import helper\n`],
      ["pkg/sub.py", "python", `def helper(): pass\n`],
    ]);
    assert.deepEqual(r.edges, [
      ["pkg/mod.py", "pkg/sub.py"],
      ["ui/app.ts", "lib/util.ts"],
    ]);
    assert.equal(r.fanIn.get("lib/util.ts"), 1);
    assert.equal(r.fanOut.get("ui/app.ts"), 1);
  });

  it("dedupes repeated imports and skips self-edges", async () => {
    const r = await couplingFrom([
      ["a.py", "python", `import b\nimport b\nfrom b import x\n`],
      ["b.py", "python", `import a\n`],
    ]);
    assert.deepEqual(r.edges, [
      ["a.py", "b.py"],
      ["b.py", "a.py"],
    ]);
    assert.equal(r.fanOut.get("a.py"), 1);
  });
});
