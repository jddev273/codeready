// PHP adapter tests: inline sources, hand-computed cyclomatic/cognitive.
// Grammar notes (verified against tree-sitter-php.wasm, see src/languages/php.ts):
// - `elseif` (one word) is else_if_clause: flat +1/+1. `else if` (two words)
//   is else_clause > if_statement: shared hardcoded flat path (+1/+1).
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import Parser = require("web-tree-sitter");
import { phpAdapter, PHP_WASM } from "../src/languages/php";
import { computeComplexity } from "../src/metrics/complexity";
import { analyzeCompleteness } from "../src/completeness";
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

async function getParser(): Promise<any> {
  if (!parser) {
    await Parser.init();
    const lang = await Parser.Language.load(path.join(WASM_DIR, PHP_WASM));
    parser = new Parser();
    parser.setLanguage(lang);
  }
  return parser;
}

async function analyze(src: string): Promise<Map<string, FnInfo>> {
  const p = await getParser();
  const tree = p.parse(src);
  trees.push(tree);
  const map = new Map<string, FnInfo>();
  for (const raw of phpAdapter.discover(tree)) {
    const c = computeComplexity(phpAdapter, raw);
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

describe("php complexity metrics", () => {
  it("if + && bool chain", async () => {
    const m = await analyze(`<?php
function simple(int $a, int $b): int {
    if ($a > 0 && $b > 0) {
        return $a + $b;
    }
    return 0;
}
`);
    const f = one(m, "simple");
    assert.equal(f.cyclomatic, 3); // 1 + if + &&
    // tree-sitter-php exposes a `condition` field on if_statement, so the
    // walker's condition-flattening fires: same scores as the TS adapter.
    assert.equal(f.cognitive, 2); // if(+1) &&(+1 flat)
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 2);
    assert.equal(f.params, 2);
    assert.equal(f.raw.kind, "function");
    assert.equal(f.raw.exported, false);
  });

  it("elseif (one word) is a flat break: +1/+1", async () => {
    const m = await analyze(`<?php
function nested(int $a): int {
    if ($a > 0) {
        return 2;
    } elseif ($a < 0) {
        return -1;
    } else {
        return 0;
    }
}
`);
    const f = one(m, "nested");
    assert.equal(f.cyclomatic, 3); // 1 + if + elseif (else: no path)
    assert.equal(f.cognitive, 3); // if + elseif + else, all flat
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 3);
  });

  it("else if (two words) takes the shared flat-elif path", async () => {
    const m = await analyze(`<?php
function eif(int $a): int {
    if ($a > 0) {
        return 1;
    } else if ($a < 0) {
        return -1;
    }
    return 0;
}
`);
    const f = one(m, "eif");
    assert.equal(f.cyclomatic, 3);
    assert.equal(f.cognitive, 2); // if + flat else-if
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 3);
  });

  it("switch cases and match arms score like their TS counterparts", async () => {
    const m = await analyze(`<?php
class Counter {
    private int $n = 0;
    public function add(int $x): int {
        switch ($this->n) {
            case 1:
                return 1;
            case 2:
                return 2;
            default:
                return 0;
        }
    }
    public function pick(int $v): string {
        return match ($v) {
            1 => "one",
            2 => "two",
            default => "other",
        };
    }
}
`);
    const add = one(m, "add");
    assert.equal(add.raw.kind, "method");
    assert.equal(add.raw.exported, true);
    assert.equal(add.cyclomatic, 4); // 1 + switch + 2 cases
    assert.equal(add.cognitive, 5); // switch 1 + case 2 + case 2
    assert.equal(add.nestingDepth, 2);
    assert.equal(add.returns, 3);
    const pick = one(m, "pick");
    assert.equal(pick.cyclomatic, 4); // 1 + match + 2 arms
    assert.equal(pick.cognitive, 5);
    assert.equal(pick.nestingDepth, 2);
    assert.equal(pick.returns, 1);
  });

  it("ternary, foreach, try/catch", async () => {
    const m = await analyze(`<?php
function t(int $x): int {
    $v = $x > 0 ? 1 : -1;
    foreach ([1, 2, 3] as $i) {
        $v += $i;
    }
    try {
        risky();
    } catch (\\Exception $e) {
        log($e);
    }
    return $v;
}
`);
    const f = one(m, "t");
    assert.equal(f.cyclomatic, 4); // 1 + ternary + foreach + catch
    assert.equal(f.cognitive, 3); // ternary 1 + foreach 1 + catch 1
    assert.equal(f.nestingDepth, 1);
    assert.equal(f.returns, 1);
    assert.equal(f.params, 1);
  });

  it("recursion via $this->method() adds +1 cognitive", async () => {
    const m = await analyze(`<?php
class F {
    public function fact(int $n): int {
        if ($n <= 1) {
            return 1;
        }
        return $n * $this->fact($n - 1);
    }
}
`);
    const f = one(m, "fact");
    assert.equal(f.cyclomatic, 2);
    assert.equal(f.cognitive, 2); // if + recursion
    assert.equal(f.returns, 2);
  });

  it("discovery: functions, methods, lambdas, arrows, params", async () => {
    const m = await analyze(`<?php
function topLevel(int $a, string ...$rest): int { return $a; }
class A {
    public function __construct(private string $who = "x") {}
    public static function make(): self { return new self(); }
}
$anon = function ($p) use ($q) { return $p; };
$arrow = fn($p) => $p * 2;
`);
    const top = one(m, "topLevel");
    assert.equal(top.raw.kind, "function");
    assert.equal(top.params, 2); // simple + variadic
    const ctor = one(m, "__construct");
    assert.equal(ctor.raw.kind, "method");
    assert.equal(ctor.params, 1); // property promotion counts
    const anon = one(m, "anon");
    assert.equal(anon.raw.kind, "lambda");
    const arrow = one(m, "arrow");
    assert.equal(arrow.raw.kind, "arrow");
  });

  it("callName across the three PHP call shapes", async () => {
    const p = await getParser();
    const tree = p.parse(`<?php
function c(): void {
    $this->foo(1);
    foo();
    \\strlen("x");
    A::make();
}
`);
    trees.push(tree);
    const names = new Map<string, string | null>();
    for (const call of tree.rootNode.descendantsOfType(
      phpAdapter.callKinds
    ) as any[]) {
      names.set(`${call.type}:${call.startPosition.row}`, phpAdapter.callName(call));
    }
    const vals = [...names.values()];
    assert.deepEqual(vals.sort(), ["foo", "foo", "make", "strlen"]);
  });
});

describe("php completeness", () => {
  it("stubs: empty body, throws not-implemented; __construct/abstract/intent exempt", async () => {
    const m = await analyze(`<?php
abstract class B {
    abstract public function run(): void;
}
class C extends B {
    public function __construct(private string $x = "") {}
    public function run(): void {
        throw new \\RuntimeException("not implemented");
    }
    public function empty(): void {
    }
    public function noop(): void {
        // deliberate no-op
    }
    public function done(): int {
        return 1;
    }
}
`);
    // two methods named "run": abstract (no body) and concrete (stub)
    const runs = [...m.values()].filter((f) => f.raw.name === "run");
    assert.equal(runs.length, 2);
    const abstractRun = runs.find((f) => phpAdapter.bodyOf(f.raw) === null);
    const concreteRun = runs.find((f) => phpAdapter.bodyOf(f.raw) !== null);
    assert.ok(abstractRun && concreteRun);
    assert.deepEqual(phpAdapter.isStubBody(abstractRun.raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(phpAdapter.isStubBody(concreteRun.raw), {
      stub: true,
      detail: "throws not-implemented",
    });
    assert.deepEqual(phpAdapter.isStubBody(one(m, "empty").raw), {
      stub: true,
      detail: "empty body",
    });
    // abstract methods have no body node at all — not stubs (covered above)
    assert.deepEqual(phpAdapter.isStubBody(one(m, "__construct").raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(phpAdapter.isStubBody(one(m, "noop").raw), {
      stub: false,
      detail: "",
    });
    assert.deepEqual(phpAdapter.isStubBody(one(m, "done").raw), {
      stub: false,
      detail: "",
    });
  });

  it("empty catch variants", async () => {
    const p = await getParser();
    const tree = p.parse(`<?php
function f(): void {
    try { a(); } catch (\\Exception $e) {}
    try { b(); } catch (\\Exception $e) {
        // deliberate no-op
    }
    try { c(); } catch (\\Exception $e) {
        log($e);
    }
}
`);
    trees.push(tree);
    const clauses = tree.rootNode.descendantsOfType(
      phpAdapter.catchKinds
    ) as any[];
    assert.equal(clauses.length, 3);
    assert.equal(phpAdapter.isEmptyCatch(clauses[0]), true);
    assert.equal(phpAdapter.isEmptyCatch(clauses[1]), false); // intent comment
    assert.equal(phpAdapter.isEmptyCatch(clauses[2]), false);
  });

  it("placeholder returns: null/false/[] only", async () => {
    const p = await getParser();
    const check = (body: string): boolean[] => {
      const tree = p.parse(`<?php\nfunction f(): mixed {\n${body}\n}\n`);
      const fn = phpAdapter.discover(tree)[0];
      const out = (fn.node.descendantsOfType(phpAdapter.returnKinds) as any[]).map(
        (r) => phpAdapter.isPlaceholderReturn(r)
      );
      tree.delete();
      return out;
    };
    assert.deepEqual(check(`    return null;`), [true]);
    assert.deepEqual(check(`    return false;`), [true]);
    assert.deepEqual(check(`    return [];`), [true]);
    assert.deepEqual(check(`    return 0;`), [false]);
    assert.deepEqual(check(`    return "x";`), [false]);
    assert.deepEqual(check(`    return new Foo();`), [false]);
  });

  it("end-to-end through analyzeCompleteness: satd, stubs, empty catch, placeholder", async () => {
    const p = await getParser();
    const src = `<?php
// TODO: refactor this module
class S {
    public function stubbed(): void {
        throw new \\RuntimeException("not implemented");
    }
    public function empty(): void {
    }
    public function fine(): int {
        return 1;
    }
    public function risky(): void {
        try {
            work();
        } catch (\\Exception $e) {
        }
    }
    public function placeholder(): ?string {
        $a = 1;
        $b = 2;
        $c = 3;
        $d = 4;
        $e = 5;
        $f = 6;
        if ($a) { return null; }
        return "x";
    }
}
/* FIXME: broken */
`;
    const tree = p.parse(src);
    trees.push(tree);
    const fns = phpAdapter.discover(tree).map((raw) => {
      const c = computeComplexity(phpAdapter, raw);
      return { raw, id: `test.php::${raw.name}`, loc: c.loc };
    });
    const res = analyzeCompleteness({ adapter: phpAdapter, tree, file: "test.php", functions: fns });
    const byKind = (k: string) => res.findings.filter((f) => f.kind === k);
    assert.equal(byKind("satd").length, 2); // to-do + fix-me comments
    assert.equal(byKind("stub").length, 2); // stubbed + empty
    assert.equal(byKind("empty_catch").length, 1);
    assert.equal(byKind("placeholder_return").length, 1);
  });
});
