// TypeScript adapter tests: inline sources, hand-computed cyclomatic/cognitive.
// Counting policy: else-if is else_clause > if_statement and scores flat
// (complexity.ts special-case); switch_case scores flat at the switch level,
// switch_default scores 0.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import Parser = require("web-tree-sitter");
import { typescriptAdapter, TYPESCRIPT_WASM } from "../src/languages/typescript";
import { computeComplexity } from "../src/metrics/complexity";
import { RawFunction, SyntaxNode, nodeText, insideNestedFunction } from "../src/languages/adapter";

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
    const lang = await Parser.Language.load(path.join(WASM_DIR, TYPESCRIPT_WASM));
    parser = new Parser();
    parser.setLanguage(lang);
  }
  const tree = parser.parse(src);
  trees.push(tree);
  const map = new Map<string, FnInfo>();
  for (const raw of typescriptAdapter.discover(tree)) {
    const c = computeComplexity(typescriptAdapter, raw);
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

describe("typescript complexity metrics", () => {
  it("simple if", async () => {
    const m = await analyze(`function m(a: number): number {
  if (a > 0) { return 1; }
  return 0;
}`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 2);
    assert.equal(f.cognitive, 1);
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 2);
    assert.equal(f.params, 1);
  });

  it("if / else-if / else chain (flat scoring)", async () => {
    const m = await analyze(`function m(a: number): number {
  if (a > 0) { return 1; }
  else if (a < 0) { return -1; }
  else { return 0; }
}`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 3);
    // outer if +1, inner if +1 flat, final else +1 cognitive only
    assert.equal(f.cognitive, 3);
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 3);
  });

  it("bool chains: && and || with alternation", async () => {
    const and = await analyze(`function m(a: number, b: number): number {
  if (a > 0 && b > 0) { return 1; }
  return 0;
}`);
    const fa = one(and, "m");
    assert.equal(fa.cyclomatic, 3);
    assert.equal(fa.cognitive, 2);
    const mixed = await analyze(`function m(a: number, b: number, c: number): number {
  if (a > 0 && b > 0 || c > 0) { return 1; }
  return 0;
}`);
    const fm = one(mixed, "m");
    assert.equal(fm.cyclomatic, 4);
    assert.equal(fm.cognitive, 3); // +1 alternation
  });

  it("loops: for, while, do", async () => {
    const m = await analyze(`function m(): void {
  for (let i = 0; i < 10; i++) { foo(i); }
  while (ok) { break; }
  do { bar(); } while (ok);
}`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 4);
    assert.equal(f.cognitive, 3);
    assert.equal(f.nestingDepth, 1);
  });

  it("switch: cases score flat, default scores 0", async () => {
    const m = await analyze(`function m(v: number): void {
  switch (v) {
    case 1: foo(1); break;
    case 2: foo(2); break;
    default: break;
  }
}`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 4);
    assert.equal(f.cognitive, 3); // switch +1, two cases +1 each
    assert.equal(f.nestingDepth, 1);
  });

  it("ternary adds one", async () => {
    const m = await analyze(`function m(a: number, b: number): number {
  return a > b ? a : b;
}`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 2);
    assert.equal(f.cognitive, 1);
    assert.equal(f.returns, 1);
  });

  it("nested ifs", async () => {
    const m = await analyze(`function m(): void {
  if (a) { if (b) { x(); } }
}`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 3);
    assert.equal(f.cognitive, 3);
    assert.equal(f.nestingDepth, 2);
  });
});

describe("typescript discovery", () => {
  it("functions, generators, methods, arrows; export and visibility tracked", async () => {
    const m = await analyze(`export function top(): number { return 1; }
function hidden(): number { return 2; }
export function* gen(): Generator<number> { yield 1; }
export class A {
  method(): number { return 1; }
  private priv(): number { return 2; }
  #ecma(): number { return 3; }
}
const arrow = (x: number): number => x * 2;
const fnExpr = function named(x: number): number { return x; };
`);
    const names = [...m.values()]
      .map((f) => `${f.raw.kind}:${f.raw.name}`)
      .sort();
    assert.deepEqual(names, [
      "arrow:arrow",
      "function:gen",
      "function:hidden",
      "function:named",
      "function:top",
      "method:#ecma",
      "method:method",
      "method:priv",
    ].sort());
    const byName = (n: string) => [...m.values()].find((f) => f.raw.name === n)!;
    assert.equal(byName("top").raw.exported, true);
    assert.equal(byName("hidden").raw.exported, false);
    assert.equal(byName("gen").raw.exported, true);
    assert.equal(byName("method").raw.exported, true);
    assert.equal(byName("priv").raw.exported, false);
    assert.equal(byName("#ecma").raw.exported, false);
    assert.equal(byName("arrow").raw.exported, false);
  });

  it("methods of non-exported classes are not public surface", async () => {
    const m = await analyze(`class Private {
  method(): number { return 1; }
}
export class Pub {
  method(): number { return 1; }
}
export abstract class Abs {
  abstract val(): number;
  concrete(): number { return 2; }
}
`);
    const byName = (n: string) => [...m.values()].find((f) => f.raw.name === n)!;
    const methods = [...m.values()].filter((f) => f.raw.name === "method");
    assert.equal(methods.length, 2);
    // Private.method is not public surface; Pub.method is
    assert.deepEqual(
      methods.map((f) => f.raw.exported).sort(),
      [false, true]
    );
    assert.equal(byName("concrete").raw.exported, true);
  });

  it("decorator names extracted", async () => {
    const m = await analyze(`export class A {
  @Test()
  runTest(): void { }
  plain(): void { }
}
`);
    assert.deepEqual(one(m, "runTest").raw.decorators, ["Test"]);
    assert.deepEqual(one(m, "plain").raw.decorators, []);
  });
});

describe("typescript params", () => {
  it("counts; this-receiver skipped; boolean flags typed and defaulted", async () => {
    const m = await analyze(`export class Svc {
  withReceiver(this: Svc, a: number, b: number, c: number): void { }
  flags(a: number, verbose: boolean, dry = false, n = 3): void { }
}
export function cb(f: (x: number) => boolean): void { }
export function dest({a, b}: Opts, ...rest: string[]): void { }
`);
    const recv = one(m, "withReceiver");
    assert.equal(recv.params, 3); // this: not an argument
    assert.deepEqual(
      typescriptAdapter.paramInfo(recv.raw).map((p) => p.name),
      ["a", "b", "c"]
    );
    const fl = one(m, "flags");
    assert.equal(fl.params, 4);
    const infos = typescriptAdapter.paramInfo(fl.raw);
    assert.deepEqual(
      infos.map((p) => p.booleanFlag),
      [false, true, true, false]
    );
    assert.deepEqual(
      infos.map((p) => p.name),
      ["a", "verbose", "dry", "n"]
    );
    // predicate callback returning boolean is not a flag argument
    const cbm = one(m, "cb");
    assert.equal(cbm.params, 1);
    assert.equal(typescriptAdapter.paramInfo(cbm.raw)[0].booleanFlag, false);
    // destructured + rest: counted, but no assessable name for flag checks
    const d = one(m, "dest");
    assert.equal(d.params, 2);
    assert.equal(typescriptAdapter.paramInfo(d.raw).length, 0);
  });

  it("arrow function params", async () => {
    const m = await analyze(`const add = (a: number, b: number): number => a + b;
const id = x => x;
`);
    const arrows = [...m.values()].filter((f) => f.raw.kind === "arrow");
    assert.equal(arrows.length, 2);
    const add = arrows.find((f) => f.raw.name === "add")!;
    assert.equal(add.params, 2);
    const id = arrows.find((f) => f.raw.name === "id")!;
    assert.equal(id.params, 1);
  });
});

describe("typescript stubs", () => {
  it("empty body is a stub; expression bodies and ctors are not", async () => {
    const m = await analyze(`export function empty(): void { }
export function full(): void { log(1); }
export function notImpl(): void { throw new Error("not implemented"); }
export class C {
  constructor(private x: number) { }
}
export const arrowEmpty = (): void => { };
export const arrowExpr = (x: number): number => x * 2;
`);
    assert.deepEqual(typescriptAdapter.isStubBody(one(m, "empty").raw), {
      stub: true,
      detail: "empty body",
    });
    assert.deepEqual(typescriptAdapter.isStubBody(one(m, "full").raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(typescriptAdapter.isStubBody(one(m, "notImpl").raw), {
      stub: true,
      detail: "throws not-implemented",
    });
    // TS has no constructor_declaration node: ctors are method_definitions
    // named "constructor" (the stub check exempts them by name)
    assert.deepEqual(typescriptAdapter.isStubBody(one(m, "constructor").raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(typescriptAdapter.isStubBody(one(m, "arrowEmpty").raw), {
      stub: true,
      detail: "empty body",
    });
    assert.deepEqual(typescriptAdapter.isStubBody(one(m, "arrowExpr").raw), {
      stub: false,
      detail: "",
    });
  });

  it("intent comment exempts empty body", async () => {
    const m = await analyze(`export function m(): void {
  // deliberately empty: interface requires it
}
`);
    assert.deepEqual(typescriptAdapter.isStubBody(one(m, "m").raw), {
      stub: false,
      detail: "",
    });
  });

  it("an ordinary descriptive comment does NOT exempt an empty body", async () => {
    const m = await analyze(`/** Process the customer's payment. */
export function processPayment(): void {
  // Handle payment processing.
}
`);
    assert.deepEqual(typescriptAdapter.isStubBody(one(m, "processPayment").raw), {
      stub: true,
      detail: "empty body",
    });
  });

  it("a lone doc comment inside the body does NOT exempt an empty body", async () => {
    const m = await analyze(`export function m(): void {
  /** Handles the thing. */
}
`);
    assert.deepEqual(typescriptAdapter.isStubBody(one(m, "m").raw), {
      stub: true,
      detail: "empty body",
    });
  });
});

describe("typescript catches", () => {
  it("empty catch flagged; non-empty and documented not", async () => {
    const m = await analyze(`export function m(): void {
  try { a(); } catch { }
  try { b(); } catch (e) { log(e); }
  try { c(); } catch {
    // best effort: ignore
  }
}
`);
    const tree = trees[trees.length - 1];
    const catches: SyntaxNode[] = [];
    const walk = (n: SyntaxNode): void => {
      if ((n.type as string) === "catch_clause") catches.push(n);
      for (const c of n.namedChildren as SyntaxNode[]) walk(c);
    };
    walk(tree.rootNode);
    assert.equal(catches.length, 3);
    assert.equal(typescriptAdapter.isEmptyCatch(catches[0]), true);
    assert.equal(typescriptAdapter.isEmptyCatch(catches[1]), false);
    assert.equal(typescriptAdapter.isEmptyCatch(catches[2]), false);
  });
});

describe("typescript doc comments", () => {
  it("leading comment detected through export_statement", async () => {
    const m = await analyze(`/** Adds two numbers. */
export function add(a: number, b: number): number { return a + b; }
export function noDoc(a: number): number { return a; }
`);
    assert.equal(typescriptAdapter.hasDocComment(one(m, "add").raw.node), true);
    assert.equal(typescriptAdapter.hasDocComment(one(m, "noDoc").raw.node), false);
  });

  it("exportedTypes finds exported types only", async () => {
    if (!parser) throw new Error("no parser");
    const tree = parser.parse(`export class Pub { }
class Internal { }
export interface IPub { a: number; }
export type Alias = string;
export enum EPub { A }
`);
    trees.push(tree);
    const types = typescriptAdapter.exportedTypes(tree);
    assert.deepEqual(
      types.map((t) => `${t.kind}:${t.name}`).sort(),
      ["class:Pub", "enum:EPub", "interface:IPub", "type:Alias"].sort()
    );
  });
});

describe("typescript numbers", () => {
  it("literals incl. hex and separators", async () => {
    if (!parser) throw new Error("no parser");
    const tree = parser.parse(
      `export function m(): void { const a = 42; const b = 1_000; const c = 0x10; const d = 3.14; const e = 2.5e3; }`
    );
    trees.push(tree);
    const vals: number[] = [];
    const walk = (n: SyntaxNode): void => {
      if ((n.type as string) === "number") {
        vals.push(typescriptAdapter.numberValue(n)!);
      }
      for (const c of n.namedChildren as SyntaxNode[]) walk(c);
    };
    walk(tree.rootNode);
    assert.deepEqual(vals, [42, 1000, 16, 3.14, 2500]);
  });

  it("UPPER_SNAKE declarator is a named constant", async () => {
    if (!parser) throw new Error("no parser");
    const tree = parser.parse(`const MAX_RETRIES = 3;
const maxRetries = 4;
let LIMIT = 5;
export function m(): void { const LOCAL_OK = 7; const plain = 9; }
`);
    trees.push(tree);
    const results: Array<[string, boolean]> = [];
    const walk = (n: SyntaxNode): void => {
      if ((n.type as string) === "number") {
        results.push([nodeText(n), typescriptAdapter.isNamedConstant(n)]);
      }
      for (const c of n.namedChildren as SyntaxNode[]) walk(c);
    };
    walk(tree.rootNode);
    assert.deepEqual(results, [
      ["3", true], // MAX_RETRIES
      ["4", false], // maxRetries
      ["5", true], // LIMIT (shape-only policy)
      ["7", true], // LOCAL_OK
      ["9", false], // plain
    ]);
  });
});

describe("typescript placeholder returns", () => {
  it("guard-clause returns are not placeholders; top-level empty returns are", async () => {
    if (!parser) {
      await Parser.init();
      const lang = await Parser.Language.load(path.join(WASM_DIR, TYPESCRIPT_WASM));
      parser = new Parser();
      parser.setLanguage(lang);
    }
    const tree = parser.parse(`export function guarded(ok: boolean): string[] {
  if (!ok) return [];
  return ["a"];
}
export function bare(): string[] {
  return [];
}
export function nested(): string[] {
  const g = (): string[] => {
    return [];
  };
  if (ready) {
    return g();
  }
  return [];
}
export function caught(): string[] {
  try {
    return compute();
  } catch {
    return [];
  }
}
`);
    trees.push(tree);
    const rets = (name: string): boolean[] => {
      const fn = [...typescriptAdapter.discover(tree)].find((r) => r.name === name)!;
      return (fn.node.descendantsOfType(typescriptAdapter.returnKinds) as SyntaxNode[])
        .filter((r) => !insideNestedFunction(r, fn.node, typescriptAdapter.functionKinds))
        .map((r) => typescriptAdapter.isPlaceholderReturn(r));
    };
    assert.deepEqual(rets("guarded"), [false, false]);
    assert.deepEqual(rets("bare"), [true]);
    // arrow body excluded (nested function); if-guarded exempt; the final
    // top-level `return []` is still placeholder-shaped
    assert.deepEqual(rets("nested"), [false, true]);
    // catch { return []; } is an error-path early return, not a placeholder
    assert.deepEqual(rets("caught"), [false, false]);
  });
});

describe("typescript poor_name opt-out", () => {
  it("adapter opts out of poor_name", () => {
    assert.equal(typescriptAdapter.skipPoorName, true);
  });
});

describe("typescript param carve-outs", () => {
  it("this-receiver not counted; predicate callbacks not flags; @Test is a test fn", async () => {
    const { analyzeCleanCode } = await import("../src/metrics/cleancode.js");
    const src = [
      "export class Svc {",
      "    withReceiver(this: Svc, a: number, b: number, c: number): void {", // 3 args: no many_params
      "    }",
      "    realFlag(verbose: boolean): void {", // plain bool: still a flag
      "    }",
      "    isStr(x: unknown): x is string {", // predicate: not a flag
      "        return true;",
      "    }",
      "    @Test()",
      "    createsUser(): void {", // decorated test fn: no missing_doc
      "    }",
      "}",
      "",
    ].join("\n");
    await Parser.init();
    const lang = await Parser.Language.load(path.join(WASM_DIR, TYPESCRIPT_WASM));
    const p = new Parser();
    p.setLanguage(lang);
    const tree = p.parse(src);
    trees.push(tree);
    const fns = typescriptAdapter.discover(tree).map((raw, i) => ({
      raw,
      id: `t.ts::${raw.name}#${i}`,
      loc: 3,
      cyclomatic: 1,
      cognitive: 1,
    }));
    const findings = await analyzeCleanCode({
      adapter: typescriptAdapter,
      tree,
      file: "t.ts",
      functions: fns,
    });
    const flags = findings.filter((f) => f.kind === "flag_argument");
    assert.equal(flags.length, 1);
    assert.ok(flags[0].message.includes('"verbose"'));
    assert.equal(
      findings.filter((f) => f.kind === "many_params").length,
      0
    );
    const docs = findings.filter((f) => f.kind === "missing_doc_comment");
    // createsUser is a @Test fn — documents itself; the rest are public API
    assert.ok(!docs.some((f) => f.message.includes('"createsUser"')));
    assert.ok(docs.some((f) => f.message.includes('"withReceiver"')));
  });
});
