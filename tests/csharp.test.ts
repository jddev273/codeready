// C# adapter tests: inline sources, hand-computed cyclomatic/cognitive.
// Counting policy mirrors java (no else_clause node; switch sections score
// individually; default-only sections score 0).
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import Parser = require("web-tree-sitter");
import { csharpAdapter, CSHARP_WASM } from "../src/languages/csharp";
import { computeComplexity } from "../src/metrics/complexity";
import { RawFunction, SyntaxNode, nodeText } from "../src/languages/adapter";

// Trees must stay alive while tests touch raw nodes (isStubBody etc.);
// web-tree-sitter node access after tree.delete() is undefined behavior.
const trees: any[] = [];
after(() => {
  for (const t of trees) t.delete();
});

const WASM_DIR = path.join(
  path.dirname(require.resolve("tree-sitter-wasms/package.json")),
  "out"
);

interface FnInfo {
  raw: RawFunction;
  cyclomatic: number;
  cognitive: number;
  nestingDepth: number;
  returns: number;
  params: number;
}

let parser: any = null;

async function analyze(src: string): Promise<Map<string, FnInfo>> {
  if (!parser) {
    await Parser.init();
    const lang = await Parser.Language.load(path.join(WASM_DIR, CSHARP_WASM));
    parser = new Parser();
    parser.setLanguage(lang);
  }
  const tree = parser.parse(src);
  trees.push(tree);
  const map = new Map<string, FnInfo>();
  for (const raw of csharpAdapter.discover(tree)) {
    const c = computeComplexity(csharpAdapter, raw);
    map.set(`${raw.name}:${(raw.node.startPosition.row as number) + 1}`, {
      raw,
      cyclomatic: c.cyclomatic,
      cognitive: c.cognitive,
      nestingDepth: c.nestingDepth,
      returns: c.returns,
      params: c.params,
    });
  }
  return map;
}

function one(map: Map<string, FnInfo>, name: string): FnInfo {
  const hits = [...map.values()].filter((f) => f.raw.name === name);
  assert.equal(hits.length, 1, `expected one function named ${name}`);
  return hits[0];
}

describe("csharp complexity metrics", () => {
  it("simple if", async () => {
    const m = await analyze(`class A {
    int M(int a) {
        if (a > 0) { return 1; }
        return 0;
    }
}`);
    const f = one(m, "M");
    assert.equal(f.cyclomatic, 2);
    assert.equal(f.cognitive, 1);
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 2);
    assert.equal(f.params, 1);
  });

  it("if / else-if / else chain (nested scoring, no else_clause)", async () => {
    const m = await analyze(`class A {
    int M(int a) {
        if (a > 0) { return 1; }
        else if (a < 0) { return -1; }
        else { return 0; }
    }
}`);
    const f = one(m, "M");
    assert.equal(f.cyclomatic, 3);
    // outer if +1, inner if +1+nesting(1)
    assert.equal(f.cognitive, 3);
    assert.equal(f.nestingDepth, 2);
  });

  it("bool chains: && and || with alternation", async () => {
    const and = await analyze(`class A {
    int M(int a, int b) {
        if (a > 0 && b > 0) { return 1; }
        return 0;
    }
}`);
    const fa = one(and, "M");
    assert.equal(fa.cyclomatic, 3);
    assert.equal(fa.cognitive, 2);
    const mixed = await analyze(`class A {
    int M(int a, int b, int c) {
        if (a > 0 && b > 0 || c > 0) { return 1; }
        return 0;
    }
}`);
    const fm = one(mixed, "M");
    assert.equal(fm.cyclomatic, 4);
    assert.equal(fm.cognitive, 3); // +1 alternation
  });

  it("loops: foreach, for, while", async () => {
    const m = await analyze(`class A {
    void M() {
        foreach (var x in xs) { Write(x); }
        for (int i = 0; i < 10; i++) { Write(i); }
        while (ok) { break; }
    }
}`);
    const f = one(m, "M");
    assert.equal(f.cyclomatic, 4);
    assert.equal(f.cognitive, 3);
  });

  it("switch: sections score, default-only scores 0", async () => {
    const m = await analyze(`class A {
    void M(int v) {
        switch (v) {
            case 1: Write(1); break;
            case 2: Write(2); break;
            default: break;
        }
    }
}`);
    const f = one(m, "M");
    assert.equal(f.cyclomatic, 4);
    assert.equal(f.cognitive, 5); // switch +1, two sections +1+1 each
  });

  it("ternary adds one", async () => {
    const m = await analyze(`class A {
    int M(int a, int b) { return a > b ? a : b; }
}`);
    const f = one(m, "M");
    assert.equal(f.cyclomatic, 2);
    assert.equal(f.cognitive, 1);
  });

  it("nested ifs", async () => {
    const m = await analyze(`class A {
    void M() {
        if (a) { if (b) { X(); } }
    }
}`);
    const f = one(m, "M");
    assert.equal(f.cyclomatic, 3);
    assert.equal(f.cognitive, 3);
    assert.equal(f.nestingDepth, 2);
  });
});

describe("csharp discovery", () => {
  it("methods, ctors, local functions, lambdas; skips accessors", async () => {
    const m = await analyze(`class A {
    public A() { }
    public int M() { return 1; }
    public int P { get { return 1; } set { } }
    void L() {
        Func<int,int> f = x => x * 2;
        int Local(int q) { return q; }
    }
}`);
    const names = [...m.values()].map((f) => `${f.raw.kind}:${f.raw.name}`).sort();
    assert.deepEqual(names, [
      "function:Local",
      "lambda:<anonymous>",
      "method:A", // constructor carries the class name
      "method:M",
      "method:L",
    ].sort());
  });

  it("expression-bodied members discovered", async () => {
    const m = await analyze(`class A {
    int N() => 42;
}`);
    const f = one(m, "N");
    assert.equal(f.raw.kind, "method");
    assert.equal(f.cyclomatic, 1);
  });

  it("public methods are exported, private are not; interface members public", async () => {
    const m = await analyze(`public class A {
    public void Pub() { }
    private void Priv() { }
    void Impl() { }
}
public interface I {
    void Iface();
}`);
    const byName = (n: string) => [...m.values()].find((f) => f.raw.name === n)!;
    assert.equal(byName("Pub").raw.exported, true);
    assert.equal(byName("Priv").raw.exported, false);
    assert.equal(byName("Impl").raw.exported, false);
    assert.equal(byName("Iface").raw.exported, true);
  });

  it("attributes extracted as decorators", async () => {
    const m = await analyze(`class A {
    [Fact]
    [Theory]
    public void TestThing() { }
}`);
    const f = one(m, "TestThing");
    assert.deepEqual(f.raw.decorators, ["Fact", "Theory"]);
  });
});

describe("csharp params", () => {
  it("counts and bool flags (typed and defaulted)", async () => {
    const m = await analyze(`class A {
    void M(int a, string b, bool verbose, bool dry = false, int n = 3) { }
    void N(Action<int> f) { }
}`);
    const fm = one(m, "M");
    assert.equal(fm.params, 5);
    const infos = csharpAdapter.paramInfo(fm.raw);
    assert.deepEqual(
      infos.map((p) => p.booleanFlag),
      [false, false, true, true, false]
    );
    assert.deepEqual(
      infos.map((p) => p.name),
      ["a", "b", "verbose", "dry", "n"]
    );
    const fn = one(m, "N");
    assert.equal(fn.params, 1);
    assert.equal(csharpAdapter.paramInfo(fn.raw)[0].booleanFlag, false);
  });

  it("lambda params: inferred and explicit", async () => {
    const m = await analyze(`class A {
    void M() {
        Func<int,int> f = x => x * 2;
        Func<int,int,int> g = (a, b) => a + b;
    }
}`);
    const lambdas = [...m.values()].filter((f) => f.raw.kind === "lambda");
    assert.equal(lambdas.length, 2);
    const inferred = lambdas.find((l) =>
      csharpAdapter.paramInfo(l.raw).some((p) => p.name === "x")
    )!;
    assert.equal(csharpAdapter.paramInfo(inferred.raw).length, 1);
    const explicit = lambdas.find((l) =>
      csharpAdapter.paramInfo(l.raw).some((p) => p.name === "a")
    )!;
    assert.equal(csharpAdapter.paramInfo(explicit.raw).length, 2);
  });
});

describe("csharp stubs", () => {
  it("empty body is a stub; ctor exempt; abstract exempt", async () => {
    const m = await analyze(`class A {
    public A() { }
    void Empty() { }
    void Full() { Write(1); }
}`);
    const empty = one(m, "Empty");
    assert.deepEqual(csharpAdapter.isStubBody(empty.raw), {
      stub: true,
      detail: "empty body",
    });
    const ctor = [...m.values()].find(
      (f) => f.raw.name === "A" && f.raw.node.type === "constructor_declaration"
    )!;
    assert.deepEqual(csharpAdapter.isStubBody(ctor.raw), {
      stub: false,
      detail: "",
    });
    const full = one(m, "Full");
    assert.deepEqual(csharpAdapter.isStubBody(full.raw), {
      stub: false,
      detail: "",
    });
  });

  it("NotImplementedException throw is a stub, incl. expression-bodied", async () => {
    const m = await analyze(`class A {
    void M() { throw new NotImplementedException(); }
    int N() => throw new NotImplementedException();
    int O() => 42;
}`);
    assert.deepEqual(csharpAdapter.isStubBody(one(m, "M").raw), {
      stub: true,
      detail: "throws not-implemented",
    });
    assert.deepEqual(csharpAdapter.isStubBody(one(m, "N").raw), {
      stub: true,
      detail: "throws not-implemented",
    });
    assert.deepEqual(csharpAdapter.isStubBody(one(m, "O").raw), {
      stub: false,
      detail: "",
    });
  });

  it("intent comment exempts empty body", async () => {
    const m = await analyze(`class A {
    void M() {
        // deliberately empty: interface requires it
    }
}`);
    assert.deepEqual(csharpAdapter.isStubBody(one(m, "M").raw), {
      stub: false,
      detail: "",
    });
  });
});

describe("csharp catches", () => {
  it("empty catch flagged; non-empty and documented not", async () => {
    const m = await analyze(`class A {
    void M() {
        try { A(); } catch { }
        try { B(); } catch (Exception e) { Log(e); }
        try { C(); } catch {
            // best effort: ignore
        }
    }
}`);
    const tree = trees[trees.length - 1];
    const catches: SyntaxNode[] = [];
    const walk = (n: SyntaxNode): void => {
      if ((n.type as string) === "catch_clause") catches.push(n);
      for (const c of n.namedChildren as SyntaxNode[]) walk(c);
    };
    walk(tree.rootNode);
    assert.equal(catches.length, 3);
    assert.equal(csharpAdapter.isEmptyCatch(catches[0]), true);
    assert.equal(csharpAdapter.isEmptyCatch(catches[1]), false);
    assert.equal(csharpAdapter.isEmptyCatch(catches[2]), false);
  });
});

describe("csharp doc comments", () => {
  it("/// comment detected via sibling position", async () => {
    const m = await analyze(`public class A {
    /// <summary>Adds.</summary>
    public int Add(int a, int b) { return a + b; }
    public int NoDoc(int a) { return a; }
}`);
    assert.equal(csharpAdapter.hasDocComment(one(m, "Add").raw.node), true);
    assert.equal(csharpAdapter.hasDocComment(one(m, "NoDoc").raw.node), false);
  });

  it("exportedTypes finds public types only", async () => {
    if (!parser) throw new Error("no parser");
    const tree = parser.parse(`public class Pub { }
class Internal { }
public interface IPub { }
public struct SPub { }
public enum EPub { A }
public record RPub(int X);`);
    trees.push(tree);
    const types = csharpAdapter.exportedTypes(tree);
    assert.deepEqual(
      types.map((t) => `${t.kind}:${t.name}`).sort(),
      ["class:Pub", "enum:EPub", "interface:IPub", "record:RPub", "struct:SPub"].sort()
    );
  });
});

describe("csharp numbers", () => {
  it("integer and real literals; suffixes and underscores stripped", async () => {
    if (!parser) throw new Error("no parser");
    const tree = parser.parse(
      `class A { void M() { var a = 42; var b = 1_000L; var c = 3.14; var d = 2.5f; var e = 0x10; } }`
    );
    trees.push(tree);
    const vals: number[] = [];
    const walk = (n: SyntaxNode): void => {
      if (
        (n.type as string) === "integer_literal" ||
        (n.type as string) === "real_literal"
      ) {
        vals.push(csharpAdapter.numberValue(n)!);
      }
      for (const c of n.namedChildren as SyntaxNode[]) walk(c);
    };
    walk(tree.rootNode);
    assert.deepEqual(vals, [42, 1000, 3.14, 2.5, 16]);
  });

  it("const UPPER_CASE is a named constant; others are not", async () => {
    if (!parser) throw new Error("no parser");
    const tree = parser.parse(`class A {
    private const int MAX_RETRIES = 3;
    private const int maxRetries = 4;
    private static readonly int Limit = 5;
    void M() { const int LOCAL = 7; int plain = 9; }
}`);
    trees.push(tree);
    const results: Array<[string, boolean]> = [];
    const walk = (n: SyntaxNode): void => {
      if ((n.type as string) === "integer_literal") {
        results.push([nodeText(n), csharpAdapter.isNamedConstant(n)]);
      }
      for (const c of n.namedChildren as SyntaxNode[]) walk(c);
    };
    walk(tree.rootNode);
    // literal -> isNamedConstant: const+UPPER_CASE only
    assert.deepEqual(results, [
      ["3", true], // MAX_RETRIES
      ["4", false], // maxRetries (not UPPER_CASE)
      ["5", false], // readonly, not const
      ["7", true], // LOCAL
      ["9", false], // plain local
    ]);
  });
});

describe("csharp poor_name opt-out", () => {
  it("adapter opts out of poor_name", () => {
    assert.equal(csharpAdapter.skipPoorName, true);
  });
});

describe("csharp param carve-outs", () => {
  it("ref/out bool params are not flags; Dispose(bool) is the dispose pattern; DllImport skips many_params", async () => {
    const { analyzeCleanCode } = await import("../src/metrics/cleancode.js");
    const src = [
      "using System;",
      "using System.Runtime.InteropServices;",
      "public class Flags {",
      "    public void WndProc(IntPtr h, int m, ref bool handled) {", // ref: not a flag
      "    }",
      "    protected virtual void Dispose(bool disposing) {", // dispose pattern: not a flag
      "    }",
      '    [DllImport("user32.dll")]',
      "    public static extern int LongApi(int a, int b, int c, int d, int e);", // extern: no many_params
      "    public void RealFlag(bool verbose) {", // plain bool: still a flag
      "    }",
      "}",
      "",
    ].join("\n");
    await Parser.init();
    const lang = await Parser.Language.load(path.join(WASM_DIR, CSHARP_WASM));
    const p = new Parser();
    p.setLanguage(lang);
    const tree = p.parse(src);
    trees.push(tree);
    const fns = csharpAdapter.discover(tree).map((raw, i) => ({
      raw,
      id: `t.cs::${raw.name}#${i}`,
      loc: 3,
      cyclomatic: 1,
      cognitive: 1,
    }));
    const findings = await analyzeCleanCode({
      adapter: csharpAdapter,
      tree,
      file: "t.cs",
      functions: fns,
    });
    const flags = findings.filter((f) => f.kind === "flag_argument");
    assert.equal(flags.length, 1);
    assert.ok(flags[0].message.includes('"verbose"'));
    const many = findings.filter((f) => f.kind === "many_params");
    assert.equal(many.length, 0); // DllImport exempt
  });
});
