// v0.3.0 integration tests: diff scope, baseline ratchet, init and hooks.
// Everything runs through the real CLI entry point in real git repositories,
// and exit codes are asserted, not just output text.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const CLI_JS = path.join(__dirname, "..", "src", "cli.js");
const CLEAN = "def add(a, b):\n    return a + b\n";
const STUB = "def unfinished():\n    pass\n";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

function repo(prefix = "cr-v03-"): string {
  const dir = tmp(prefix);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  return dir;
}

function commitAll(dir: string, message = "initial"): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
}

function write(dir: string, name: string, content: string): void {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

interface Run {
  code: number;
  out: string;
  err: string;
}

function cli(args: string[], cwd: string, input?: string): Run {
  const r = spawnSync(process.execPath, [CLI_JS, ...args], { cwd, encoding: "utf8", input });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function audit(dir: string, extra: string[] = []): Run {
  return cli(["audit", dir, "--no-external", ...extra], dir);
}

function complexFn(branches: number): string {
  const lines = ["def decide(x):"];
  for (let i = 0; i < branches; i++) lines.push(`    if x == ${i}:\n        return ${i}`);
  lines.push("    return -1\n");
  return lines.join("\n");
}

describe("diff-scoped runs (--changed / --staged)", () => {
  it("clean tree passes with an explicit zero-file scope", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN);
    commitAll(dir);
    const r = audit(dir, ["--changed"]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /scope: changed files \(0 supported files\)/);
    assert.match(r.out, /pass: nothing changed/);
  });

  it("unstaged stub fails, clean unstaged edit passes", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN);
    commitAll(dir);
    write(dir, "a.py", CLEAN + STUB);
    const bad = audit(dir, ["--changed"]);
    assert.equal(bad.code, 2, bad.out);
    assert.match(bad.out, /scope: changed files \(1 supported file\)/);
    assert.match(bad.out, /stub/);
    write(dir, "a.py", CLEAN + "\ndef sub(a, b):\n    return a - b\n");
    assert.equal(audit(dir, ["--changed"]).code, 0);
  });

  it("--staged sees only the index", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN);
    commitAll(dir);
    write(dir, "a.py", CLEAN + STUB);
    assert.equal(audit(dir, ["--staged"]).code, 0, "unstaged stub must not leak into --staged");
    git(dir, ["add", "a.py"]);
    const r = audit(dir, ["--staged"]);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /scope: staged files \(1 supported file\)/);
  });

  it("--staged judges the staged bytes, not the working tree (stub staged, fix unstaged)", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN);
    commitAll(dir);
    write(dir, "a.py", CLEAN + STUB);
    git(dir, ["add", "a.py"]);
    // The fix exists only on disk; the index still holds the stub, and the
    // index is what a commit would carry, so the staged check must fail.
    write(dir, "a.py", CLEAN + "\ndef sub(a, b):\n    return a - b\n");
    const r = audit(dir, ["--staged"]);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /scope: staged files \(1 supported file\)/);
    assert.match(r.out, /stub/);
  });

  it("--staged passes when the staged version is clean and only the working tree is dirty", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN);
    commitAll(dir);
    write(dir, "a.py", CLEAN + "\ndef sub(a, b):\n    return a - b\n");
    git(dir, ["add", "a.py"]);
    write(dir, "a.py", CLEAN + STUB);
    const r = audit(dir, ["--staged"]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /scope: staged files \(1 supported file\)/);
  });

  it("--changed still reads the working tree, not the index", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN);
    commitAll(dir);
    write(dir, "a.py", CLEAN + STUB);
    git(dir, ["add", "a.py"]);
    write(dir, "a.py", CLEAN + "\ndef sub(a, b):\n    return a - b\n");
    // Same tree state as the staged-bytes test above: --changed follows
    // the working tree, so the unstaged fix is what counts there.
    assert.equal(audit(dir, ["--changed"]).code, 0);
  });

  it("untracked supported files count, unsupported files do not", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN);
    commitAll(dir);
    write(dir, "notes.txt", "TODO: not code\n");
    write(dir, "data.json", "{}\n");
    assert.equal(audit(dir, ["--changed"]).code, 0);
    write(dir, "new.py", STUB);
    assert.equal(audit(dir, ["--changed"]).code, 2);
  });

  it("deleted files drop out and renames analyze the new path", () => {
    const dir = repo();
    write(dir, "gone.py", STUB);
    write(dir, "keep.py", CLEAN);
    commitAll(dir);
    fs.rmSync(path.join(dir, "gone.py"));
    const deleted = audit(dir, ["--changed"]);
    assert.equal(deleted.code, 0, deleted.out);
    assert.match(deleted.out, /0 supported files/);
    git(dir, ["checkout", "--", "gone.py"]);
    fs.rmSync(path.join(dir, "gone.py"));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "remove stub"]);
    git(dir, ["mv", "keep.py", "renamed.py"]);
    const renamed = audit(dir, ["--changed", "--json"]);
    assert.equal(renamed.code, 0, renamed.out);
    const parsed = JSON.parse(renamed.out);
    assert.deepEqual(parsed.files.map((f: any) => f.file), ["renamed.py"]);
    assert.equal(parsed.scope.mode, "changed");
  });

  it("outside a git repo it fails clearly instead of checking everything", () => {
    const dir = tmp("cr-nogit-");
    write(dir, "a.py", STUB);
    const r = audit(dir, ["--changed"]);
    assert.equal(r.code, 2);
    assert.match(r.err, /needs a git repository/);
  });

  it("works before the first commit", () => {
    const dir = repo();
    write(dir, "a.py", STUB);
    assert.equal(audit(dir, ["--changed"]).code, 2);
    git(dir, ["add", "a.py"]);
    assert.equal(audit(dir, ["--staged"]).code, 2);
  });

  it("analyze accepts the same diff scope", () => {
    const dir = repo();
    write(dir, "a.py", CLEAN);
    commitAll(dir);
    write(dir, "b.py", CLEAN.replace("add", "add_more"));
    const r = cli(["analyze", dir, "--no-external", "--changed"], dir);
    assert.match(r.out, /scope: changed files \(1 supported file\)/);
    assert.match(r.out, /files: 1/);
  });
});

describe("baseline ratchet", () => {
  function baselinedRepo(): string {
    const dir = repo("cr-base-");
    write(dir, "a.py", CLEAN + STUB);
    const r = cli(["baseline", dir, "--no-external"], dir);
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(fs.existsSync(path.join(dir, ".codeready-baseline.json")));
    return dir;
  }

  it("existing debt passes and new debt fails", () => {
    const dir = baselinedRepo();
    assert.equal(audit(dir).code, 2, "without the baseline the stub still fails");
    assert.equal(audit(dir, ["--baseline"]).code, 0, "accepted debt must not block");
    write(dir, "b.py", "def also_unfinished():\n    pass\n");
    const r = audit(dir, ["--baseline"]);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /also_unfinished|b\.py/);
  });

  it("fixing debt passes and line movement does not resurrect it", () => {
    const dir = baselinedRepo();
    write(dir, "a.py", "\n\n\n\n\n" + CLEAN + STUB);
    assert.equal(audit(dir, ["--baseline"]).code, 0, "same stub, lower in the file");
    write(dir, "a.py", CLEAN);
    assert.equal(audit(dir, ["--baseline"]).code, 0, "fixed debt must not fail");
  });

  it("counts are ratcheted, not just kinds", () => {
    const dir = repo("cr-base-count-");
    write(dir, "a.py", "def f():\n    # TODO: later\n    return 1\n");
    assert.equal(cli(["baseline", dir, "--no-external"], dir).code, 0);
    assert.equal(audit(dir, ["--baseline"]).code, 0);
    write(dir, "a.py", "def f():\n    # TODO: later\n    # TODO: later\n    return 1\n");
    const one = JSON.parse(audit(dir, ["--baseline", "--json"]).out);
    assert.equal(one.summary.findings.satd, 1, "one accepted, one new: counts ratchet, kinds do not");
    write(dir, "a.py", "def f():\n" + "    # TODO: later\n".repeat(5) + "    return 1\n");
    assert.notEqual(audit(dir, ["--baseline"]).code, 0, "enough new SATD drops readiness and warns");
  });

  it("worsened complexity fails as a complexity_regression", () => {
    const dir = repo("cr-base-cc-");
    write(dir, "a.py", complexFn(2));
    assert.equal(cli(["baseline", dir, "--no-external"], dir).code, 0);
    assert.equal(audit(dir, ["--baseline"]).code, 0);
    write(dir, "a.py", complexFn(20));
    const r = audit(dir, ["--baseline", "--json"]);
    assert.equal(r.code, 2, r.out);
    const kinds = JSON.parse(r.out).files.flatMap((f: any) => f.findings.map((x: any) => x.kind));
    assert.ok(kinds.includes("complexity_regression"), kinds.join(","));
  });

  it("missing and corrupt baselines fail clearly, never silently pass", () => {
    const dir = repo("cr-base-bad-");
    write(dir, "a.py", CLEAN);
    const missing = audit(dir, ["--baseline"]);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /baseline file not found/);
    write(dir, ".codeready-baseline.json", "not json {");
    const corrupt = audit(dir, ["--baseline"]);
    assert.equal(corrupt.code, 2);
    assert.match(corrupt.err, /not valid JSON/);
    write(dir, ".codeready-baseline.json", JSON.stringify({ version: 9 }));
    assert.equal(audit(dir, ["--baseline"]).code, 2);
  });

  it("overwrite is refused without --force and accepted with it", () => {
    const dir = baselinedRepo();
    write(dir, "b.py", "def newer():\n    pass\n");
    assert.equal(cli(["baseline", dir, "--no-external"], dir).code, 2);
    assert.equal(cli(["baseline", dir, "--no-external", "--force"], dir).code, 0);
    assert.equal(audit(dir, ["--baseline"]).code, 0, "forced baseline accepts the current tree");
  });
});

describe("codeready init", () => {
  it("dry run writes nothing", () => {
    const dir = repo("cr-init-dry-");
    const r = cli(["init", dir, "--all", "--dry-run"], dir);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /dry run, nothing written/);
    assert.match(r.out, /would write/);
    assert.equal(fs.existsSync(path.join(dir, ".claude")), false);
    assert.equal(fs.existsSync(path.join(dir, ".pre-commit-config.yaml")), false);
  });

  it("fresh init writes all six, JSON parses, second run is a no-op", () => {
    const dir = repo("cr-init-");
    const r = cli(["init", dir, "--all"], dir);
    assert.equal(r.code, 0, r.out + r.err);
    const claude = JSON.parse(fs.readFileSync(path.join(dir, ".claude/settings.json"), "utf8"));
    assert.match(JSON.stringify(claude.hooks.Stop), /hook claude/);
    const codex = JSON.parse(fs.readFileSync(path.join(dir, ".codex/hooks.json"), "utf8"));
    assert.match(JSON.stringify(codex.hooks.Stop), /hook codex/);
    const cursor = JSON.parse(fs.readFileSync(path.join(dir, ".cursor/hooks.json"), "utf8"));
    assert.equal(cursor.version, 1);
    assert.match(JSON.stringify(cursor.hooks.stop), /hook cursor/);
    const antigravity = JSON.parse(fs.readFileSync(path.join(dir, ".agents/hooks.json"), "utf8"));
    assert.deepEqual(Object.keys(antigravity), ["codeready"]);
    assert.equal(antigravity.codeready.Stop.length, 1);
    assert.equal(antigravity.codeready.Stop[0].type, "command");
    assert.match(antigravity.codeready.Stop[0].command, /hook antigravity \.$/);
    assert.equal(antigravity.codeready.Stop[0].timeout, 120);
    assert.match(fs.readFileSync(path.join(dir, ".pre-commit-config.yaml"), "utf8"), /id: codeready/);
    const ci = fs.readFileSync(path.join(dir, ".github/workflows/codeready.yml"), "utf8");
    assert.match(ci, /name: codeready/);
    assert.match(ci, /audit/);
    const before = fs.readFileSync(path.join(dir, ".claude/settings.json"), "utf8");
    const again = cli(["init", dir, "--all"], dir);
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /\[skip\] claude/);
    assert.equal(fs.readFileSync(path.join(dir, ".claude/settings.json"), "utf8"), before);
  });

  it("merges existing agent config and pre-commit repos", () => {
    const dir = repo("cr-init-merge-");
    write(dir, ".claude/settings.json", JSON.stringify({
      permissions: { allow: ["Bash(ls)"] },
      hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] },
    }, null, 2));
    write(dir, ".pre-commit-config.yaml", "repos:\n  - repo: https://example.com/hooks\n    rev: v1\n    hooks:\n      - id: other\n");
    const r = cli(["init", dir, "--claude", "--pre-commit"], dir);
    assert.equal(r.code, 0, r.out + r.err);
    const claude = JSON.parse(fs.readFileSync(path.join(dir, ".claude/settings.json"), "utf8"));
    assert.deepEqual(claude.permissions.allow, ["Bash(ls)"], "user settings survive");
    assert.equal(claude.hooks.Stop.length, 2, "user hook plus CodeReady hook");
    const yaml = fs.readFileSync(path.join(dir, ".pre-commit-config.yaml"), "utf8");
    assert.match(yaml, /id: other/);
    assert.match(yaml, /id: codeready/);
  });

  it("antigravity init merges groups and events, and refuses invalid JSON", () => {
    const dir = repo("cr-init-ag-");
    write(dir, ".agents/hooks.json", JSON.stringify({
      team: { Stop: [{ type: "command", command: "echo theirs", timeout: 30 }] },
      codeready: { SessionStart: [{ type: "command", command: "echo hi" }] },
    }, null, 2));
    const r = cli(["init", dir, "--antigravity"], dir);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /\[merge\] antigravity/);
    const merged = JSON.parse(fs.readFileSync(path.join(dir, ".agents/hooks.json"), "utf8"));
    assert.equal(merged.team.Stop[0].command, "echo theirs", "other groups survive");
    assert.equal(merged.codeready.SessionStart[0].command, "echo hi", "other events in the group survive");
    assert.equal(merged.codeready.Stop.length, 1);
    assert.match(merged.codeready.Stop[0].command, /hook antigravity/);
    const before = fs.readFileSync(path.join(dir, ".agents/hooks.json"), "utf8");
    const again = cli(["init", dir, "--antigravity"], dir);
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /\[skip\] antigravity/);
    assert.equal(fs.readFileSync(path.join(dir, ".agents/hooks.json"), "utf8"), before, "second run is a no-op");

    const bad = repo("cr-init-ag-bad-");
    write(bad, ".agents/hooks.json", "{ broken");
    const refused = cli(["init", bad, "--antigravity"], bad);
    assert.equal(refused.code, 2, refused.out);
    assert.match(refused.out, /\[refuse\] antigravity/);
    assert.equal(fs.readFileSync(path.join(bad, ".agents/hooks.json"), "utf8"), "{ broken");
  });

  it("refuses invalid JSON and never overwrites existing CI", () => {
    const dir = repo("cr-init-refuse-");
    write(dir, ".claude/settings.json", "{ broken");
    write(dir, ".github/workflows/codeready.yml", "name: mine\n");
    const r = cli(["init", dir, "--claude", "--ci"], dir);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /\[refuse\] claude/);
    assert.equal(fs.readFileSync(path.join(dir, ".claude/settings.json"), "utf8"), "{ broken");
    assert.equal(fs.readFileSync(path.join(dir, ".github/workflows/codeready.yml"), "utf8"), "name: mine\n");
  });
});

describe("agent hooks, executed for real", () => {
  function hookedRepo(): string {
    const dir = repo("cr-hook-");
    write(dir, "a.py", CLEAN);
    commitAll(dir);
    const r = cli(["init", dir, "--all", "--command", `${process.execPath} ${CLI_JS}`], dir);
    assert.equal(r.code, 0, r.out + r.err);
    return dir;
  }

  function shell(command: string, cwd: string, input: string): Run {
    const r = spawnSync(command, { cwd, shell: true, encoding: "utf8", input });
    return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
  }

  it("the generated Claude Code Stop hook blocks bad changes and passes clean ones", () => {
    const dir = hookedRepo();
    const settings = JSON.parse(fs.readFileSync(path.join(dir, ".claude/settings.json"), "utf8"));
    const command = settings.hooks.Stop[0].hooks[0].command as string;
    write(dir, "a.py", CLEAN + STUB);
    const bad = shell(command, dir, JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false }));
    assert.equal(bad.code, 0, bad.err);
    const decision = JSON.parse(bad.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /a\.py/);
    assert.match(decision.reason, /stub/);
    write(dir, "a.py", CLEAN + "\ndef sub(a, b):\n    return a - b\n");
    const clean = shell(command, dir, JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false }));
    assert.equal(clean.code, 0);
    assert.equal(clean.out.trim(), "", "clean turn ends in silence");
  });

  it("the loop guard lets an already-continued turn end", () => {
    const dir = hookedRepo();
    write(dir, "a.py", CLEAN + STUB);
    const r = cli(["hook", "claude", dir], dir, JSON.stringify({ stop_hook_active: true }));
    assert.equal(r.code, 0);
    assert.equal(r.out.trim(), "");
  });

  it("a block caused by raw complexity alone still names the offending function", () => {
    const dir = hookedRepo();
    // Cyclomatic 16 in a commented one-liner: every finding is info-level,
    // so the gate fails on raw metrics alone. The block reason must name
    // the function instead of listing nothing after "Fix these".
    const chain = Array.from({ length: 15 }, (_, i) => `${i} if x == ${i}`).join(" else ");
    write(dir, "pick.py", `# Lookup expressed as a chain; the mapping ships as code.\ndef pick(x):\n    return ${chain} else 15\n`);
    const r = cli(["hook", "claude", dir], dir, JSON.stringify({ stop_hook_active: false }));
    assert.equal(r.code, 0, r.err);
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /pick\.py/);
    assert.match(decision.reason, /complexity_regression/);
    assert.match(decision.reason, /"pick" is too complex/);
  });

  it("a complexity block still names the function when an unrelated warning is present", () => {
    const dir = hookedRepo();
    // Same raw-complexity failure as above, plus an unrelated lore warning
    // (many_params on a trivial function). The warning is visible but did
    // not fail the gate; the block reason must still name the too-complex
    // function that did.
    const chain = Array.from({ length: 15 }, (_, i) => `${i} if x == ${i}`).join(" else ");
    write(
      dir,
      "pick.py",
      `# Lookup expressed as a chain; the mapping ships as code.\ndef pick(x):\n    return ${chain} else 15\n\ndef wide(a, b, c, d, e):\n    return a\n`
    );
    const r = cli(["hook", "claude", dir], dir, JSON.stringify({ stop_hook_active: false }));
    assert.equal(r.code, 0, r.err);
    const decision = JSON.parse(r.out);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /many_params/);
    assert.match(decision.reason, /complexity_regression/);
    assert.match(decision.reason, /"pick" is too complex/);
  });

  it("Codex gets a JSON block decision and Cursor gets a follow-up message", () => {
    const dir = hookedRepo();
    write(dir, "a.py", CLEAN + STUB);
    const codex = cli(["hook", "codex", dir], dir, JSON.stringify({ stop_hook_active: false }));
    assert.equal(JSON.parse(codex.out).decision, "block");
    const cursor = cli(["hook", "cursor", dir], dir, JSON.stringify({ hook_event_name: "stop" }));
    assert.match(JSON.parse(cursor.out).followup_message, /CodeReady gate failed/);
    write(dir, "a.py", CLEAN);
    assert.deepEqual(JSON.parse(cli(["hook", "codex", dir], dir, "{}").out), {});
    assert.deepEqual(JSON.parse(cli(["hook", "cursor", dir], dir, "{}").out), {});
  });

  it("the generated pre-commit entry blocks staged stubs and passes clean stages", () => {
    const dir = hookedRepo();
    const yaml = fs.readFileSync(path.join(dir, ".pre-commit-config.yaml"), "utf8");
    const entry = /entry:\s*(.+)/.exec(yaml)![1].trim();
    write(dir, "a.py", CLEAN + STUB);
    git(dir, ["add", "a.py"]);
    const bad = shell(entry, dir, "");
    assert.notEqual(bad.code, 0, "staged stub must block the commit");
    assert.match(bad.err, /stub/);
    write(dir, "a.py", CLEAN + "\ndef sub(a, b):\n    return a - b\n");
    git(dir, ["add", "a.py"]);
    assert.equal(shell(entry, dir, "").code, 0);
  });

  it("the Antigravity dialect continues on stubs and passes clean code", () => {
    const dir = hookedRepo();
    write(dir, "a.py", CLEAN + STUB);
    const bad = cli(["hook", "antigravity", dir], dir, JSON.stringify({ cwd: dir, continuationActive: false }));
    assert.equal(bad.code, 0, bad.err);
    const decision = JSON.parse(bad.out);
    assert.equal(decision.decision, "continue");
    assert.match(decision.reason, /a\.py/);
    assert.match(decision.reason, /stub/);
    write(dir, "a.py", CLEAN + "\ndef sub(a, b):\n    return a - b\n");
    const clean = cli(["hook", "antigravity", dir], dir, JSON.stringify({ cwd: dir, continuationActive: false }));
    assert.equal(clean.code, 0);
    assert.deepEqual(JSON.parse(clean.out), {}, "clean turn passes with an empty decision");
  });

  it("the Antigravity loop guard lets an already-continued turn end", () => {
    const dir = hookedRepo();
    write(dir, "a.py", CLEAN + STUB);
    const r = cli(["hook", "antigravity", dir], dir, JSON.stringify({ cwd: dir, continuationActive: true }));
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), {});
  });

  it("the Antigravity dialect gates on the payload cwd, not the path argument", () => {
    const stubDir = hookedRepo();
    write(stubDir, "a.py", CLEAN + STUB);
    const cleanDir = hookedRepo();
    write(cleanDir, "a.py", CLEAN + "\ndef sub(a, b):\n    return a - b\n");
    // Path argument names the clean repo; the payload names the stub repo.
    const blocked = cli(["hook", "antigravity", cleanDir], cleanDir, JSON.stringify({ cwd: stubDir, continuationActive: false }));
    assert.equal(JSON.parse(blocked.out).decision, "continue", "payload cwd (stub repo) must be gated");
    // And the reverse: path argument is the stub repo, payload is clean.
    const passed = cli(["hook", "antigravity", stubDir], stubDir, JSON.stringify({ cwd: cleanDir, continuationActive: false }));
    assert.deepEqual(JSON.parse(passed.out), {}, "payload cwd (clean repo) must pass");
  });

  it("the generated Antigravity command blocks from the .agents working directory", () => {
    const dir = hookedRepo();
    const hooks = JSON.parse(fs.readFileSync(path.join(dir, ".agents/hooks.json"), "utf8"));
    const command = hooks.codeready.Stop[0].command as string;
    write(dir, "a.py", CLEAN + STUB);
    // Antigravity runs the hook with .agents/ as the process cwd; the
    // payload's cwd field is what points the gate at the project.
    const agentsDir = path.join(dir, ".agents");
    const bad = shell(command, agentsDir, JSON.stringify({ cwd: dir, continuationActive: false, executionNum: 0 }));
    assert.equal(bad.code, 0, bad.err);
    const decision = JSON.parse(bad.out);
    assert.equal(decision.decision, "continue");
    assert.match(decision.reason, /stub/);
    write(dir, "a.py", CLEAN);
    const clean = shell(command, agentsDir, JSON.stringify({ cwd: dir, continuationActive: false, executionNum: 0 }));
    assert.equal(clean.code, 0);
    assert.deepEqual(JSON.parse(clean.out), {});
  });

  it("hooks respect the baseline", () => {
    const dir = hookedRepo();
    write(dir, "a.py", CLEAN + STUB);
    assert.equal(cli(["baseline", dir, "--no-external"], dir).code, 0);
    const r = cli(["hook", "claude", dir], dir, JSON.stringify({ stop_hook_active: false }));
    assert.equal(r.code, 0);
    assert.equal(r.out.trim(), "", "accepted debt does not block the turn");
  });
});
