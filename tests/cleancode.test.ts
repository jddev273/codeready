import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import Parser = require("web-tree-sitter");
import { analyzeRoot } from "../src/engine";
import { csharpAdapter, CSHARP_WASM } from "../src/languages/csharp";
import { analyzeCleanCode } from "../src/metrics/cleancode";
import { FIXTURES_DIR as FIX, fileResult } from "./helpers";

/** Findings of one kind in a file. */
function ofKind(fr: any, kind: string): any[] {
  return fr.findings.filter((f: any) => f.kind === kind);
}

/** Findings of one kind whose message names the function. */
function forFn(fr: any, kind: string, name: string): any[] {
  return ofKind(fr, kind).filter((f: any) => f.message.includes(`"${name}"`));
}

async function analyzed() {
  return analyzeRoot(FIX, { skipExternal: true, skipChurn: true, skipCoverage: true });
}

describe("clean code: long_function", () => {
  it("python: warn >20, fail >40, short is clean", async () => {
    const fr = fileResult(await analyzed(), "cleancode.py");
    const warn = forFn(fr, "long_function", "long_warn_fn");
    assert.equal(warn.length, 1);
    assert.equal(warn[0].severity, "warning");
    assert.ok(warn[0].message.includes("25 lines"));
    const fail = forFn(fr, "long_function", "long_fail_fn");
    assert.equal(fail.length, 1);
    assert.equal(fail[0].severity, "fail");
    assert.ok(fail[0].message.includes("45 lines"));
    assert.equal(forFn(fr, "long_function", "short_fn").length, 0);
  });

  it("typescript: warn >20, fail >40", async () => {
    const fr = fileResult(await analyzed(), "cleancode.ts");
    const warn = forFn(fr, "long_function", "longWarn");
    assert.equal(warn.length, 1);
    assert.equal(warn[0].severity, "warning");
    const fail = forFn(fr, "long_function", "longFail");
    assert.equal(fail.length, 1);
    assert.equal(fail[0].severity, "fail");
  });

  it("csharp: warn >20, fail >40, short is clean", async () => {
    const fr = fileResult(await analyzed(), "cleancode.cs");
    const warn = forFn(fr, "long_function", "LongWarnFn");
    assert.equal(warn.length, 1);
    assert.equal(warn[0].severity, "warning");
    assert.ok(warn[0].message.includes("25 lines"));
    const fail = forFn(fr, "long_function", "LongFailFn");
    assert.equal(fail.length, 1);
    assert.equal(fail[0].severity, "fail");
    assert.ok(fail[0].message.includes("45 lines"));
    assert.equal(forFn(fr, "long_function", "ShortFn").length, 0);
  });
});

describe("clean code: many_params and flag_argument", () => {
  it("python: >3 params flags; boolean default is a flag", async () => {
    const fr = fileResult(await analyzed(), "cleancode.py");
    const many = forFn(fr, "many_params", "many");
    assert.equal(many.length, 1);
    assert.ok(many[0].message.includes("5 params"));
    assert.equal(forFn(fr, "many_params", "ok_params").length, 0);
    const flags = ofKind(fr, "flag_argument");
    assert.equal(flags.length, 1);
    assert.ok(flags[0].message.includes('"verbose"'));
    assert.ok(flags[0].message.includes('"with_flag"'));
  });

  it("typescript: boolean-typed param is a flag", async () => {
    const fr = fileResult(await analyzed(), "cleancode.ts");
    const many = forFn(fr, "many_params", "manyParams");
    assert.equal(many.length, 1);
    assert.ok(many[0].message.includes("4 params"));
    assert.equal(forFn(fr, "many_params", "okParams").length, 0);
    const flags = forFn(fr, "flag_argument", "withFlag");
    assert.equal(flags.length, 1);
    assert.ok(flags[0].message.includes('"verbose"'));
  });

  it("csharp: >3 params flags; bool-typed and bool-defaulted are flags", async () => {
    const fr = fileResult(await analyzed(), "cleancode.cs");
    const many = forFn(fr, "many_params", "ManyParams");
    assert.equal(many.length, 1);
    assert.ok(many[0].message.includes("4 params"));
    assert.equal(forFn(fr, "many_params", "OkParams").length, 0);
    const flags = forFn(fr, "flag_argument", "WithFlag");
    assert.equal(flags.length, 1);
    assert.ok(flags[0].message.includes('"verbose"'));
  });
});

describe("clean code: commented_out_code", () => {
  it("python: code-shaped comment flags, prose does not", async () => {
    const fr = fileResult(await analyzed(), "cleancode.py");
    const found = ofKind(fr, "commented_out_code");
    assert.equal(found.length, 1);
    assert.equal(found[0].line, 136); // the `# x = 5` line
  });

  it("typescript: code-shaped comment flags, prose does not", async () => {
    const fr = fileResult(await analyzed(), "cleancode.ts");
    const found = ofKind(fr, "commented_out_code");
    assert.equal(found.length, 1);
    assert.equal(found[0].line, 73); // the `// x = 5;` line
  });

  it("csharp: code-shaped comment flags, prose does not", async () => {
    const fr = fileResult(await analyzed(), "cleancode.cs");
    const found = ofKind(fr, "commented_out_code");
    assert.equal(found.length, 1);
    assert.equal(found[0].line, 53); // the `// x = 5;` line
  });
});

describe("clean code: redundant_comment", () => {
  it("python: restating comment flags, explaining comment does not", async () => {
    const fr = fileResult(await analyzed(), "cleancode.py");
    const found = ofKind(fr, "redundant_comment");
    assert.equal(found.length, 1);
    assert.equal(found[0].line, 142); // `# increment the counter`
  });

  it("typescript: restating comment flags, explaining comment does not", async () => {
    const fr = fileResult(await analyzed(), "cleancode.ts");
    const found = ofKind(fr, "redundant_comment");
    assert.equal(found.length, 1);
    assert.equal(found[0].line, 79); // `// increment the counter`
  });

  it("doc comments are not redundant", async () => {
    const r = await analyzed();
    for (const file of ["cleancode.py", "cleancode.ts", "cleancode.cs"]) {
      const fr = fileResult(r, file);
      // `/** Documented class. */` etc. name what they document — not noise
      assert.ok(
        ofKind(fr, "redundant_comment").every((f: any) => !f.message.includes("Documented"))
      );
    }
  });

  it("csharp: restating comment flags", async () => {
    const fr = fileResult(await analyzed(), "cleancode.cs");
    const found = ofKind(fr, "redundant_comment");
    assert.equal(found.length, 1);
    assert.equal(found[0].line, 59); // `// increment the counter`
  });

  it("csharp: /// on a property is a doc comment, not redundant; why-language exempts", async () => {
    const WASM_DIR = path.join(
      path.dirname(require.resolve("tree-sitter-wasms/package.json")),
      "out"
    );
    await Parser.init();
    const lang = await Parser.Language.load(path.join(WASM_DIR, CSHARP_WASM));
    const parser = new Parser();
    parser.setLanguage(lang);
    const src = [
      "public class Doc {",
      "    /// <summary>File paths.</summary>",
      "    public string[] Paths { get; }",
      "    public void M() {",
      "        // Rebuild before disposing, so a taken chord keeps the old hotkey instead of losing it.",
      "        Rebuild();",
      "    }",
      "    public void Rebuild() { }",
      "}",
      "",
    ].join("\n");
    const tree = parser.parse(src);
    const fns = csharpAdapter.discover(tree).map((raw: any, i: number) => ({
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
    assert.equal(
      findings.filter((f) => f.kind === "redundant_comment").length,
      0
    );
    tree.delete();
  });
});

describe("clean code: poor_name", () => {
  // poor_name is excluded from the default conservative rule set
  // (skipPoorName: true). The fixture still carries the would-be cases
  // (x, strName, tmp, thing) so the opt-out is exercised, not the absence of candidates.
  it("python: poor_name opted out — nothing of that kind", async () => {
    const fr = fileResult(await analyzed(), "cleancode.py");
    assert.equal(ofKind(fr, "poor_name").length, 0);
  });

  it("typescript: poor_name opted out — nothing of that kind", async () => {
    const fr = fileResult(await analyzed(), "cleancode.ts");
    assert.equal(ofKind(fr, "poor_name").length, 0);
  });

  it("csharp: poor_name opted out — nothing of that kind", async () => {
    const fr = fileResult(await analyzed(), "cleancode.cs");
    assert.equal(ofKind(fr, "poor_name").length, 0);
  });
});

describe("clean code: missing_doc_comment", () => {
  it("python: public needs docs, private exempt, docstring counts", async () => {
    const fr = fileResult(await analyzed(), "cleancode.py");
    const found = ofKind(fr, "missing_doc_comment");
    const has = (name: string) => found.some((f: any) => f.message.includes(`"${name}"`));
    assert.ok(has("undocumented_public"));
    assert.ok(!has("documented_public")); // docstring counts
    assert.ok(!has("_internal_helper")); // internal: exempt
    assert.ok(has("Bare")); // class without docstring
    assert.ok(!has("Documented"));
    assert.ok(has("method_bare")); // public method without docs
    assert.ok(!has("method_ok"));
  });

  it("typescript: export = public surface; private members exempt", async () => {
    const fr = fileResult(await analyzed(), "cleancode.ts");
    const found = ofKind(fr, "missing_doc_comment");
    const has = (name: string) => found.some((f: any) => f.message.includes(`"${name}"`));
    assert.ok(has("undocumentedPublic"));
    assert.ok(!has("documentedPublic"));
    assert.ok(!has("internalHelper")); // not exported: exempt
    assert.ok(has("Bare")); // class
    assert.ok(has("BareIface")); // interface
    assert.ok(!has("DocumentedIface"));
    assert.ok(has("methodBare")); // public method
    assert.ok(!has("methodOk"));
    assert.ok(!has("hidden")); // private: exempt
  });

  it("csharp: public = surface; private exempt; /// counts; poor_name skipped", async () => {
    const fr = fileResult(await analyzed(), "cleancode.cs");
    const found = ofKind(fr, "missing_doc_comment");
    const has = (name: string) => found.some((f: any) => f.message.includes(`"${name}"`));
    assert.ok(!has("MethodOk")); // /// counts
    assert.ok(has("MethodBare"));
    assert.ok(!has("Hidden")); // private: exempt
    assert.ok(has("Bare")); // class
    assert.ok(!has("Documented"));
    assert.ok(has("IBare")); // interface
    assert.ok(!has("IDocumented"));
    // poor_name is opted out for C# — nothing of that kind anywhere
    assert.equal(ofKind(fr, "poor_name").length, 0);
  });
});

describe("clean code: unexplained_complexity", () => {
  it("python: cognitive >= 15 with zero comments flags; a why-comment exempts", async () => {
    const fr = fileResult(await analyzed(), "cleancode.py");
    const found = ofKind(fr, "unexplained_complexity");
    assert.equal(found.length, 1);
    assert.ok(found[0].message.includes('"complex_no_comments"'));
    assert.ok(found[0].message.includes("16"));
    assert.equal(found[0].severity, "warning");
  });

  it("typescript: same, leading why-comment counts", async () => {
    const fr = fileResult(await analyzed(), "cleancode.ts");
    const found = ofKind(fr, "unexplained_complexity");
    assert.equal(found.length, 1);
    assert.ok(found[0].message.includes('"complexNoComments"'));
  });

  it("csharp: cognitive >= 15 with zero comments flags; why-comment exempts", async () => {
    const fr = fileResult(await analyzed(), "cleancode.cs");
    const found = ofKind(fr, "unexplained_complexity");
    assert.equal(found.length, 1);
    assert.ok(found[0].message.includes('"ComplexNoComments"'));
    assert.ok(found[0].message.includes("16"));
    assert.equal(found[0].severity, "warning");
  });
});

describe("clean code: evidence and determinism", () => {
  it("every clean-code finding is lore tier with a location", async () => {
    const r = await analyzed();
    const kinds = new Set([
      "long_function",
      "many_params",
      "flag_argument",
      "commented_out_code",
      "redundant_comment",
      "poor_name",
      "missing_doc_comment",
      "unexplained_complexity",
    ]);
    let count = 0;
    for (const file of ["cleancode.py", "cleancode.ts", "cleancode.cs"]) {
      const fr = fileResult(r, file);
      for (const f of fr.findings.filter((x: any) => kinds.has(x.kind))) {
        count++;
        assert.equal(f.evidence, "lore");
        assert.ok(f.line > 0);
      }
    }
    assert.ok(count > 20, `expected a healthy crop of findings, got ${count}`);
  });
});
