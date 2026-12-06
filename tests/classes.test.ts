// CK class metrics tests: hand-computed WMC/DIT/NOC/LCOM on tiny snippets.
// FunctionMetrics are built from adapter.discover() (exact line ranges) with
// hand-specified cyclomatic values — this tests analyzeClasses' math, not the
// complexity engine (covered by metrics.test.ts).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseSource } from "../src/parsers";
import { analyzeClasses } from "../src/metrics/classes";
import { ADAPTERS } from "../src/languages/registry";
import { FunctionMetrics, LanguageId, ClassMetrics } from "../src/model";
const EXT: Record<LanguageId, string> = {
  python: "py",
  typescript: "ts",
  javascript: "js",
  go: "go",
  rust: "rs",
  java: "java",
  php: "php",
  csharp: "cs",
};

async function analyzeSnippet(
  language: LanguageId,
  src: string,
  ccs: Record<string, number>
) {
  const tree = await parseSource(language, src);
  const adapter = ADAPTERS[language];
  const rel = `test.${EXT[language]}`;
  const raw = adapter.discover(tree);
  const functions: FunctionMetrics[] = raw.map((r: any, i: number) => ({
    id: `${rel}::${r.name}#${i}`,
    file: rel,
    name: r.name,
    kind: r.kind,
    line: (r.node.startPosition.row as number) + 1,
    endLine: (r.node.endPosition.row as number) + 1,
    loc: 0,
    params: 0,
    returns: 0,
    cyclomatic: ccs[r.name] ?? 1,
    cognitive: 0,
    nestingDepth: 0,
  }));
  const result = analyzeClasses({ language, tree, rel, functions });
  tree.delete();
  return result;
}

function byName(classes: ClassMetrics[], name: string): ClassMetrics {
  const c = classes.find((x) => x.name === name);
  assert.ok(c, `class ${name} found`);
  return c!;
}

describe("python classes", () => {
  const SRC = [
    "class Animal:", // 1
    "    def __init__(self, name):", // 2
    "        self.name = name", // 3
    "        self.age = 0", // 4
    "    def birthday(self):", // 5
    "        self.age += 1", // 6
    "        if self.age > 100:", // 7
    '            self.name = "old"', // 8
    "    def rename(self, name):", // 9
    "        self.name = name", // 10
    "", // 11
    "class Dog(Animal):", // 12
    "    def bark(self):", // 13
    '        return "woof"', // 14
  ].join("\n");

  it("WMC, DIT, NOC, LCOM hand-computed", async () => {
    const { classes, findings, methodClass } = await analyzeSnippet("python", SRC, {
      __init__: 1,
      birthday: 2,
      rename: 1,
      bark: 1,
    });
    assert.equal(classes.length, 2);
    const animal = byName(classes, "Animal");
    // WMC = 1 + 2 + 1
    assert.equal(animal.wmc, 4);
    assert.equal(animal.methodCount, 3);
    assert.equal(animal.kind, "class");
    // fields: __init__->{name,age}, birthday->{age,name}, rename->{name}
    // a=2, mu(name)=3, mu(age)=2 -> (3 - 5/2) / 2 = 0.25
    assert.equal(animal.lcom, 0.25);
    assert.equal(animal.dit, 0);
    assert.equal(animal.noc, 1);
    assert.equal(animal.id, "test.py::Animal");

    const dog = byName(classes, "Dog");
    assert.equal(dog.wmc, 1);
    assert.equal(dog.methodCount, 1);
    assert.equal(dog.lcom, -1); // m < 2
    assert.equal(dog.dit, 1); // extends local Animal
    assert.equal(dog.noc, 0);

    // method -> class mapping
    const mc = (id: string) => {
      const v = [...methodClass.entries()].find(([k]) => k.includes(id));
      assert.ok(v, `method ${id} mapped`);
      return v![1];
    };
    assert.equal(mc("__init__"), "Animal");
    assert.equal(mc("birthday"), "Animal");
    assert.equal(mc("rename"), "Animal");
    assert.equal(mc("bark"), "Dog");

    assert.equal(findings.length, 0);
  });
});

describe("typescript classes", () => {
  const SRC = [
    "class Animal {", // 1
    "    name: string;", // 2
    "    constructor(name: string) {", // 3
    "        this.name = name;", // 4
    "    }", // 5
    "    speak(): string {", // 6
    "        if (this.name) {", // 7
    "            return this.name;", // 8
    "        }", // 9
    '        return "";', // 10
    "    }", // 11
    "}", // 12
    "class Dog extends Animal {", // 13
    "    bark(): string {", // 14
    '        return "woof";', // 15
    "    }", // 16
    "}", // 17
  ].join("\n");

  it("extends heritage, shared-field cohesion", async () => {
    const { classes, methodClass } = await analyzeSnippet("typescript", SRC, {
      constructor: 1,
      speak: 2,
      bark: 1,
    });
    const animal = byName(classes, "Animal");
    assert.equal(animal.wmc, 3);
    assert.equal(animal.methodCount, 2);
    // both methods touch only {name}: a=1, mu=2 -> (2-2)/1 = 0
    assert.equal(animal.lcom, 0);
    assert.equal(animal.dit, 0);
    assert.equal(animal.noc, 1);

    const dog = byName(classes, "Dog");
    assert.equal(dog.dit, 1);
    assert.equal(dog.noc, 0);
    assert.equal(dog.lcom, -1);

    const mc = (id: string) =>
      [...methodClass.entries()].find(([k]) => k.includes(id))![1];
    assert.equal(mc("constructor"), "Animal");
    assert.equal(mc("speak"), "Animal");
    assert.equal(mc("bark"), "Dog");
  });
});

describe("go structs", () => {
  const SRC = [
    "package main", // 1
    "", // 2
    "type Dog struct {", // 3
    "    Name string", // 4
    "    Age  int", // 5
    "}", // 6
    "", // 7
    "func (d *Dog) Rename(n string) {", // 8
    "    d.Name = n", // 9
    "}", // 10
    "", // 11
    "func (d Dog) IsOld() bool {", // 12
    "    if d.Age > 10 {", // 13
    "        return true", // 14
    "    }", // 15
    "    return false", // 16
    "}", // 17
    "", // 18
    "type Cat struct {", // 19
    "    Name string", // 20
    "}", // 21
    "", // 22
    "func (c *Cat) Meow() {", // 23
    "}", // 24
  ].join("\n");

  it("receiver-type method mapping, disjoint fields", async () => {
    const { classes, methodClass } = await analyzeSnippet("go", SRC, {
      Rename: 1,
      IsOld: 2,
      Meow: 1,
    });
    const dog = byName(classes, "Dog");
    assert.equal(dog.kind, "struct");
    assert.equal(dog.wmc, 3);
    assert.equal(dog.methodCount, 2);
    // Rename->{Name}, IsOld->{Age}: a=2, mu=1 each -> (2-1)/1 = 1.0
    assert.equal(dog.lcom, 1.0);
    assert.equal(dog.dit, 0);
    assert.equal(dog.noc, 0);

    const cat = byName(classes, "Cat");
    assert.equal(cat.wmc, 1);
    assert.equal(cat.lcom, -1);

    const mc = (id: string) =>
      [...methodClass.entries()].find(([k]) => k.includes(id))![1];
    assert.equal(mc("Rename"), "Dog");
    assert.equal(mc("IsOld"), "Dog");
    assert.equal(mc("Meow"), "Cat");
  });
});

describe("rust structs", () => {
  const SRC = [
    "struct Dog {", // 1
    "    name: String,", // 2
    "}", // 3
    "impl Dog {", // 4
    "    fn bark(&self) -> String {", // 5
    "        self.name.clone()", // 6
    "    }", // 7
    "    fn rename(&mut self, n: String) {", // 8
    "        self.name = n;", // 9
    "    }", // 10
    "}", // 11
  ].join("\n");

  it("impl-type method mapping, self field access", async () => {
    const { classes, methodClass } = await analyzeSnippet(
      "rust",
      SRC,
      { bark: 1, rename: 1 }
    );
    const dog = byName(classes, "Dog");
    assert.equal(dog.kind, "struct");
    assert.equal(dog.wmc, 2);
    assert.equal(dog.methodCount, 2);
    // both touch {name} (self.name.clone() counts name, not clone) -> LCOM 0
    assert.equal(dog.lcom, 0);
    assert.equal(dog.dit, 0);

    const mc = (id: string) =>
      [...methodClass.entries()].find(([k]) => k.includes(id))![1];
    assert.equal(mc("bark"), "Dog");
    assert.equal(mc("rename"), "Dog");
  });
});

describe("java classes", () => {
  const SRC = [
    "class Animal {", // 1
    "    String name;", // 2
    "    void setName(String n) {", // 3
    "        this.name = n;", // 4
    "    }", // 5
    "    boolean hasName() {", // 6
    "        if (this.name != null) {", // 7
    "            return true;", // 8
    "        }", // 9
    "        return false;", // 10
    "    }", // 11
    "}", // 12
    "interface Pet {", // 13
    "}", // 14
    "class Dog extends Animal implements Pet {", // 15
    "}", // 16
  ].join("\n");

  it("superclass + interfaces, interface kind", async () => {
    const { classes } = await analyzeSnippet("java", SRC, {
      setName: 1,
      hasName: 2,
    });
    const animal = byName(classes, "Animal");
    assert.equal(animal.wmc, 3);
    assert.equal(animal.lcom, 0);
    assert.equal(animal.dit, 0);
    assert.equal(animal.noc, 1);

    const pet = byName(classes, "Pet");
    assert.equal(pet.kind, "interface");
    assert.equal(pet.wmc, 0);
    assert.equal(pet.lcom, -1);
    assert.equal(pet.noc, 1); // Dog implements Pet

    const dog = byName(classes, "Dog");
    assert.equal(dog.dit, 1); // bases Animal+Pet, both local dit 0
    assert.equal(dog.noc, 0);
    assert.equal(dog.lcom, -1);
  });
});

describe("php classes", () => {
  const SRC = [
    "<?php", // 1
    "class Animal {", // 2
    "    private string $name = '';", // 3
    "    public function setName(string $n): void {", // 4
    "        $this->name = $n;", // 5
    "    }", // 6
    "    public function hasName(): bool {", // 7
    "        if ($this->name !== '') {", // 8
    "            return true;", // 9
    "        }", // 10
    "        return false;", // 11
    "    }", // 12
    "}", // 13
    "interface Pet {", // 14
    "}", // 15
    "class Dog extends Animal implements Pet {", // 16
    "}", // 17
  ].join("\n");

  it("extends + implements, interface kind, $this->field LCOM", async () => {
    const { classes } = await analyzeSnippet("php", SRC, {
      setName: 1,
      hasName: 2,
    });
    const animal = byName(classes, "Animal");
    assert.equal(animal.wmc, 3);
    assert.equal(animal.lcom, 0); // both methods touch $this->name
    assert.equal(animal.dit, 0);
    assert.equal(animal.noc, 1);

    const pet = byName(classes, "Pet");
    assert.equal(pet.kind, "interface");
    assert.equal(pet.wmc, 0);
    assert.equal(pet.lcom, -1);
    assert.equal(pet.noc, 1); // Dog implements Pet

    const dog = byName(classes, "Dog");
    assert.equal(dog.dit, 1); // bases Animal+Pet, both local dit 0
    assert.equal(dog.noc, 0);
    assert.equal(dog.lcom, -1);
  });
});

describe("LCOM ignores method calls on the receiver", () => {
  const SRC = [
    "class Svc:", // 1
    "    def m1(self):", // 2
    "        self.helper()", // 3
    "        self.x = 1", // 4
    "    def m2(self):", // 5
    "        self.helper()", // 6
    "        self.y = 2", // 7
  ].join("\n");

  it("self.helper() is not a field", async () => {
    const { classes } = await analyzeSnippet("python", SRC, { m1: 1, m2: 1 });
    const svc = byName(classes, "Svc");
    // fields are {x} and {y} only -> a=2, mu=1 each -> (2-1)/1 = 1.0
    // (counting `helper` as a field would give 0.67)
    assert.equal(svc.lcom, 1.0);
  });
});

describe("god_class finding", () => {
  const SRC = [
    "class Blob:", // 1
    "    def m1(self):", // 2
    "        self.a = 1", // 3
    "    def m2(self):", // 4
    "        self.b = 1", // 5
    "    def m3(self):", // 6
    "        self.c = 1", // 7
    "    def m4(self):", // 8
    "        self.d = 1", // 9
  ].join("\n");

  it("fires on WMC>30 with high LCOM", async () => {
    const { classes, findings } = await analyzeSnippet("python", SRC, {
      m1: 10,
      m2: 10,
      m3: 8,
      m4: 5,
    });
    const blob = byName(classes, "Blob");
    assert.equal(blob.wmc, 33);
    // disjoint fields: a=4, mu=1 each -> (4-1)/3 = 1.0
    assert.equal(blob.lcom, 1.0);
    assert.equal(findings.length, 1);
    const f = findings[0];
    assert.equal(f.kind, "god_class");
    assert.equal(f.severity, "warning");
    assert.equal(f.evidence, "moderate");
    assert.equal(f.line, 1);
    assert.ok(
      f.message.includes('"Blob" looks like a god class: WMC=33 across 4 methods, LCOM=1')
    );
  });

  it("does not fire on cohesive classes", async () => {
    const { findings } = await analyzeSnippet("python", SRC, {
      m1: 1,
      m2: 1,
      m3: 1,
      m4: 1,
    });
    assert.equal(findings.length, 0);
  });
});

describe("deep_hierarchy finding", () => {
  const SRC = [
    "class A:", // 1
    "    pass", // 2
    "class B(A):", // 3
    "    pass", // 4
    "class C(B):", // 5
    "    pass", // 6
    "class D(C):", // 7
    "    pass", // 8
    "class E(D):", // 9
    "    pass", // 10
    "class F(E):", // 11
    "    pass", // 12
  ].join("\n");

  it("DIT chain and info-level finding at depth 5", async () => {
    const { classes, findings } = await analyzeSnippet("python", SRC, {});
    const dit = (n: string) => byName(classes, n).dit;
    assert.equal(dit("A"), 0);
    assert.equal(dit("B"), 1);
    assert.equal(dit("C"), 2);
    assert.equal(dit("D"), 3);
    assert.equal(dit("E"), 4);
    assert.equal(dit("F"), 5);
    assert.equal(byName(classes, "A").noc, 1);
    assert.equal(byName(classes, "F").noc, 0);

    assert.equal(findings.length, 1);
    const f = findings[0];
    assert.equal(f.kind, "deep_hierarchy");
    assert.equal(f.severity, "info");
    assert.equal(f.evidence, "lore");
    assert.equal(f.line, 11);
    assert.ok(f.message.includes('"F" has inheritance depth 5'));
  });

  it("external bases give DIT 1, not 0", async () => {
    const { classes } = await analyzeSnippet(
      "python",
      "class Foo(bar.Baz, qux.Quux):\n    pass\n",
      {}
    );
    const foo = byName(classes, "Foo");
    assert.equal(foo.dit, 1);
    assert.equal(foo.noc, 0);
  });
});
