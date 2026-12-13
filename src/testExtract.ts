// Test-structure extraction: one parsed test file becomes a profile of
// its test cases and their assertions, each assertion carrying a form
// and a strength from the per-framework tables below. Strength is the
// vocabulary the weakening comparison speaks: 3 pins a value down
// (equality, exact length), 2 checks a property of it, 1 only asks that
// something exists or is truthy. Unknown forms default to 2 — neutral,
// never a weakening source or target on their own.
import { LanguageId } from "./model";
import { SyntaxNode, SyntaxTree, nodeId, nodeText } from "./languages/adapter";

/** One assertion occurrence: its normalized form and table strength. */
export interface AssertionHit {
  form: string;
  display: string;
  strength: number;
}

/** One test case in one version of a file. */
export interface TestCaseProfile {
  /** Qualified identity within the file (describe path / class prefix included). */
  name: string;
  line: number;
  assertions: AssertionHit[];
  /** Body carries its cases in a loop or table, so per-test counts mean little. */
  hasTable: boolean;
  /** Identifiers the body calls directly (helper-relocation evidence). */
  calledNames: string[];
}

/** Everything the weakening comparison needs from one version of a file. */
export interface TestFileProfile {
  tests: TestCaseProfile[];
  /** Assertion counts of same-file non-test functions, by name. */
  helperAssertions: Map<string, number>;
  /** Every assertion in the file, in tests and helpers alike. */
  totalAssertions: number;
}

const JS_MATCHER_STRENGTH: Record<string, number> = {
  toBe: 3, toEqual: 3, toStrictEqual: 3, toHaveLength: 3, toContainEqual: 3,
  toThrow: 2, toThrowError: 2, toMatchObject: 2, toHaveProperty: 2, toContain: 2,
  toMatch: 2, toBeGreaterThan: 2, toBeGreaterThanOrEqual: 2, toBeLessThan: 2,
  toBeLessThanOrEqual: 2, toBeCloseTo: 2, toBeInstanceOf: 2, toBeNull: 2,
  toBeUndefined: 2, toBeNaN: 2, toHaveBeenCalledTimes: 2, toHaveBeenCalledWith: 2,
  toHaveBeenCalled: 2, toHaveReturned: 2, toHaveReturnedWith: 2,
  toBeTruthy: 1, toBeFalsy: 1, toBeDefined: 1,
};

const NODE_ASSERT_STRENGTH: Record<string, number> = {
  strictEqual: 3, deepStrictEqual: 3, deepEqual: 3,
  equal: 2, notEqual: 2, notStrictEqual: 2, notDeepStrictEqual: 2,
  throws: 2, doesNotThrow: 2, match: 2, ifError: 2,
  ok: 1,
};

const PY_UNITTEST_STRENGTH: Record<string, number> = {
  assertEqual: 3, assertDictEqual: 3, assertListEqual: 3, assertTupleEqual: 3,
  assertSetEqual: 3, assertAlmostEqual: 3, assertCountEqual: 3,
  assertIn: 2, assertNotIn: 2, assertIsInstance: 2, assertNotIsInstance: 2,
  assertGreater: 2, assertGreaterEqual: 2, assertLess: 2, assertLessEqual: 2,
  assertRaises: 2, assertRaisesRegex: 2, assertIsNone: 2, assertRegex: 2,
  assertNotRegex: 2, assertWarns: 2,
  assertTrue: 1, assertFalse: 1, assertIsNotNone: 1,
};

const GO_TESTIFY_STRENGTH: Record<string, number> = {
  Equal: 3, EqualValues: 3, ElementsMatch: 3, Len: 3, EqualError: 3, Exactly: 3,
  Error: 2, NoError: 2, ErrorContains: 2, ErrorIs: 2, ErrorAs: 2, Contains: 2,
  Greater: 2, GreaterOrEqual: 2, Less: 2, LessOrEqual: 2, IsType: 2, Nil: 2,
  NotEqual: 2, Zero: 2, NotZero: 2, Same: 2, NotSame: 2, Subset: 2,
  True: 1, False: 1, NotNil: 1, NotEmpty: 1,
};

const GO_T_FAILURES = new Set(["Error", "Errorf", "Fatal", "Fatalf", "Fail", "FailNow"]);
const JS_CHAIN_MODIFIERS = new Set(["resolves", "rejects", "not"]);
const JS_LOOP_KINDS = ["for_statement", "for_in_statement", "for_of_statement", "while_statement", "do_statement"];

function descendants(node: SyntaxNode, kind: string): SyntaxNode[] {
  return node.descendantsOfType(kind) as SyntaxNode[];
}

function field(node: SyntaxNode, name: string): SyntaxNode | null {
  return node.childForFieldName(name) as SyntaxNode | null;
}

function ancestors(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  let cur = node.parent as SyntaxNode | null;
  while (cur) {
    out.push(cur);
    cur = cur.parent as SyntaxNode | null;
  }
  return out;
}

/** Collect descendants of `root` whose type is in `kinds`, never descending into a boundary node. */
function collectBounded(ctx: {
  root: SyntaxNode;
  kinds: ReadonlySet<string>;
  boundary: ReadonlySet<string>;
  visit: (node: SyntaxNode) => void;
}): void {
  const walk = (node: SyntaxNode): void => {
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i) as SyntaxNode;
      if (ctx.boundary.has(child.type)) continue;
      if (ctx.kinds.has(child.type)) ctx.visit(child);
      walk(child);
    }
  };
  walk(ctx.root);
}

// ---------------------------------------------------------------- JS/TS

type JsCallClass = { root: string; eachForm: boolean } | null;

/** The framework root a call hangs off (`it`, `test`, `describe`, `expect`, ...), if any. */
function jsCalleeRoot(call: SyntaxNode): JsCallClass {
  const fn = field(call, "function");
  if (!fn) return null;
  if (fn.type === "identifier") return { root: nodeText(fn), eachForm: false };
  if (fn.type === "call_expression") return jsEachForm(fn);
  if (fn.type === "member_expression") {
    const object = field(fn, "object");
    if (!object) return null;
    if (object.type === "identifier") return { root: nodeText(object), eachForm: false };
    if (object.type === "call_expression") return jsEachForm(object);
  }
  return null;
}

/** `it.each([...])` used as a callee factory: the inner call is the marker. */
function jsEachForm(inner: SyntaxNode): JsCallClass {
  const fn = field(inner, "function");
  if (!fn || fn.type !== "member_expression") return null;
  const object = field(fn, "object");
  const property = field(fn, "property");
  if (!object || object.type !== "identifier" || !property) return null;
  const root = nodeText(object);
  return root === "it" || root === "test" ? { root, eachForm: nodeText(property) === "each" } : null;
}

function isJsTestCall(call: SyntaxNode): boolean {
  const cls = jsCalleeRoot(call);
  return cls !== null && (cls.root === "it" || cls.root === "test");
}

function isJsDescribeCall(call: SyntaxNode): boolean {
  return jsCalleeRoot(call)?.root === "describe";
}

/** The literal name a test/describe call was given, or null when it is not a plain string. */
function jsCallName(call: SyntaxNode): string | null {
  const args = field(call, "arguments");
  if (!args || args.namedChildCount === 0) return null;
  const first = args.namedChild(0) as SyntaxNode;
  if (first.type === "string") {
    const fragment = first.namedChildren.find((c) => c.type === "string_fragment");
    return fragment ? nodeText(fragment) : "";
  }
  if (first.type === "template_string") return nodeText(first).slice(1, -1);
  return null;
}

function jsCallback(call: SyntaxNode): SyntaxNode | null {
  const args = field(call, "arguments");
  if (!args) return null;
  for (let i = args.namedChildCount - 1; i >= 0; i--) {
    const child = args.namedChild(i) as SyntaxNode;
    if (child.type === "arrow_function" || child.type === "function_expression") return child;
  }
  return null;
}

/** Qualified identity: enclosing describe names, outermost first, then the test's own. */
function jsQualifiedName(call: SyntaxNode, own: string): string {
  const parts: string[] = [];
  for (const anc of ancestors(call)) {
    if (anc.type === "call_expression" && isJsDescribeCall(anc)) {
      const name = jsCallName(anc);
      if (name !== null) parts.unshift(name);
    }
  }
  parts.push(own);
  return parts.join(" > ");
}

/** One step down an expect chain: the member's property and the call it hangs off. */
function memberStep(node: SyntaxNode): { property: string; object: SyntaxNode } | null {
  const fn = field(node, "function");
  if (!fn || fn.type !== "member_expression") return null;
  const property = field(fn, "property");
  const object = field(fn, "object");
  if (!property || !object || object.type !== "call_expression") return null;
  return { property: nodeText(property), object };
}

/**
 * The matcher an expect-chain ends in, or null when this call is not a
 * finished expect assertion (the bare `expect(x)`, a `.resolves` link,
 * or an unrelated call). The walk goes from the outermost call inward:
 * the first member met is the matcher, the chain must bottom out at a
 * plain `expect(...)`.
 */
/** The chain's verdict when the walk bottoms out at a plain call: the matcher, if it was `expect`. */
function expectChainEnd(node: SyntaxNode, matcher: string | null): { done: boolean; matcher: string | null } {
  const fn = field(node, "function");
  if (fn?.type !== "identifier") return { done: false, matcher };
  const ok = nodeText(fn) === "expect" && matcher !== null && !JS_CHAIN_MODIFIERS.has(matcher);
  return { done: true, matcher: ok ? matcher : null };
}

function jsExpectMatcher(call: SyntaxNode): string | null {
  let node = call;
  let matcher: string | null = null;
  for (;;) {
    const end = expectChainEnd(node, matcher);
    if (end.done) return end.matcher;
    const step = memberStep(node);
    if (!step) return null;
    if (matcher === null) matcher = step.property;
    node = step.object;
  }
}

/** A Node `assert` module hit (`assert.equal(...)`, bare `assert(...)`), or null. */
function jsNodeAssertHit(call: SyntaxNode): AssertionHit | null {
  const fn = field(call, "function");
  if (!fn) return null;
  if (fn.type === "identifier") {
    return nodeText(fn) === "assert" ? { form: "assert", display: "assert", strength: 2 } : null;
  }
  if (fn.type !== "member_expression") return null;
  const object = field(fn, "object");
  const property = field(fn, "property");
  if (object?.type !== "identifier" || nodeText(object) !== "assert" || !property) return null;
  const method = nodeText(property);
  if (method === "fail") return null; // assert.fail is a control-flow branch, not a check
  const form = `assert.${method}`;
  return { form, display: form, strength: NODE_ASSERT_STRENGTH[method] ?? 2 };
}

/** An assertion hit for one JS/TS call node, or null when the call asserts nothing. */
function jsAssertionHit(call: SyntaxNode): AssertionHit | null {
  const matcher = jsExpectMatcher(call);
  if (matcher !== null) {
    const form = `expect.${matcher}`;
    return { form, display: form, strength: JS_MATCHER_STRENGTH[matcher] ?? 2 };
  }
  return jsNodeAssertHit(call);
}

interface JsTestSeed {
  profile: TestCaseProfile;
  callbackId: number | null;
}

function jsTestSeeds(root: SyntaxNode): JsTestSeed[] {
  const seeds: JsTestSeed[] = [];
  const testCalls = descendants(root, "call_expression").filter(isJsTestCall);
  const testIds = new Set(testCalls.map((c) => nodeId(c)));
  for (const call of testCalls) {
    if (ancestors(call).some((a) => testIds.has(nodeId(a)))) continue; // nested test: invalid, ignore
    const name = jsCallName(call);
    if (name === null) continue;
    const callback = jsCallback(call);
    const cls = jsCalleeRoot(call);
    seeds.push({
      profile: {
        name: jsQualifiedName(call, name),
        line: call.startPosition.row + 1,
        assertions: [],
        hasTable: cls?.eachForm === true,
        calledNames: [],
      },
      callbackId: callback ? nodeId(callback) : null,
    });
  }
  return seeds;
}

const JS_HELPER_KINDS = new Set(["function_declaration", "generator_function_declaration", "method_definition"]);

/** One ancestor's verdict for the helper search: stop here (with a name or none), or keep climbing. */
function jsHelperStep(anc: SyntaxNode, callbackIds: ReadonlySet<number>): { done: boolean; name: string | null } {
  if (callbackIds.has(nodeId(anc))) return { done: true, name: null };
  if (JS_HELPER_KINDS.has(anc.type)) {
    const name = field(anc, "name");
    return { done: true, name: name ? nodeText(name) : null };
  }
  if (anc.type === "variable_declarator") {
    const name = field(anc, "name");
    if (name?.type === "identifier") return { done: true, name: nodeText(name) };
  }
  return { done: false, name: null };
}

/** The same-file helper a node belongs to, when it is not inside a test: its declared name. */
function jsHelperName(node: SyntaxNode, callbackIds: ReadonlySet<number>): string | null {
  for (const anc of ancestors(node)) {
    const step = jsHelperStep(anc, callbackIds);
    if (step.done) return step.name;
  }
  return null;
}

/** The test profile a node belongs to, via its innermost enclosing test callback. */
function jsOwnerOf(byCallback: Map<number, TestCaseProfile>): (node: SyntaxNode) => TestCaseProfile | null {
  return (node) => {
    for (const anc of ancestors(node)) {
      const hit = byCallback.get(nodeId(anc));
      if (hit) return hit;
    }
    return null;
  };
}

/** Mutable state for the JS attribution pass over one file. */
interface JsAttribution {
  ownerOf: (node: SyntaxNode) => TestCaseProfile | null;
  callbackIds: ReadonlySet<number>;
  helperAssertions: Map<string, number>;
  total: number;
}

function recordJsHit(ctx: {
  hit: AssertionHit;
  owner: TestCaseProfile | null;
  call: SyntaxNode;
  acc: JsAttribution;
}): void {
  const { hit, owner, call, acc } = ctx;
  acc.total++;
  if (owner) {
    owner.assertions.push(hit);
    return;
  }
  const helper = jsHelperName(call, acc.callbackIds);
  if (helper) acc.helperAssertions.set(helper, (acc.helperAssertions.get(helper) ?? 0) + 1);
}

function attributeJsCall(call: SyntaxNode, acc: JsAttribution): void {
  const owner = acc.ownerOf(call);
  const hit = jsAssertionHit(call);
  if (hit) recordJsHit({ hit, owner, call, acc });
  const fn = field(call, "function");
  if (owner && fn?.type === "identifier") owner.calledNames.push(nodeText(fn));
}

/**
 * Attribute every assertion in the file to the test that owns it, or to
 * the same-file helper that holds it. Attribution is by ancestry, not by
 * position: an expect inside a nested arrow (a forEach callback, a
 * toThrow thunk) still belongs to the test around it.
 */
function attributeJsCalls(
  root: SyntaxNode,
  byCallback: Map<number, TestCaseProfile>
): { helperAssertions: Map<string, number>; totalAssertions: number } {
  const acc: JsAttribution = {
    ownerOf: jsOwnerOf(byCallback),
    callbackIds: new Set(byCallback.keys()),
    helperAssertions: new Map(),
    total: 0,
  };
  for (const call of descendants(root, "call_expression")) attributeJsCall(call, acc);
  for (const kind of JS_LOOP_KINDS) {
    for (const loop of descendants(root, kind)) {
      const owner = acc.ownerOf(loop);
      if (owner) owner.hasTable = true;
    }
  }
  return { helperAssertions: acc.helperAssertions, totalAssertions: acc.total };
}

function extractJs(root: SyntaxNode): TestFileProfile {
  const seeds = jsTestSeeds(root);
  const byCallback = new Map<number, TestCaseProfile>();
  for (const s of seeds) if (s.callbackId !== null) byCallback.set(s.callbackId, s.profile);
  const { helperAssertions, totalAssertions } = attributeJsCalls(root, byCallback);
  return { tests: seeds.map((s) => s.profile), helperAssertions, totalAssertions };
}

// ---------------------------------------------------------------- Python

const PY_BOUNDARY = new Set(["function_definition", "class_definition", "lambda"]);
const PY_HIT_KINDS = new Set(["assert_statement", "call"]);

function pyAssertForm(statement: SyntaxNode): AssertionHit {
  const expr = statement.namedChild(0) as SyntaxNode | null;
  if (expr?.type === "comparison_operator") {
    const hasNone = expr.namedChildren.some((c) => c.type === "none");
    return hasNone
      ? { form: "assert-not-none", display: "assert (is not None)", strength: 2 }
      : { form: "assert-cmp", display: "assert (comparison)", strength: 3 };
  }
  if (expr?.type === "boolean_operator" && descendants(expr, "comparison_operator").length > 0) {
    return { form: "assert-cmp", display: "assert (comparison)", strength: 3 };
  }
  return { form: "assert-truthy", display: "assert (truthiness)", strength: 1 };
}

/** A unittest-style hit: `self.assertEqual(...)` and its kin on `self`/`cls`. */
function pySelfAssertHit(object: SyntaxNode, attribute: SyntaxNode): AssertionHit | null {
  if (object.type !== "identifier") return null;
  const target = nodeText(object);
  if (target !== "self" && target !== "cls") return null;
  const method = nodeText(attribute);
  if (!method.startsWith("assert")) return null;
  return { form: method, display: method, strength: PY_UNITTEST_STRENGTH[method] ?? 2 };
}

/** A `pytest.raises(...)` hit: an expected-exception block is an assertion. */
function pyRaisesHit(object: SyntaxNode, attribute: SyntaxNode): AssertionHit | null {
  if (object.type !== "identifier" || nodeText(object) !== "pytest") return null;
  if (nodeText(attribute) !== "raises") return null;
  return { form: "pytest.raises", display: "pytest.raises", strength: 2 };
}

function pyCallHit(call: SyntaxNode): AssertionHit | null {
  const fn = field(call, "function");
  if (!fn || fn.type !== "attribute") return null;
  const object = field(fn, "object");
  const attribute = field(fn, "attribute");
  if (!object || !attribute) return null;
  return pySelfAssertHit(object, attribute) ?? pyRaisesHit(object, attribute);
}

function pyHit(node: SyntaxNode): AssertionHit | null {
  return node.type === "assert_statement" ? pyAssertForm(node) : pyCallHit(node);
}

/** Whether a class reads as a test class: a `Test*` name, or a TestCase base. */
function pyClassInfo(cls: SyntaxNode): { name: string; isTest: boolean } {
  const name = field(cls, "name");
  const supers = field(cls, "superclasses");
  const className = name ? nodeText(name) : "";
  const isTest = className.startsWith("Test") || (supers !== null && nodeText(supers).includes("TestCase"));
  return { name: className, isTest };
}

/** The class a Python function sits in: a test class, another class, "nested" inside a function, or null at module level. */
function pyClassContext(fn: SyntaxNode): { name: string; isTest: boolean } | "nested" | null {
  for (const anc of ancestors(fn)) {
    if (anc.type === "function_definition") return "nested";
    if (anc.type === "class_definition") return pyClassInfo(anc);
    if (anc.type === "module") return null;
  }
  return null;
}

function pyDecorators(fn: SyntaxNode): SyntaxNode[] {
  const parent = fn.parent as SyntaxNode | null;
  if (!parent || parent.type !== "decorated_definition") return [];
  return parent.namedChildren.filter((c) => c.type === "decorator");
}

function pyTestSeed(fn: SyntaxNode): TestCaseProfile | null {
  const name = field(fn, "name");
  if (!name || !nodeText(name).startsWith("test_")) return null;
  const ctx = pyClassContext(fn);
  if (ctx === "nested") return null;
  if (ctx !== null && !ctx.isTest) return null;
  const body = field(fn, "body");
  let hasTable = pyDecorators(fn).some((d) => nodeText(d).includes("parametrize"));
  if (body && !hasTable) {
    collectBounded({
      root: body,
      kinds: new Set(["for_statement", "while_statement"]),
      boundary: PY_BOUNDARY,
      visit: () => {
        hasTable = true;
      },
    });
  }
  return {
    name: ctx ? `${ctx.name}::${nodeText(name)}` : nodeText(name),
    line: fn.startPosition.row + 1,
    assertions: [],
    hasTable,
    calledNames: [],
  };
}

/** The innermost function a Python node belongs to (its attribution owner). */
function pyOwnerFn(node: SyntaxNode): SyntaxNode | null {
  for (const anc of ancestors(node)) if (anc.type === "function_definition") return anc;
  return null;
}

/** Mutable state for the Python attribution pass over one file. */
interface PyAttribution {
  tests: Map<number, TestCaseProfile>;
  helperAssertions: Map<string, number>;
  total: number;
}

function attributePyHit(node: SyntaxNode, acc: PyAttribution): void {
  const hit = pyHit(node);
  if (!hit) return;
  acc.total++;
  const owner = pyOwnerFn(node);
  const profile = owner ? acc.tests.get(nodeId(owner)) : undefined;
  if (profile) {
    profile.assertions.push(hit);
    return;
  }
  if (!owner) return;
  const name = field(owner, "name");
  if (name) acc.helperAssertions.set(nodeText(name), (acc.helperAssertions.get(nodeText(name)) ?? 0) + 1);
}

function extractPython(root: SyntaxNode): TestFileProfile {
  const acc: PyAttribution = { tests: new Map(), helperAssertions: new Map(), total: 0 };
  for (const fn of descendants(root, "function_definition")) {
    const seed = pyTestSeed(fn);
    if (seed) acc.tests.set(nodeId(fn), seed);
  }
  collectBounded({
    root,
    kinds: PY_HIT_KINDS,
    boundary: new Set(),
    visit: (node) => attributePyHit(node, acc),
  });
  collectPyCalledNames(root, acc.tests);
  return { tests: [...acc.tests.values()], helperAssertions: acc.helperAssertions, totalAssertions: acc.total };
}

/** Record, per test, the plain identifiers it calls — the helper-relocation evidence. */
function collectPyCalledNames(root: SyntaxNode, tests: Map<number, TestCaseProfile>): void {
  for (const call of descendants(root, "call")) {
    const fn = field(call, "function");
    if (!fn || fn.type !== "identifier") continue;
    const owner = pyOwnerFn(call);
    const profile = owner ? tests.get(nodeId(owner)) : undefined;
    if (profile) profile.calledNames.push(nodeText(fn));
  }
}

// ---------------------------------------------------------------- Go

function goTestInfo(fn: SyntaxNode): { tVar: string } | null {
  const name = field(fn, "name");
  if (!name || !/^Test[A-Z0-9]/.test(nodeText(name))) return null;
  const params = fn.namedChildren.find((c) => c.type === "parameter_list");
  if (!params || !nodeText(params).includes("testing.T")) return null;
  const decl = params.namedChildren.find((c) => c.type === "parameter_declaration");
  const first = decl?.namedChild(0) as SyntaxNode | undefined;
  return { tVar: first ? nodeText(first) : "t" };
}

/** The `target.method` a Go call selects, when both sides are plain identifiers. */
function goSelectorParts(call: SyntaxNode): { target: string; method: string } | null {
  const fn = field(call, "function");
  if (!fn || fn.type !== "selector_expression") return null;
  const operand = field(fn, "operand");
  const fieldNode = field(fn, "field");
  if (!operand || operand.type !== "identifier" || !fieldNode) return null;
  return { target: nodeText(operand), method: nodeText(fieldNode) };
}

function goCallHit(call: SyntaxNode, tVar: string): AssertionHit | null {
  const parts = goSelectorParts(call);
  if (!parts) return null;
  if (parts.target === "assert" || parts.target === "require") {
    const { method } = parts;
    return { form: method, display: method, strength: GO_TESTIFY_STRENGTH[method] ?? 2 };
  }
  if (parts.target === tVar && GO_T_FAILURES.has(parts.method)) {
    const form = `t.${parts.method}`;
    return { form, display: form, strength: 2 };
  }
  return null;
}

/** The Go test functions in a file, keyed by node id, each with its own `t` variable name. */
function goTestSeeds(root: SyntaxNode): Map<number, { profile: TestCaseProfile; tVar: string }> {
  const tests = new Map<number, { profile: TestCaseProfile; tVar: string }>();
  for (const fn of descendants(root, "function_declaration")) {
    const info = goTestInfo(fn);
    if (!info) continue;
    const body = field(fn, "body");
    tests.set(nodeId(fn), {
      tVar: info.tVar,
      profile: {
        name: nodeText(field(fn, "name")!),
        line: fn.startPosition.row + 1,
        assertions: [],
        hasTable: body !== null && descendants(body, "for_statement").length > 0,
        calledNames: [],
      },
    });
  }
  return tests;
}

/** The function declaration a Go node belongs to (closures fold into it). */
function goOwnerFn(node: SyntaxNode): SyntaxNode | null {
  for (const anc of ancestors(node)) {
    if (anc.type === "function_declaration") return anc;
  }
  return null;
}

/** Mutable state for the Go attribution pass over one file. */
interface GoAttribution {
  tests: Map<number, { profile: TestCaseProfile; tVar: string }>;
  helperAssertions: Map<string, number>;
  total: number;
}

function recordGoHit(ctx: {
  hit: AssertionHit;
  owner: SyntaxNode;
  entry: { profile: TestCaseProfile; tVar: string } | undefined;
  acc: GoAttribution;
}): void {
  const { hit, owner, entry, acc } = ctx;
  acc.total++;
  if (entry) {
    entry.profile.assertions.push(hit);
    return;
  }
  const name = field(owner, "name");
  if (name) acc.helperAssertions.set(nodeText(name), (acc.helperAssertions.get(nodeText(name)) ?? 0) + 1);
}

function attributeGoCall(call: SyntaxNode, acc: GoAttribution): void {
  const owner = goOwnerFn(call);
  if (!owner) return;
  const entry = acc.tests.get(nodeId(owner));
  const hit = goCallHit(call, entry?.tVar ?? goTestInfo(owner)?.tVar ?? "t");
  if (hit) recordGoHit({ hit, owner, entry, acc });
  const fn = field(call, "function");
  if (entry && fn?.type === "identifier") entry.profile.calledNames.push(nodeText(fn));
}

/**
 * Attribute every Go assertion to its enclosing function. Closures fold
 * into their parent (a `t.Run` subtest's assertions count toward the
 * test that hosts it), and a helper's own `*testing.T` parameter name is
 * honoured when judging its `t.Errorf` calls.
 */
function attributeGoCalls(
  root: SyntaxNode,
  tests: Map<number, { profile: TestCaseProfile; tVar: string }>
): { helperAssertions: Map<string, number>; totalAssertions: number } {
  const acc: GoAttribution = { tests, helperAssertions: new Map(), total: 0 };
  for (const call of descendants(root, "call_expression")) attributeGoCall(call, acc);
  return { helperAssertions: acc.helperAssertions, totalAssertions: acc.total };
}

function extractGo(root: SyntaxNode): TestFileProfile {
  const tests = goTestSeeds(root);
  const { helperAssertions, totalAssertions } = attributeGoCalls(root, tests);
  return { tests: [...tests.values()].map((t) => t.profile), helperAssertions, totalAssertions };
}

// ---------------------------------------------------------------- dispatch

/**
 * Extract a test profile from a parsed file, or null when the language
 * has no test-weakening coverage yet (Java, PHP, C#, Rust — documented
 * as future work in docs/reference.md).
 */
export function extractTestProfile(language: LanguageId, tree: SyntaxTree): TestFileProfile | null {
  const root = tree.rootNode as SyntaxNode;
  switch (language) {
    case "typescript":
    case "javascript":
      return extractJs(root);
    case "python":
      return extractPython(root);
    case "go":
      return extractGo(root);
    default:
      return null;
  }
}
