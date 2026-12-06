// Unit tests for src/security.ts — inline sources, real tree-sitter parses.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseSource } from "../src/parsers";
import { analyzeSecurity, SecurityFindingKind } from "../src/security";

async function run(
  language: "python" | "typescript",
  source: string,
  rel = language === "python" ? "app.py" : "app.ts"
) {
  const tree = await parseSource(language, source);
  try {
    return analyzeSecurity({ language, tree, rel });
  } finally {
    tree.delete();
  }
}

function kinds(fs: { kind: string }[]): SecurityFindingKind[] {
  return fs.map((f) => f.kind as SecurityFindingKind);
}

describe("hardcoded_secret", () => {
  it("flags a real secret assignment (python)", async () => {
    const f = await run("python", `API_KEY = "sk-live-abc123xyz"\n`);
    assert.equal(f.length, 1);
    assert.equal(f[0].kind, "hardcoded_secret");
    assert.equal(f[0].severity, "warning");
    assert.equal(f[0].evidence, "moderate");
  });
  it("flags secrets in dict values and TS objects", async () => {
    const py = await run("python", `cfg = {"api_key": "hunter2-hunter2"}\n`);
    assert.deepEqual(kinds(py), ["hardcoded_secret"]);
    const ts = await run(
      "typescript",
      `const o = { password: "s3cr3t!!pw" };\n`
    );
    assert.deepEqual(kinds(ts), ["hardcoded_secret"]);
  });
  it("ignores placeholders, env interpolation, short values", async () => {
    const f = await run(
      "python",
      `password = "test"\n` +
        `token = "changeme"\n` +
        `secret = "xxx"\n` +
        `api_key = "\${API_KEY}"\n` +
        `pwd = "abc"\n` +
        `username = "sk-live-abc123xyz"\n`
    );
    assert.equal(f.length, 0);
  });
  it("skips test files entirely", async () => {
    const f = await run(
      "python",
      `API_KEY = "sk-live-abc123xyz"\neval("1+1")\n`,
      "tests/test_auth.py"
    );
    assert.equal(f.length, 0);
  });
});

describe("dangerous_call", () => {
  it("eval/exec are fail; methods named eval are not flagged", async () => {
    const f = await run("python", `eval("1+1")\n`);
    assert.equal(f.length, 1);
    assert.equal(f[0].kind, "dangerous_call");
    assert.equal(f[0].severity, "fail");
    const ok = await run("python", `result = checker.eval(data)\n`);
    assert.equal(ok.length, 0);
  });
  it("os.system and subprocess with shell=True", async () => {
    const f = await run(
      "python",
      `import os, subprocess\nos.system("ls " + d)\nsubprocess.run(cmd, shell=True)\n`
    );
    assert.equal(f.filter((x) => x.kind === "dangerous_call").length, 2);
    const safe = await run("python", `subprocess.run(cmd)\n`);
    assert.equal(safe.length, 0);
  });
  it("pickle/marshal/yaml", async () => {
    const f = await run(
      "python",
      `pickle.loads(data)\nmarshal.loads(data)\nyaml.load(data)\n`
    );
    assert.equal(f.filter((x) => x.kind === "dangerous_call").length, 3);
    const safe = await run(
      "python",
      `yaml.load(data, Loader=SafeLoader)\nyaml.safe_load(data)\n`
    );
    assert.equal(safe.length, 0);
  });
  it("TS: eval, new Function, child_process", async () => {
    const f = await run(
      "typescript",
      `eval("x");\nnew Function("return 1");\n`
    );
    assert.equal(f.filter((x) => x.severity === "fail").length, 2);
    const cp = await run(
      "typescript",
      `import * as child_process from "child_process";\nchild_process.exec("ls " + d);\nchild_process.spawn("ls", { shell: true });\nchild_process.spawn("ls");\n`
    );
    const warns = cp.filter((x) => x.kind === "dangerous_call");
    assert.equal(warns.length, 2); // exec + spawn-with-shell, not plain spawn
  });
});

describe("sql_injection", () => {
  it("flags concatenated / interpolated queries, not parameterized ones", async () => {
    const bad = await run(
      "python",
      `cursor.execute("SELECT * FROM t WHERE id=" + str(uid))\n`
    );
    assert.deepEqual(kinds(bad), ["sql_injection"]);
    const fstr = await run(
      "python",
      `cursor.execute(f"SELECT {col} FROM t")\n`
    );
    assert.deepEqual(kinds(fstr), ["sql_injection"]);
    const good = await run(
      "python",
      `cursor.execute("SELECT * FROM t WHERE id = %s", (uid,))\n`
    );
    assert.equal(good.length, 0);
  });
  it("TS template substitution", async () => {
    const bad = await run(
      "typescript",
      "db.query(`SELECT * FROM t WHERE id=${id}`);\n"
    );
    assert.deepEqual(kinds(bad), ["sql_injection"]);
    const good = await run(
      "typescript",
      `db.query("SELECT * FROM t WHERE id = ?", [id]);\n`
    );
    assert.equal(good.length, 0);
  });
});

describe("bare_except", () => {
  it("flags bare except and except Exception, not narrow types", async () => {
    const f = await run(
      "python",
      `try:\n    x()\nexcept:\n    y()\ntry:\n    x()\nexcept Exception:\n    y()\ntry:\n    x()\nexcept Exception as e:\n    y()\ntry:\n    x()\nexcept ValueError:\n    y()\n`
    );
    assert.equal(f.filter((x) => x.kind === "bare_except").length, 3);
  });
});

describe("unsupported security languages", () => {
  it("returns empty findings for non-Python/TS languages instead of running TS queries", async () => {
    const tree = await parseSource("go", `package main\nfunc main() { eval("x") }\n`);
    try {
      const f = analyzeSecurity({ language: "go", tree, rel: "main.go" });
      assert.equal(f.length, 0);
    } finally {
      tree.delete();
    }
  });
});
