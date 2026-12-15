// Rust adapter tests: inline sources, hand-computed cyclomatic/cognitive.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import Parser = require("web-tree-sitter");
import { rustAdapter, RUST_WASM } from "../src/languages/rust";
import { computeComplexity } from "../src/metrics/complexity";
import { analyzeFileContent } from "../src/engine";
import { RawFunction } from "../src/languages/adapter";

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
    const lang = await Parser.Language.load(path.join(WASM_DIR, RUST_WASM));
    parser = new Parser();
    parser.setLanguage(lang);
  }
  const tree = parser.parse(src);
  trees.push(tree);
  const map = new Map<string, FnInfo>();
  for (const raw of rustAdapter.discover(tree)) {
    const c = computeComplexity(rustAdapter, raw);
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

describe("rust complexity metrics", () => {
  it("if + && + else", async () => {
    const m = await analyze(`fn simple(a: i32, b: i32) -> i32 {
    if a > 0 && b > 0 {
        a + b
    } else {
        0
    }
}
`);
    const f = one(m, "simple");
    assert.equal(f.cyclomatic, 3); // 1 + if + &&
    // if(+1) boolseq(+1) else(+1): Rust tail-expr style, no returns
    assert.equal(f.cognitive, 3);
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 0);
    assert.equal(f.params, 2);
  });

  it("for/while/match: arms score via flow breaks", async () => {
    const m = await analyze(`fn classify(n: i32) -> i32 {
    let mut x = 0;
    for i in 0..n {
        x += i;
    }
    while x > 100 {
        x -= 1;
    }
    match x {
        0 => 0,
        _ => 1,
    }
}
`);
    const f = one(m, "classify");
    // 1 + for + while + match + 2 arms
    assert.equal(f.cyclomatic, 6);
    // for 1 + while 1 + match 1 + arm 2 + arm 2 (no switch-level flattening)
    assert.equal(f.cognitive, 7);
    assert.equal(f.nestingDepth, 2);
    assert.equal(f.returns, 0);
    assert.equal(f.params, 1);
  });

  it("? operator scores like a ternary (+1 cc)", async () => {
    const m = await analyze(`fn q(x: Option<i32>) -> Option<i32> {
    let y = x?;
    y
}
`);
    const f = one(m, "q");
    assert.equal(f.cyclomatic, 2);
    assert.equal(f.cognitive, 1);
    assert.equal(f.returns, 0);
    assert.equal(f.params, 1);
  });

  it("else-if: no flat-elif path for if_expression (documented)", async () => {
    const m = await analyze(`fn e(a: i32, b: i32) -> i32 {
    if a > 0 {
        1
    } else if b > 0 {
        2
    } else {
        3
    }
}
`);
    const f = one(m, "e");
    assert.equal(f.cyclomatic, 3);
    // if 1 + else_clause 1 + nested if_expression 2 + else 1
    assert.equal(f.cognitive, 5);
    assert.equal(f.nestingDepth, 2);
  });

  it("methods, visibility, and test attributes", async () => {
    const m = await analyze(`struct Counter {
    n: i32,
}

impl Counter {
    fn add(&mut self, x: i32) -> i32 {
        self.n + x
    }
}

fn private_fn() -> i32 {
    1
}

pub fn public_fn() -> i32 {
    2
}

#[test]
fn my_test() {
    assert!(true);
}
`);
    const add = one(m, "add");
    assert.equal(add.raw.kind, "method");
    assert.equal(add.params, 1); // &self skipped
    assert.equal(add.raw.exported, false); // no pub: internal helper, not public surface
    assert.equal(one(m, "private_fn").raw.exported, false);
    assert.equal(one(m, "public_fn").raw.exported, true);
    const t = one(m, "my_test");
    assert.deepEqual(t.raw.decorators, ["test"]);
    assert.equal(t.raw.exported, true);
  });
});

describe("rust completeness", () => {
  it("todo!/unimplemented! and empty bodies are stubs", async () => {
    const m = await analyze(`fn todo_fn() {
    todo!("later")
}

fn unimpl_fn() -> i32 {
    unimplemented!()
}

fn empty_fn() {
}

fn done_fn() -> i32 {
    1
}
`);
    assert.deepEqual(rustAdapter.isStubBody(one(m, "todo_fn").raw), {
      stub: true,
      detail: "todo!/unimplemented! macro",
    });
    assert.deepEqual(rustAdapter.isStubBody(one(m, "unimpl_fn").raw), {
      stub: true,
      detail: "todo!/unimplemented! macro",
    });
    assert.deepEqual(rustAdapter.isStubBody(one(m, "empty_fn").raw), {
      stub: true,
      detail: "empty body",
    });
    assert.deepEqual(rustAdapter.isStubBody(one(m, "done_fn").raw), {
      stub: false,
      detail: "",
    });
  });

  it("expression-bodied closures are not stubs", async () => {
    const m = await analyze(`fn f() {
    let proj = |(_, r): (i32, i32)| r;
    let add = |a: i32, b: i32| a + b;
    let block_ok = |x: i32| { x + 1 };
    let block_empty = |x: i32| {};
    let lazy = |x: i32| todo!("later");
}
`);
    // Regression check: `.map(|(_, r)| r)` was previously flagged "empty body".
    assert.deepEqual(rustAdapter.isStubBody(one(m, "proj").raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(rustAdapter.isStubBody(one(m, "add").raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(rustAdapter.isStubBody(one(m, "block_ok").raw), {
      stub: false,
      detail: "",
    });
    // Empty block bodies and bare placeholder macros remain stubs.
    assert.deepEqual(rustAdapter.isStubBody(one(m, "block_empty").raw), {
      stub: true,
      detail: "empty body",
    });
    assert.deepEqual(rustAdapter.isStubBody(one(m, "lazy").raw), {
      stub: true,
      detail: "todo!/unimplemented! macro",
    });
  });
});


it("ignores a documented todo macro and keeps prose debt markers and actual stubs", async () => {
  const result = await analyzeFileContent({
    absPath: path.resolve("example.rs"),
    root: process.cwd(),
    config: {},
    source: "/// ```\n/// todo!()\n/// ```\n/// TODO: add an example\nfn missing() { todo!() }\n",
  });
  assert.deepEqual(result.findings.filter((f) => f.kind === "satd").map((f) => f.line), [4]);
  assert.equal(result.findings.filter((f) => f.kind === "stub").length, 1);
});
