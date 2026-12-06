// Java adapter tests: inline sources, hand-computed cyclomatic/cognitive.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import Parser = require("web-tree-sitter");
import { javaAdapter, JAVA_WASM } from "../src/languages/java";
import { computeComplexity } from "../src/metrics/complexity";
import { RawFunction, SyntaxNode } from "../src/languages/adapter";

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
    const lang = await Parser.Language.load(path.join(WASM_DIR, JAVA_WASM));
    parser = new Parser();
    parser.setLanguage(lang);
  }
  const tree = parser.parse(src);
  trees.push(tree);
  const map = new Map<string, FnInfo>();
  for (const raw of javaAdapter.discover(tree)) {
    const c = computeComplexity(javaAdapter, raw);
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

describe("java complexity metrics", () => {
  it("if + && bool chain", async () => {
    const m = await analyze(`class A {
    int simple(int a, int b) {
        if (a > 0 && b > 0) {
            return a + b;
        }
        return 0;
    }
}
`);
    const f = one(m, "simple");
    assert.equal(f.cyclomatic, 3); // 1 + if + &&
    assert.equal(f.cognitive, 2); // if(+1) boolseq(+1)
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 2);
    assert.equal(f.params, 2);
    assert.equal(f.raw.kind, "method");
  });

  it("else-if nests (no else_clause node); totals match flat policy", async () => {
    const m = await analyze(`class A {
    int e(int a, int b) {
        if (a > 0) {
            return 1;
        } else if (b > 0) {
            return 2;
        } else {
            return 3;
        }
    }
}
`);
    const f = one(m, "e");
    assert.equal(f.cyclomatic, 3);
    // outer if 1 + nested else-if 2 (final else: no node, no point)
    assert.equal(f.cognitive, 3);
    assert.equal(f.nestingDepth, 2);
    assert.equal(f.returns, 3);
    assert.equal(f.params, 2);
  });

  it("for / enhanced-for / while / do", async () => {
    const m = await analyze(`class A {
    void loops(int n, String[] args) {
        for (int i = 0; i < n; i++) {
        }
        for (String s : args) {
        }
        while (n > 0) {
            n--;
        }
        do {
            n++;
        } while (n < 0);
    }
}
`);
    const f = one(m, "loops");
    assert.equal(f.cyclomatic, 5); // 1 + 4 loops
    assert.equal(f.cognitive, 4);
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 0);
    assert.equal(f.params, 2);
  });

  it("switch groups and ternary", async () => {
    const m = await analyze(`class A {
    int sw(int x) {
        switch (x) {
            case 1:
                return 1;
            default:
                return 0;
        }
    }

    String tern(boolean b) {
        return b ? "yes" : "no";
    }
}
`);
    const sw = one(m, "sw");
    // 1 + switch + case group (default group: 0)
    assert.equal(sw.cyclomatic, 3);
    // switch 1 + case group 2 (no switch-level flattening for Java groups)
    assert.equal(sw.cognitive, 3);
    assert.equal(sw.nestingDepth, 2);
    assert.equal(sw.returns, 2);
    assert.equal(sw.params, 1);
    const tern = one(m, "tern");
    assert.equal(tern.cyclomatic, 2);
    assert.equal(tern.cognitive, 1);
    assert.equal(tern.returns, 1);
  });

  it("constructors: empty exempt, params counted", async () => {
    const m = await analyze(`class B {
    private int x;

    B(int x) {
        this.x = x;
    }

    B() {
    }
}
`);
    const ctors = [...m.values()].filter((f) => f.raw.name === "B");
    assert.equal(ctors.length, 2);
    const withParam = ctors.find((f) => f.params === 1)!;
    const empty = ctors.find((f) => f.params === 0)!;
    assert.equal(withParam.raw.kind, "method");
    // empty constructor is idiomatic, not a stub (mirrors TS exemption)
    assert.deepEqual(javaAdapter.isStubBody(empty.raw), { stub: false, detail: "" });
    assert.deepEqual(javaAdapter.isStubBody(withParam.raw), { stub: false, detail: "" });
  });

  it("empty catch clause detected", async () => {
    const m = await analyze(`class A {
    void tried() {
        try {
            risky();
        } catch (Exception e) {
        }
    }
}
`);
    const f = one(m, "tried");
    assert.equal(f.cyclomatic, 2); // catch adds a path
    assert.equal(f.cognitive, 1);
    const clauses = f.raw.node.descendantsOfType(
      javaAdapter.catchKinds
    ) as SyntaxNode[];
    assert.equal(clauses.length, 1);
    assert.equal(javaAdapter.isEmptyCatch(clauses[0]), true);
  });
});

describe("java completeness", () => {
  it("UnsupportedOperationException throw is a stub", async () => {
    const m = await analyze(`class C {
    int stubbed() {
        throw new UnsupportedOperationException("not yet");
    }

    int done() {
        return 1;
    }
}
`);
    assert.deepEqual(javaAdapter.isStubBody(one(m, "stubbed").raw), {
      stub: true,
      detail: "throws not-implemented",
    });
    assert.deepEqual(javaAdapter.isStubBody(one(m, "done").raw), {
      stub: false,
      detail: "",
    });
  });

  it("expression-bodied lambdas are not stubs", async () => {
    const m = await analyze(`import java.util.function.Function;
class C {
    Function<Integer, Integer> expr = x -> x + 1;
    Function<Integer, Integer> block = x -> { return x + 1; };
    Runnable empty = () -> {};
}
`);
    // Java lambdas are all "<anonymous>": select by source row.
    const lambdas = [...m.values()]
      .filter((f) => f.raw.kind === "lambda")
      .sort((a, b) => a.raw.node.startPosition.row - b.raw.node.startPosition.row);
    assert.equal(lambdas.length, 3);
    assert.deepEqual(javaAdapter.isStubBody(lambdas[0].raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(javaAdapter.isStubBody(lambdas[1].raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(javaAdapter.isStubBody(lambdas[2].raw), {
      stub: true,
      detail: "empty body",
    });
  });
});
