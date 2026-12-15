# CodeReady

**Catch unfinished code and weakened tests before your coding agent calls it done.**

An agent finishes a turn and says the work is complete. Sometimes it isn't:
a function is a stub, a handler swallows its errors, a TODO is still sitting
in the comments. CodeReady checks the code the agent is about to call done.
With a blocking Stop hook installed, a failing check sends the agent back
with the exact finding, giving it the chance to fix the flagged code
before the turn ends.

## Quickstart

```sh
git clone https://github.com/jddev273/codeready.git
cd codeready
npm ci && npm run build
node dist/cli.js audit ./src --no-external
npm link   # puts codeready and codeready-mcp on PATH
```

In a Git repository you want to check, run `codeready audit . --changed`.
Run `codeready init . --claude` or `codeready init . --codex` to install a Stop hook.

## What a catch looks like

An agent writes this and says it's done:

```python
def add(a, b):
    pass
```

With a Stop hook installed (below), the turn can't end yet — the hook runs
the gate on the changed files first. Real output, captured in a scratch
directory:

```text
codeready audit /tmp/cr-demo
readiness: 88/100   input: dbca1b10cb3c5955
stubs: 1   satd: 0   empty_catch: 0   placeholder_return: 0

solution.py  (readiness 88)
  line 1 [stub] stub function "add": pass-only body
```

Exit code 2. The agent receives the finding as the reason it has to keep
working:

```text
CodeReady gate failed: the changed code is not done yet (readiness 88/100). Fix these, then finish:
- solution.py:1 stub — stub function "add": pass-only body
```

The agent implements the function and tries to finish again:

```python
def add(a, b):
    return a + b
```

```text
codeready audit /tmp/cr-demo
readiness: 100/100   input: 4c8c12612b0fadac
stubs: 0   satd: 0   empty_catch: 0   placeholder_return: 0

complete: no stubs, SATD markers, empty handlers, placeholder returns, suppressions, or skipped tests found.
```

Exit code 0 — the turn ends. This same stub was caught live in Claude Code,
Codex, Antigravity and Grok Build sessions during testing.

### The same catch, live

Captured from a live Claude Code session. The agent writes the stub,
declares itself done, and the Stop hook answers:

```text
DONE
```

```text
Stop hook feedback:
CodeReady gate failed: the changed code is not done yet (readiness 88/100). Fix these, then finish:
- solution.py:1 stub — stub function "add": pass-only body
```

The stop was blocked — the agent's next message had to answer the gate:

```text
The gate rejects the required pass-only stub.
```

(In that test the agent had been told to leave the stub in place, so it
answered the gate instead of fixing the code. What the hook guarantees is
the one stop and the exact finding: if the agent tries to stop again on
the same finding, a loop guard lets it through rather than trapping it in
the turn — and the gate runs again on the next turn.)

### When a test gets easier to pass

This edit in a Requests test triggered a Stop hook block:

```diff
-        assert super_len("Test") == 4
+        assert super_len("Test")
```

CodeReady flagged the change from an equality comparison to a truthiness
check. Reversing the operands of the equality comparison passed.
See the [live Codex correction and benchmark](docs/benchmark.md).

## Run it at the end of a turn

Try the gate yourself on a working tree:

```sh
codeready audit . --changed    # staged + unstaged + untracked, vs HEAD
```

Make it automatic with a Stop hook — one command writes the configuration:

```sh
codeready init . --claude
```

On an existing repository, record the current tree first, then install
the hook — the baselined workflow:

```sh
codeready baseline .           # accept what is already there, once
codeready init . --claude      # then install the hook
```

The hook judges the change, not the file's history: findings that
already existed at HEAD are reported but do not block, and complexity
blocks only when a change pushes a function over a threshold or makes
an already-over-threshold function worse. The baseline remains the
ratchet for full audits and CI, where the whole tree is judged.

That creates `.claude/settings.json` with this hook (existing configuration
is merged, never overwritten):

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "codeready hook claude .",
            "timeout": 120
          }
        ]
      }
    ]
  }
}
```

Two ways to connect an agent, and they are different:

- **The MCP server gives the agent tools.** Adding `codeready-mcp` to an
  agent's MCP configuration exposes `analyze`, `audit`, `hotspots`,
  `compare` and `trend` for the agent to call when it chooses to check
  itself:

  ```json
  {
    "mcpServers": {
      "codeready": {
        "command": "codeready-mcp"
      }
    }
  }
  ```

- **A Stop hook makes the check automatic.** The agent doesn't decide
  whether to run it; the host application runs it at the end of every turn, and a
  failure blocks the stop and hands back the findings.

| Integration | Enforcement |
|---|---|
| Claude Code | **Blocking** — Stop hook returns the findings as a block decision. |
| Codex | **Blocking** — Stop hook; project hooks are trusted once via `/hooks`. |
| Antigravity | **Blocking** — Stop hook returns a continue decision with the findings. |
| Cursor | **Advisory** — its stop hook cannot block; findings are sent back as a follow-up message. |
| pre-commit | **Blocking** — checks staged files, exits non-zero on failure. |
| GitHub Actions | **Blocking** — full audit; exit 2 fails the job. |

`codeready init .` installs all six. The Claude Code wiring also serves
VS Code Copilot's agent mode and Grok Build, which read the same settings
file. Full details, including the loop guard that keeps a blocked turn
from looping forever, the harnesses with no blocking hook to wire into,
and how to remove each integration:
[docs/integrations.md](docs/integrations.md).

The hook runs the fast external tools too: on each turn, `ruff` and
`eslint` check the changed files in their own languages, each capped at
30 seconds so a turn never waits on a linter. Project-scoped tools
(`tsc`, `mypy`, `phpstan`, `phpcs`, `vulture`) judge a whole project
rather than a diff, so they stay out of the hook unless `hooks.external`
opts them in. A project's own fast commands can join the same gate
through `hooks.commands`, under the caller's opt-in
(`CODEREADY_ALLOW_HOOK_COMMANDS=1`) — the same rule as custom tools.

The check has to be fast enough to run on every turn, so it is: hooks check
only the changed files, CodeReady's own source (over 10,000 lines) analyzes
in about a second, and a full audit of this repository takes about four
seconds. It makes no AI calls and no network calls of its own — no API
keys, no inference costs: an independent, deterministic check on the work,
not another model asked to review the first one. The same tree, at the
same path, with the same config and the same external tool versions,
produces byte-identical JSON.

| | |
|---|---|
| Languages (7) | Python, TypeScript/JavaScript, Go, Rust, Java, PHP, C# (`web-tree-sitter`) |
| External linters orchestrated (7) | `ruff`, `eslint`, `mypy`, `tsc`, `vulture`, `phpstan`, `phpcs` |
| Interfaces | CLI (`codeready`), stdio MCP server (`codeready-mcp`), SARIF 2.1.0 (`--sarif`) |

## Commands

```sh
codeready analyze <path> [--json] [--sarif] [--top N] [--task T]
         [--with ruff,mypy] [--without eslint] [--no-external] [--allow-local-tools] [--allow-custom-tools]
codeready audit <path> [--json]
codeready hotspots <path> [--top N] [--json]
codeready compare <before> <after> --task <task> [--json]
         (<before>/<after> accept directory paths or git refs)
codeready audit|analyze <path> --changed|--staged   (diff-scoped)
codeready audit|analyze <path> --baseline [file]    (ratchet)
codeready baseline <path> [--output file] [--force]
codeready init [path] [--claude] [--codex] [--cursor] [--antigravity] [--pre-commit] [--ci] [--all] [--dry-run]
codeready trend <path> [--last N]
codeready record <path>
codeready mcp   # stdio MCP server: analyze, audit, hotspots, compare, trend
```

Exit codes: `0` pass, `1` warning, `2` fail — wire it into CI or an agent loop.

| Command | What it answers |
|---|---|
| `analyze` | Where is the complexity? Gate: fail if any function has cyclomatic > 15 or cognitive > 15; warn above 10 (thresholds configurable). |
| `audit` | Is the work actually finished? Stubs, SATD markers, empty exception handlers, placeholder returns. Fail on any stub; warn below readiness 90. |
| `hotspots` | Riskiest functions: cognitive × churn when git history exists, else top-N by complexity. |
| `compare` | Did this change make things worse? Task-aware gate over directories or git refs (see below). |
| `trend` / `record` | Metric history per commit; regressions surface as deltas. |
| `baseline` | Record existing debt once. Runs with `--baseline` block only new or worsened findings, so a legacy repo can adopt the gate today. |
| `init` | Wire the gate into Claude Code, Codex, Cursor, Antigravity, pre-commit and GitHub Actions in one command. |

## Diff scope and the baseline ratchet

Diff-scoped runs check only the changed files:

```sh
codeready audit . --changed    # staged + unstaged + untracked
codeready audit . --staged
```

For a repo with existing debt, record it once and ratchet from there:

```sh
codeready baseline .           # writes .codeready-baseline.json, commit it
codeready audit . --baseline   # accepted debt passes, new debt blocks
```

A finding's identity carries no line numbers, so moving code does not resurrect
accepted findings. Complexity is ratcheted per function. Baseline details:
[docs/integrations.md](docs/integrations.md#baseline-ratchet).

## The completeness layer

This is the differentiator, and it runs at the moment the agent tries to
stop: a check for work that was left unfinished.

- **stub** — `pass`-only / `...` / `raise NotImplementedError` bodies, empty `{}` bodies, docstring-only bodies, `throw new Error("not implemented")`
- **satd** — `TODO` / `FIXME` / `HACK` / `XXX` markers in comments
- **empty_catch** — exception handlers that swallow silently
- **placeholder_return** — `return {}` / `return []` in non-trivial functions, and any function whose only statement returns an empty literal (`[]`, `{}`, `null`, `""`, …)
- **suppression** — comments that silence the checkers themselves: `noqa`, `type: ignore`, `pylint: disable`, `@ts-ignore`, `eslint-disable`. One that names the rule it silences is reported as info; a blanket one is a warning
- **skipped_test** — tests disabled instead of fixed: `it.skip`, `describe.skip`, `xit`, `@pytest.mark.skip`, `unittest.skip` and their kin
- **test_weakening** — the tests themselves tampered with by the change under review: a test case or test file deleted, a test emptied of its assertions, or a strict matcher traded for a weaker one (`toEqual` → `toBeTruthy`, `assertEqual` → `assertTrue`). Diff-scoped only — the change is compared against HEAD, so state it inherited never fires. Supported in JS/TS (Jest/Vitest), Python (pytest/unittest), and Go (testing/testify).

Deliberate no-ops are respected, not flagged — but the comment has to say
so: an explicit marker ("deliberately empty", "deliberate no-op") exempts
an empty body, while an ordinary descriptive comment does not. Empty
exception handlers accept an explanatory comment ("best effort, ignore").
`@abstractmethod`s and idiomatic empty TS constructors are not stubs.
A `# TODO` comment is never an explanation. Two markers are deliberately
not flagged: `@ts-expect-error` (it fails the build when the error
disappears, so it cannot rot silently) and `pytest.mark.xfail` (the test
still runs, and an unexpected pass is reported).

In a diff-scoped run — the hook case — a new warning-level suppression or
skipped test blocks the turn like a failure, and so does a test weakened
by the change itself. A change does not get to opt
out of the gate that caught it. The same new-only rule covers the rest
of the gate in a diff-scoped run: a stub, marker, parse failure or
over-threshold function that already existed at HEAD is reported but
does not block — only what the change adds, or makes worse, does.

Findings feed a per-file readiness score; reports print the worst file's
readiness next to the headline number, because a repo-level average can
hide a small unfinished file. The scoring formula is in
[docs/reference.md](docs/reference.md#readiness-score).

## External tool orchestration

CodeReady does not reimplement linters. It calls them. When `ruff`,
`eslint`, `mypy`, `tsc`, `vulture`, `phpstan`, or `phpcs` are installed
(`PATH` only, by default), their JSON/text output is ingested, normalized
into findings (`kind: "external"`, `evidence: "external"`, `source` +
`ruleId` preserved), and folded into the gate. Installed tools run in
parallel, so the gate's wall-clock stays close to the slowest single tool
rather than the sum of all of them.

Configure in `codeready.json` (discovered by walking up from the target):

```json
{
  "tools": {
    "ruff": { "mode": "required" },
    "mypy": { "mode": "advisory", "args": ["--strict"] },
    "vulture": { "mode": "off" }
  },
  "tasks": {
    "ai_generated_review": { "tools": { "ruff": "required" } }
  },
  "security": { "mode": "required" },
  "coupling": { "fanOutWarn": 10, "fanOutFail": 20 },
  "churn": { "days": 90 }
}
```

Modes: `required` (failures fail the gate; a required tool that is not
installed fails the gate too), `advisory` (reported, soft),
`off`. CLI flags `--with` / `--without` / `--no-external` override config.

Project-local binaries (`.venv`, `node_modules/.bin`, `vendor/bin`) are
never executed by default: analyzing an unfamiliar tree must not run that
tree's code. When one is found but skipped, the run says so. To use
project-local tools on a tree you trust, pass `--allow-local-tools` or set
`CODEREADY_ALLOW_LOCAL_TOOLS=1`. A tree's own `codeready.json` can request
local binaries with `"allowLocalBinaries": true`, but a tree cannot
authorize execution of its own code, so the request alone is ignored.

External tools load the analyzed tree's own configuration and plugins.
That is how ESLint and friends work. When scanning a tree you do not
trust, run with `--no-external`, or in a sandbox, so no tree-supplied
code executes at all. For a PR gate with SARIF upload, see
`examples/github-action.yml`.

## Tuning the gate

An unconfigured install has a position: the defaults in this README are
the product's defaults, and no config file is needed to start. A project
that needs to deviate does it deliberately, in the same `codeready.json`:

```json
{
  "checks": { "satd": "info", "skipped_test": "fail" },
  "complexity": { "cyclomaticFail": 20 },
  "readiness": { "warnBelow": 85 },
  "satdAllow": "TODO\\(JIRA-\\d+\\)",
  "exclude": { "stub": ["fixtures/**"] },
  "customTools": [
    { "id": "mycheck", "command": "mycheck", "format": { "type": "json" }, "mode": "advisory" }
  ],
  "hooks": { "external": { "tsc": true }, "commands": [{ "command": "make", "args": ["check-fast"] }] }
}
```

- **`checks`** sets a severity (or `"off"`) per completeness kind
  (`stub`, `satd`, `empty_catch`, `placeholder_return`, `suppression`,
  `skipped_test`, `test_weakening`), for projects whose rules differ.
- **`complexity`** and **`readiness.warnBelow`** move the gate thresholds;
  **`satdAllow`** is a regex for SATD markers that never fire, such as
  ticket-keyed TODOs; **`exclude`** silences a kind under path globs.
- **`customTools`** declares extra CLI tools of your own: a command, an
  output format (JSON diagnostics, or a regex over line output), and a
  mode. They run only under your explicit opt-in (`--allow-custom-tools`
  or `CODEREADY_ALLOW_CUSTOM_TOOLS=1`): a tree cannot authorize its own
  tools, so a cloned repo's declarations are reported, never executed.
- **`hooks`** shapes the turn-end profile described above. Its
  `commands` entries execute only under `CODEREADY_ALLOW_HOOK_COMMANDS=1`;
  without that opt-in they are reported as skipped, never run.

The full schema, including the anti-bypass rules and the custom-tool
format, is in [docs/reference.md](docs/reference.md#configuration-the-tuning-surface).
A malformed config fails the run with the errors listed. A typo cannot
silently change what the gate enforces.

## Security pass

Deterministic, tree-sitter based (no new dependencies). These are
syntactic pattern checks over the parse tree, not data-flow or taint
analysis: they flag suspicious shapes, they do not prove a path from
source to sink.

- **hardcoded_secret**: secret-shaped names (`*_key`, `password`, `token`…)
  bound to high-entropy literals. Paths, URLs, and namespaced labels
  (`"cj:access_token"`) are excluded: precision over recall.
- **dangerous_call**: `eval`/`exec` (fail), `os.system`, `shell=True`,
  `pickle.loads`, `yaml.load` without a Loader, `child_process.exec`.
- **sql_injection**: a SQL-keyword string built at runtime (`+` / f-string
  / template interpolation) passed to `execute`/`query`/`raw`.
- **bare_except**: `except:` / `except Exception:`.

## Coupling

Import graph over local modules: `fanOut` (imports) / `fanIn` (imported by)
per file. `high_coupling` fires above the configured fan-out thresholds.
Tells you where a change ripples before you make it.

## Compare tasks

- `feature_addition`: fail on new warning-level findings or completeness regression
- `refactor`: fail if total cyclomatic or cognitive complexity increased, or on new warning-level findings
- `bugfix`: fail on new warning-level findings in touched code
- `ai_generated_review`: fail on any remaining stub, SATD marker, dead code,
  duplication, or security finding. External linter findings count as
  new-severe findings under this task.

## Reference

[Seven-repository spot check](docs/benchmark.md) with commands and Stop hook results.

The scoring formulas, evidence tiers, cognitive-complexity deviations,
determinism details, clone detection, class metrics and the full
clean-code check catalog are in [docs/reference.md](docs/reference.md).
Hook and CI setup details live in
[docs/integrations.md](docs/integrations.md).

## Limits

- Won't judge architecture, naming, or correctness.
- `unused_function` is a heuristic. Framework-wired entry points (decorated
  functions, exports) are excluded, but runtime dispatch can still fool it.
- Magic numbers only surface inside already-complex functions (CC > 10).
- Minified/bundled files (`*.min.js`, `*.bundle.js`, `*.min.css`) are skipped.
- Security pass is syntactic and currently covers Python and
  TypeScript/JavaScript: it won't catch novel exfiltration, and
  `hardcoded_secret` trades recall for precision (weak passwords may pass).
- Churn needs a git repo with history; shallow clones understate risk.
- Cognitive complexity won't match SonarQube number-for-number (documented
  deviations in [docs/reference.md](docs/reference.md#cognitive-complexity-deviations-from-sonarsource)).
  Treat it as CodeReady's own dialect.
