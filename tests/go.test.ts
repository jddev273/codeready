// Go adapter tests: inline sources, hand-computed cyclomatic/cognitive.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import Parser = require("web-tree-sitter");
import { goAdapter, GO_WASM } from "../src/languages/go";
import { computeComplexity } from "../src/metrics/complexity";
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
    const lang = await Parser.Language.load(path.join(WASM_DIR, GO_WASM));
    parser = new Parser();
    parser.setLanguage(lang);
  }
  const tree = parser.parse(src);
  trees.push(tree);
  const map = new Map<string, FnInfo>();
  for (const raw of goAdapter.discover(tree)) {
    const c = computeComplexity(goAdapter, raw);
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

describe("go complexity metrics", () => {
  it("if + && bool chain", async () => {
    const m = await analyze(`package p

func simple(a int, b int) int {
	if a > 0 && b > 0 {
		return a + b
	}
	return 0
}
`);
    const f = one(m, "simple");
    assert.equal(f.cyclomatic, 3); // 1 + if + &&
    assert.equal(f.cognitive, 2); // if(+1) boolseq(+1)
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 2);
    assert.equal(f.params, 2);
    assert.equal(f.raw.kind, "function");
  });

  it("nested ifs and else-if (no else_clause node: else-if nests)", async () => {
    const m = await analyze(`package p

func nested(a int) int {
	if a > 0 {
		if a > 10 {
			return 2
		}
		return 1
	} else if a < 0 {
		return -1
	}
	return 0
}
`);
    const f = one(m, "nested");
    assert.equal(f.cyclomatic, 4); // 1 + 3 ifs
    // outer if 1 + inner if 2 (nested) + else-if 2 (nested, no flat elif)
    assert.equal(f.cognitive, 5);
    assert.equal(f.nestingDepth, 2);
    assert.equal(f.returns, 4);
    assert.equal(f.params, 1);
  });

  it("method with switch: cases score via flow breaks", async () => {
    const m = await analyze(`package p

type Counter struct{ n int }

func (c *Counter) Add(x int) int {
	switch c.n {
	case 1:
		return 1
	case 2:
		return 2
	default:
		return 0
	}
}
`);
    const f = one(m, "Add");
    assert.equal(f.raw.kind, "method");
    assert.equal(f.cyclomatic, 4); // 1 + switch + 2 cases (default: 0)
    // switch 1 + case 2 + case 2 (no switch-level flattening for Go case nodes)
    assert.equal(f.cognitive, 5);
    assert.equal(f.nestingDepth, 2);
    assert.equal(f.returns, 3);
    assert.equal(f.params, 1); // receiver not counted
  });

  it("recursion adds +1 cognitive; range loop", async () => {
    const m = await analyze(`package p

func fact(n int) int {
	if n <= 1 {
		return 1
	}
	return n * fact(n-1)
}

func looped(xs []int) int {
	total := 0
	for _, x := range xs {
		total += x
	}
	return total
}
`);
    const fact = one(m, "fact");
    assert.equal(fact.cyclomatic, 2);
    assert.equal(fact.cognitive, 2); // if + recursion
    assert.equal(fact.returns, 2);
    const looped = one(m, "looped");
    assert.equal(looped.cyclomatic, 2);
    assert.equal(looped.cognitive, 1);
    assert.equal(looped.nestingDepth, 1);
    assert.equal(looped.returns, 1);
    assert.equal(looped.params, 1);
  });

  it("select: communication_case scores, default does not", async () => {
    const m = await analyze(`package p

func sel(ch chan int) int {
	select {
	case v := <-ch:
		return v
	default:
		return -1
	}
}
`);
    const f = one(m, "sel");
    assert.equal(f.cyclomatic, 3); // 1 + select + communication_case
    assert.equal(f.cognitive, 3); // 1 + 2
    assert.equal(f.nestingDepth, 2);
    assert.equal(f.returns, 2);
  });

  it("exported = Uppercase name (Go visibility)", async () => {
    const m = await analyze(`package p

func Exported() {}
func hidden() {}
`);
    assert.equal(one(m, "Exported").raw.exported, true);
    assert.equal(one(m, "hidden").raw.exported, false);
  });
});

describe("go completeness", () => {
  it("panic-not-implemented and empty bodies are stubs", async () => {
    const m = await analyze(`package p

func todo() {
	panic("not implemented")
}

func empty() {
}

func done() int {
	return 1
}
`);
    assert.deepEqual(goAdapter.isStubBody(one(m, "todo").raw), {
      stub: true,
      detail: 'panics "not implemented"',
    });
    assert.deepEqual(goAdapter.isStubBody(one(m, "empty").raw), {
      stub: true,
      detail: "empty body",
    });
    assert.deepEqual(goAdapter.isStubBody(one(m, "done").raw), {
      stub: false,
      detail: "",
    });
  });

  it("placeholder returns: empty slice/map composites only", async () => {
    const rets = (src: string) => {
      const tree = parser.parse(src);
      const fns = goAdapter.discover(tree);
      const out = fns[0].node
        .descendantsOfType(goAdapter.returnKinds)
        .map((r: any) => goAdapter.isPlaceholderReturn(r));
      tree.delete();
      return out;
    };
    assert.deepEqual(
      rets(`package p\nfunc f() []string {\n\treturn []string{}\n}\n`),
      [true]
    );
    assert.deepEqual(
      rets(`package p\nfunc f() map[string]int {\n\treturn map[string]int{}\n}\n`),
      [true]
    );
    assert.deepEqual(
      rets(`package p\nfunc f() []string {\n\treturn nil\n}\n`),
      [false]
    );
    assert.deepEqual(
      rets(`package p\nfunc f() []string {\n\treturn []string{"a"}\n}\n`),
      [false]
    );
  });
});
