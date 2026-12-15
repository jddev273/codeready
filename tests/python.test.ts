import { analyzeFileContent } from "../src/engine";
// Python adapter tests: inline sources, hand-computed cyclomatic/cognitive.
// Counting policy: elif/else are flat breaks (+1, no nesting); comprehension
// clauses and except clauses are flow breaks; match cases score +1 flat via
// extraCyclomatic; self/cls receivers are not parameters.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import Parser = require("web-tree-sitter");
import { pythonAdapter, PYTHON_WASM } from "../src/languages/python";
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
    const lang = await Parser.Language.load(path.join(WASM_DIR, PYTHON_WASM));
    parser = new Parser();
    parser.setLanguage(lang);
  }
  const tree = parser.parse(src);
  trees.push(tree);
  const map = new Map<string, FnInfo>();
  for (const raw of pythonAdapter.discover(tree)) {
    const c = computeComplexity(pythonAdapter, raw);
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

describe("python complexity metrics", () => {
  it("simple if", async () => {
    const m = await analyze(`def m(a):
    if a > 0:
        return 1
    return 0
`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 2);
    assert.equal(f.cognitive, 1);
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 2);
    assert.equal(f.params, 1);
  });

  it("if / elif / else chain (flat scoring)", async () => {
    const m = await analyze(`def m(a):
    if a > 0:
        return 1
    elif a < 0:
        return -1
    else:
        return 0
`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 3);
    // if +1, elif +1 flat, else +1 cognitive only
    assert.equal(f.cognitive, 3);
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 3);
  });

  it("bool chains: and and or with alternation", async () => {
    const and = await analyze(`def m(a, b):
    if a > 0 and b > 0:
        return 1
    return 0
`);
    const fa = one(and, "m");
    assert.equal(fa.cyclomatic, 3);
    assert.equal(fa.cognitive, 2);
    const mixed = await analyze(`def m(a, b, c):
    if a > 0 and b > 0 or c > 0:
        return 1
    return 0
`);
    const fm = one(mixed, "m");
    assert.equal(fm.cyclomatic, 4);
    assert.equal(fm.cognitive, 3); // +1 alternation
  });

  it("loops: for and while", async () => {
    const m = await analyze(`def m(xs):
    for x in xs:
        print(x)
    while ok:
        break
`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 3);
    assert.equal(f.cognitive, 2);
    assert.equal(f.nestingDepth, 1);
  });

  it("match: cases score +1 flat", async () => {
    const m = await analyze(`def m(v):
    match v:
        case 1:
            return "one"
        case _:
            return "other"
`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 3);
    assert.equal(f.cognitive, 2);
    assert.equal(f.returns, 2);
  });

  it("ternary adds one", async () => {
    const m = await analyze(`def m(a, b):
    return a if a > b else b
`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 2);
    assert.equal(f.cognitive, 1);
    assert.equal(f.returns, 1);
  });

  it("nested ifs", async () => {
    const m = await analyze(`def m():
    if a:
        if b:
            x()
`);
    const f = one(m, "m");
    assert.equal(f.cyclomatic, 3);
    assert.equal(f.cognitive, 3);
    assert.equal(f.nestingDepth, 2);
  });
});

describe("python discovery", () => {
  it("functions, methods, lambdas; privacy and decorators tracked", async () => {
    const m = await analyze(`def top():
    pass

def _private():
    pass

class A:
    def method(self):
        pass

    def _hidden(self):
        pass

    @staticmethod
    def sm():
        pass

@app.route("/x")
def wired():
    pass

f = lambda x: x + 1
`);
    const names = [...m.values()]
      .map((f) => `${f.raw.kind}:${f.raw.name}`)
      .sort();
    assert.deepEqual(names, [
      "function:_private",
      "function:top",
      "function:wired",
      "lambda:f",
      "method:_hidden",
      "method:method",
      "method:sm",
    ].sort());
    const byName = (n: string) => [...m.values()].find((f) => f.raw.name === n)!;
    assert.equal(byName("top").raw.exported, true);
    assert.equal(byName("_private").raw.exported, false);
    assert.equal(byName("method").raw.exported, true);
    assert.equal(byName("_hidden").raw.exported, false);
    assert.equal(byName("sm").raw.exported, true);
    // decorated module functions are wired by name elsewhere — never unused
    assert.equal(byName("wired").raw.exported, true);
    assert.deepEqual(byName("wired").raw.decorators, ["route"]);
    assert.deepEqual(byName("sm").raw.decorators, ["staticmethod"]);
    assert.equal(byName("f").raw.exported, false);
  });

  it("methods of private classes are not public surface", async () => {
    const m = await analyze(`class _Private:
    def method(self):
        pass

class Pub:
    def method(self):
        pass
`);
    const methods = [...m.values()].filter((f) => f.raw.name === "method");
    assert.equal(methods.length, 2);
    // _Private.method is not public surface; Pub.method is
    assert.deepEqual(
      methods.map((f) => f.raw.exported).sort(),
      [false, true]
    );
  });
});

describe("python params", () => {
  it("counts splats; self skipped; boolean flags typed and defaulted", async () => {
    const m = await analyze(`class A:
    def m(self, a, b: bool, verbose=False, *args, mode="x", **kwargs):
        pass

    @classmethod
    def make(cls, x):
        pass

def pos(a, b, /, c):
    pass
`);
    const fm = one(m, "m");
    assert.equal(fm.params, 6); // self skipped; *args/**kwargs counted
    const infos = pythonAdapter.paramInfo(fm.raw);
    assert.deepEqual(
      infos.map((p) => p.name),
      ["a", "b", "verbose", "args", "mode", "kwargs"]
    );
    assert.deepEqual(
      infos.map((p) => p.booleanFlag),
      [false, true, true, false, false, false]
    );
    assert.equal(one(m, "make").params, 1); // cls skipped
    assert.equal(one(m, "pos").params, 3); // / separator skipped
  });
});

describe("python stubs", () => {
  it("exempts overload declarations and still flags the implementation stub", async () => {
    const result = await analyzeFileContent({
      absPath: path.resolve("example.py"),
      root: process.cwd(),
      config: {},
      source: `import typing as t
@t.overload
def convert(value: int) -> str:
    ...
def convert(value):
    ...
`,
    });
    assert.deepEqual(result.findings.filter((f) => f.kind === "stub").map((f) => f.line), [5]);
  });

  it("pass, ..., NotImplementedError, docstring-only; abstract and intent exempt", async () => {
    const m = await analyze(`def empty():
    pass

def dots():
    ...

def not_impl():
    raise NotImplementedError("later")

def doc_only():
    """Does the thing."""

def full():
    return 1

import abc
class B:
    @abc.abstractmethod
    def am(self):
        pass

def intent():
    # deliberately empty: interface requires it
    pass
`);
    assert.deepEqual(pythonAdapter.isStubBody(one(m, "empty").raw), {
      stub: true,
      detail: "pass-only body",
    });
    assert.deepEqual(pythonAdapter.isStubBody(one(m, "dots").raw), {
      stub: true,
      detail: "... body",
    });
    assert.deepEqual(pythonAdapter.isStubBody(one(m, "not_impl").raw), {
      stub: true,
      detail: "raises NotImplementedError",
    });
    assert.deepEqual(pythonAdapter.isStubBody(one(m, "doc_only").raw), {
      stub: true,
      detail: "docstring-only body",
    });
    assert.deepEqual(pythonAdapter.isStubBody(one(m, "full").raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(pythonAdapter.isStubBody(one(m, "am").raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(pythonAdapter.isStubBody(one(m, "intent").raw), {
      stub: false,
      detail: "",
    });
  });

  it("an ordinary descriptive comment does NOT exempt a pass-only body", async () => {
    const m = await analyze(`def pay():
    # Handle payment processing.
    pass
`);
    assert.deepEqual(pythonAdapter.isStubBody(one(m, "pay").raw), {
      stub: true,
      detail: "pass-only body",
    });
  });
});

describe("python catches", () => {
  it("empty except flagged incl. except*; non-empty and documented not", async () => {
    const m = await analyze(`def m():
    try:
        a()
    except ValueError:
        pass
    try:
        b()
    except Exception as e:
        log(e)
    try:
        c()
    except* KeyError:
        # best effort: ignore
        pass
`);
    const tree = trees[trees.length - 1];
    const clauses: SyntaxNode[] = [];
    const walk = (n: SyntaxNode): void => {
      const t = n.type as string;
      if (t === "except_clause" || t === "except_group_clause") clauses.push(n);
      for (const c of n.namedChildren as SyntaxNode[]) walk(c);
    };
    walk(tree.rootNode);
    assert.equal(clauses.length, 3);
    assert.equal((clauses[2].type as string), "except_group_clause");
    assert.equal(pythonAdapter.isEmptyCatch(clauses[0]), true);
    assert.equal(pythonAdapter.isEmptyCatch(clauses[1]), false);
    assert.equal(pythonAdapter.isEmptyCatch(clauses[2]), false);
  });
});

describe("python doc comments", () => {
  it("leading # comment or docstring; private exempt from surface", async () => {
    const m = await analyze(`# Does something useful.
def documented():
    pass

def undocumented():
    pass

def _internal():
    pass

class Documented:
    """A documented class."""
    def method_ok(self):
        """Fine."""
        pass
    def method_bare(self):
        pass

class Bare:
    pass
`);
    assert.equal(pythonAdapter.hasDocComment(one(m, "documented").raw.node), true);
    assert.equal(pythonAdapter.hasDocComment(one(m, "undocumented").raw.node), false);
    const tree = trees[trees.length - 1];
    const classNode = (name: string): SyntaxNode => {
      const hit = (tree.rootNode.descendantsOfType("class_definition") as SyntaxNode[]).find(
        (c) => nodeText(c.childForFieldName("name")!) === name
      );
      assert.ok(hit, `class ${name} found`);
      return hit!;
    };
    assert.equal(pythonAdapter.hasDocComment(classNode("Documented")), true);
    assert.equal(pythonAdapter.hasDocComment(one(m, "method_ok").raw.node), true);
    assert.equal(pythonAdapter.hasDocComment(one(m, "method_bare").raw.node), false);
    assert.equal(pythonAdapter.hasDocComment(classNode("Bare")), false);
  });

  it("exportedTypes finds public classes only", async () => {
    if (!parser) throw new Error("no parser");
    const tree = parser.parse(`class Pub:
    pass

class _Internal:
    pass
`);
    trees.push(tree);
    const types = pythonAdapter.exportedTypes(tree);
    assert.deepEqual(
      types.map((t) => `${t.kind}:${t.name}`),
      ["class:Pub"]
    );
  });
});

describe("python numbers", () => {
  it("integers, floats, hex, separators", async () => {
    if (!parser) throw new Error("no parser");
    const tree = parser.parse(`def m():
    a = 42
    b = 1_000
    c = 0x10
    d = 3.14
    e = 2.5e3
`);
    trees.push(tree);
    const vals: number[] = [];
    const walk = (n: SyntaxNode): void => {
      const t = n.type as string;
      if (t === "integer" || t === "float") {
        vals.push(pythonAdapter.numberValue(n)!);
      }
      for (const c of n.namedChildren as SyntaxNode[]) walk(c);
    };
    walk(tree.rootNode);
    assert.deepEqual(vals, [42, 1000, 16, 3.14, 2500]);
  });

  it("UPPER_SNAKE assignment target is a named constant", async () => {
    if (!parser) throw new Error("no parser");
    const tree = parser.parse(`MAX_RETRIES = 5
max_retries = 6
def m():
    LOCAL = 7
    plain = 9
`);
    trees.push(tree);
    const results: Array<[string, boolean]> = [];
    const walk = (n: SyntaxNode): void => {
      if ((n.type as string) === "integer") {
        results.push([nodeText(n), pythonAdapter.isNamedConstant(n)]);
      }
      for (const c of n.namedChildren as SyntaxNode[]) walk(c);
    };
    walk(tree.rootNode);
    assert.deepEqual(results, [
      ["5", true], // MAX_RETRIES
      ["6", false], // max_retries
      ["7", true], // LOCAL
      ["9", false], // plain
    ]);
  });
});

describe("python placeholder returns", () => {
  it("guard-clause returns are not placeholders; top-level empty returns are", async () => {
    if (!parser) {
      await Parser.init();
      const lang = await Parser.Language.load(path.join(WASM_DIR, PYTHON_WASM));
      parser = new Parser();
      parser.setLanguage(lang);
    }
    const tree = parser.parse(`def guarded(ok):
    if not ok:
        return []
    return ["a"]

def bare():
    return []

def caught():
    try:
        return compute()
    except ValueError:
        return []
`);
    trees.push(tree);
    const rets = (name: string): boolean[] => {
      const fn = [...pythonAdapter.discover(tree)].find((r) => r.name === name)!;
      return (fn.node.descendantsOfType(pythonAdapter.returnKinds) as SyntaxNode[])
        .filter((r) => !insideNestedFunction(r, fn.node, pythonAdapter.functionKinds))
        .map((r) => pythonAdapter.isPlaceholderReturn(r));
    };
    assert.deepEqual(rets("guarded"), [false, false]);
    assert.deepEqual(rets("bare"), [true]);
    // except: return [] is an error-path early return, not a placeholder
    assert.deepEqual(rets("caught"), [false, false]);
  });
});

describe("python poor_name opt-out", () => {
  it("adapter opts out of poor_name", () => {
    assert.equal(pythonAdapter.skipPoorName, true);
  });
});

describe("python param carve-outs", () => {
  it("self not counted; bool default is a flag; decorated fns are exported", async () => {
    const { analyzeCleanCode } = await import("../src/metrics/cleancode.js");
    const src = [
      "from flask import Flask",
      "app = Flask(__name__)",
      "class A:",
      "    def ok(self, a, b, c):", // 3 real params: no many_params
      "        pass",
      "    def with_flag(self, verbose=False):", // bool default: still a flag
      "        pass",
      "@app.route('/x')",
      "def wired(a, b, c, d, e):", // decorated: exported, 5 params still many
      "    pass",
      "",
    ].join("\n");
    await Parser.init();
    const lang = await Parser.Language.load(path.join(WASM_DIR, PYTHON_WASM));
    const p = new Parser();
    p.setLanguage(lang);
    const tree = p.parse(src);
    trees.push(tree);
    const fns = pythonAdapter.discover(tree).map((raw, i) => ({
      raw,
      id: `t.py::${raw.name}#${i}`,
      loc: 3,
      cyclomatic: 1,
      cognitive: 1,
    }));
    const findings = await analyzeCleanCode({
      adapter: pythonAdapter,
      tree,
      file: "t.py",
      functions: fns,
    });
    const flags = findings.filter((f) => f.kind === "flag_argument");
    assert.equal(flags.length, 1);
    assert.ok(flags[0].message.includes('"verbose"'));
    assert.ok(flags[0].message.includes('"with_flag"'));
    const many = findings.filter((f) => f.kind === "many_params");
    assert.equal(many.length, 1); // wired only; ok() has 3 (self skipped)
    assert.ok(many[0].message.includes('"wired"'));
    const wired = fns.find((f) => f.raw.name === "wired")!;
    assert.equal(wired.raw.exported, true);
  });
});
