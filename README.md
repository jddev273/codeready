# CodeReady

**Stop AI coding agents from declaring bad code done.**

A deterministic gate for unfinished, stubbed, overly complex or regressing code — before the agent says it is finished.

CodeReady doesn't clean up slop after the fact. It runs while you code and stops slop from being called done in the first place.

**Write. Verify. Correct. Continue.**

CodeReady is a fast, deterministic quality gate for coding agents — Codex, Claude Code, and others. It checks the tree an agent leaves behind for stubs, placeholder returns, empty exception handlers, and self-admitted TODO markers, and returns a pass/fail verdict. It makes no AI calls of its own — no API keys, no inference costs: an independent, deterministic check on the work, not another model asked to review the first one.

A code-quality gate only works if it runs every time — before every “done”, not just in CI. CodeReady is a local CLI and MCP gate built to be run that often: it answers in seconds. Its own 10,187-line source analyzes in ~1 second on a modest dev box, and a full audit of this repository takes ~4 seconds. Checks that take minutes to answer tend to be run later, then rarely, then not at all.

Deterministic code quality and completeness metrics. No network, no models, no guessing: same tree in, byte-identical JSON out.

**Languages (7):** Python, TypeScript/JavaScript, Go, Rust, Java, PHP, C# (`web-tree-sitter`).
**External linters orchestrated (7):** `ruff`, `eslint`, `mypy`, `tsc`, `vulture`, `phpstan`, `phpcs`.
**Interfaces:** CLI (`codeready`), stdio MCP server (`codeready-mcp`), SARIF 2.1.0 (`--sarif`).

```mermaid
flowchart LR
  S["Source tree + codeready.json"] --> P["tree-sitter ASTs (7 languages)"]
  S --> E["External linters (7 tools, parallel)"]
  P --> M["Complexity, Completeness, Clones, Coupling, CK, Security"]
  E --> N["Normalized Findings + Evidence Tiers"]
  M --> N
  N --> O["CLI Gate (0/1/2) · JSON · SARIF 2.1.0 · stdio MCP"]
```

## Quickstart

```sh
git clone https://github.com/jddev273/codeready.git
cd codeready
npm ci && npm run build
node dist/cli.js analyze ./src --no-external
# optional: expose `codeready` and `codeready-mcp` globally
npm link
```

Sample run on CodeReady's own `src/` (`node dist/cli.js analyze ./src --no-external`):

```text
codeready analyze .../codeready/src
gate: PASS   input: 145c5d74e98fa857
files: 43   loc: 10187   functions: 1069
cyclomatic: avg 2.77, max 10   cognitive: avg 2.15, max 10
readiness: 100/100   worst file: 100/100 (baseline.ts)
findings: redundant_comment=9
```

That run takes ~1 second of wall-clock time; the full output continues with a top-hotspots list.

## Use it from a coding agent (MCP)

CodeReady ships a stdio MCP server (`codeready-mcp`, also available as `codeready mcp`) that exposes the same checks as tools — `analyze`, `audit`, `hotspots`, `compare`, `trend` — so an agent can verify its own work before calling it done. After the Quickstart build and `npm link`, add it to your agent's MCP configuration:

```json
{
  "mcpServers": {
    "codeready": {
      "command": "codeready-mcp"
    }
  }
}
```

The server runs locally and makes no network or AI calls.

## Commands

```sh
codeready analyze <path> [--json] [--sarif] [--top N] [--task T]
         [--with ruff,mypy] [--without eslint] [--no-external] [--allow-local-tools]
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
| `analyze` | Where is the complexity? Gate: fail if any function has cyclomatic > 15 or cognitive > 15; warn above 10. |
| `audit` | Is the work actually finished? Stubs, SATD markers, empty exception handlers, placeholder returns. Fail on any stub; warn below readiness 90. |
| `hotspots` | Riskiest functions: cognitive × churn when git history exists, else top-N by complexity. |
| `compare` | Did this change make things worse? Task-aware gate over directories or git refs (see below). |
| `trend` / `record` | Metric history per commit; regressions surface as deltas. |
| `baseline` | Record existing debt once. Runs with `--baseline` block only new or worsened findings, so a legacy repo can adopt the gate today. |
| `init` | Wire the gate into Claude Code, Codex, Cursor, Antigravity, pre-commit and GitHub Actions in one command. Existing config is merged, never overwritten. |

## Hooks, diff scope and the baseline ratchet

`codeready init .` installs the gate where "done" actually happens. Claude
Code and Codex Stop hooks block the turn from ending on failed findings and
hand the agent the list. Antigravity's Stop hook answers with a continue
decision carrying the same list, so the agent re-enters the loop instead of
ending the turn. Pre-commit checks staged files. CI audits the full
tree. Cursor's stop hook cannot block, so it sends the findings back as a
follow-up message and is labeled advisory.

Agent hooks check only the changed files, so the gate stays fast in a large
repo:

```sh
codeready audit . --changed    # staged + unstaged + untracked
codeready audit . --staged
```

For a repo with existing debt, record it once and ratchet from there:

```sh
codeready baseline .           # writes .codeready-baseline.json, commit it
codeready audit . --baseline   # accepted debt passes, new debt blocks
```

Finding identity carries no line numbers, so moving code does not resurrect
accepted findings. Complexity is ratcheted per function. Full details,
including what blocks, what only advises, and how to remove each
integration: [docs/integrations.md](docs/integrations.md).

## External tool orchestration

CodeReady does not reimplement linters — it calls them. When `ruff`,
`eslint`, `mypy`, `tsc`, `vulture`, `phpstan`, or `phpcs` are installed
(`PATH` only, by default), their
JSON/text output is ingested, normalized into findings (`kind: "external"`,
`evidence: "external"`, `source` + `ruleId` preserved), and folded into the gate. Installed tools run in parallel, so the gate's wall-clock stays close to the slowest single tool rather than the sum of all of them.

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
never executed by default — analyzing an unfamiliar tree must not run that
tree's code. When one is found but skipped, the run says so. To use
project-local tools on a tree you trust, pass `--allow-local-tools` or set
`CODEREADY_ALLOW_LOCAL_TOOLS=1`. A tree's own `codeready.json` can request
local binaries with `"allowLocalBinaries": true`, but a tree cannot
authorize execution of its own code, so the request alone is ignored.

External tools load the analyzed tree's own configuration and plugins —
that is how ESLint and friends work. When scanning a tree you do not
trust, run with `--no-external`, or in a sandbox, so no tree-supplied
code executes at all.
`--sarif` emits SARIF 2.1.0 for GitHub code scanning; see
`examples/github-action.yml` for a PR-gate workflow.

## Security pass

Deterministic, tree-sitter based (no new dependencies). These are
syntactic pattern checks over the parse tree — not data-flow or taint
analysis: they flag suspicious shapes, they do not prove a path from
source to sink.

- **hardcoded_secret** — secret-shaped names (`*_key`, `password`, `token`…)
  bound to high-entropy literals. Paths, URLs, and namespaced labels
  (`"cj:access_token"`) are excluded — precision over recall.
- **dangerous_call** — `eval`/`exec` (fail), `os.system`, `shell=True`,
  `pickle.loads`, `yaml.load` without a Loader, `child_process.exec`.
- **sql_injection** — SQL-keyword string + dynamic construction (`+` / f-string
  / template interpolation) passed to `execute`/`query`/`raw`.
- **bare_except** — `except:` / `except Exception:`.

## Coupling

Import graph over local modules: `fanOut` (imports) / `fanIn` (imported by)
per file. `high_coupling` fires above the configured fan-out thresholds.
Tells you where a change ripples before you make it.

## Class metrics (CK subset)

Per class/struct: **WMC** (sum of method cyclomatic), **DIT** (inheritance
depth, local bases), **NOC** (direct children), **LCOM** (Henderson-Sellers
cohesion, 0–1). Findings: `god_class` (WMC > 50, or > 30 with LCOM > 0.8),
`deep_hierarchy` (DIT ≥ 5). Class-level CBO/RFC are deliberately absent —
they need type resolution; syntactic guesses would be noisy, and module
coupling already answers the practical question.

## Duplication detection

Normalized token-sequence clone detection (Type-1 exact + Type-2 renamed
clones): identifiers → `ID`, numbers → `NUM`, strings → `STR`, then every
30-token window is hashed and matching windows are extended to maximal
length. A clone class needs ≥ 10 lines and 2+ occurrences; pervasive
idiom (>50 occurrences) and generated migrations are excluded.

`duplicationRate` (% of lines covered by any clone) is reported in the
summary; each occurrence is a `[strong]`-evidence warning finding.
`compare --task ai_generated_review` fails on any duplication —
generated code must not copy-paste.

## The completeness layer

This is the differentiator. Linters check style; CodeReady checks whether the
job was left unfinished:

- **stub** — `pass`-only / `...` / `raise NotImplementedError` bodies, empty `{}` bodies, docstring-only bodies, `throw new Error("not implemented")`
- **satd** — `TODO` / `FIXME` / `HACK` / `XXX` markers in comments
- **empty_catch** — exception handlers that swallow silently
- **placeholder_return** — `return {}` / `return []` in non-trivial functions, and any function whose only statement returns an empty literal (`[]`, `{}`, `null`, `""`, …)

Deliberate no-ops are respected, not flagged — but the comment has to say
so: an explicit marker ("deliberately empty", "deliberate no-op") exempts
an empty body, while an ordinary descriptive comment does not. Empty
exception handlers accept an explanatory comment ("best effort, ignore").
`@abstractmethod`s and idiomatic empty TS constructors are not stubs.
A `# TODO` comment is never an explanation.

**Readiness score** (0–100, per file, LOC-weighted for the repo):

```
readiness = max(0, 100 − 12·stubs − 4·satd − 6·empty_catch − 4·placeholder_returns)
```

The repo-level score is a size-weighted aggregate across files, not a
probability that the work is complete — a small unfinished file barely
moves it. Reports therefore print the worst file's readiness next to the
headline number, and the JSON and MCP verdicts carry `minReadiness` and
`minReadinessFile` alongside it.

## Clean Code checks (evidence tier `[lore]`)

Rule-of-thumb heuristics in the tradition of Robert C. Martin's *Clean Code*
(2008), honestly scoped to what static analysis can detect — no guessing at
intent:

- **long_function** — warn > 20 LOC, high-line > 40 (`[lore]` findings warn
  on the default gate rather than hard-failing builds).
- **many_params** — > 3 parameters suggests a parameter object.
- **flag_argument** — boolean parameter: a flag means the function does two
  things. TS requires an exact `: boolean` annotation so predicate callbacks
  (`=> boolean`) don't false-positive; untyped languages also catch
  `= True`/`= False` defaults.
- **magic_number** — unnamed numeric literals in logic (existing check;
  excludes -1/0/1 and array indices). Constants explain intent.
- **commented_out_code** — comments that parse as code, verified with the real
  parser (not a regex guess). Dead code with a pulse.
- **redundant_comment** — comment whose tokens substantially overlap the code
  it describes (the comment restates, doesn't explain). Skips doc-position
  comments, questions, and NOTE:/WARNING: prefixes.
- **missing_doc_comment** — exported/public functions, classes, and interfaces
  without a leading doc comment. Internal helpers are exempt; the public
  surface must explain itself. Test functions exempt; Python docstrings count.
- **unexplained_complexity** — cognitive complexity ≥ 15 with zero comments.
  Complex code with no explanation of *why* is the maintainability killer.

The philosophy is enforced as a pair: `redundant_comment` +
`commented_out_code` forbid noise; `missing_doc_comment` +
`unexplained_complexity` require signal. Comment the why, not the what.

## Compare tasks

- `feature_addition` — fail on new warning-level findings or completeness regression
- `refactor` — fail if total cyclomatic or cognitive complexity increased, or on new warning-level findings
- `bugfix` — fail on new warning-level findings in touched code
- `ai_generated_review` — fail on any remaining stub, SATD marker, dead code,
  duplication, or security finding. External linter findings count as
  new-severe findings under this task.

## Churn × complexity

When the target is a git repo, per-file commit churn (default 90-day window)
is fused with complexity into a risk score:

```
risk = cognitive × (1 + ln(1 + churn))
```

`hotspots` ranks by risk instead of raw complexity. The best defect predictor
in the literature is "complex *and* frequently changed" — this is that, as a
number. `record` snapshots per-commit metrics to `.codeready/trend.jsonl`;
`trend` shows history and `compare` reports regressions against it.

## Metrics and evidence tiers

Every finding carries its evidence tier — how much science backs the signal:

| Tier | Meaning |
|---|---|
| `[strong]` | replicated across studies (e.g. unreachable code) |
| `[moderate]` | some empirical support |
| `[vendor]` | vendor default, limited independent validation (cognitive ≤ 15) |
| `[lore]` | industry rule of thumb, no strong evidence (long methods, magic numbers) |
| `[codeready]` | our own completeness heuristics — greenfield, no academic precedent |
| `[external]` | a third-party tool's judgment, ingested verbatim (`ruff`, `eslint`, `mypy`, `tsc`, `vulture`, `phpstan`, `phpcs`) |

Notes the research forced on us:

- Cyclomatic "10" is McCabe's own 1976 recommendation, not an empirical
  cutoff. We warn > 10, fail > 15 (NIST allows 15 with justification).
- LOC is the strongest single defect correlate — complexity is always
  reported alongside size, never alone.
- Smell effects shrink after size normalization (Olbrich et al. 2010), so
  `long_method` fires on lines **and** complexity jointly.
- SATD is a *readiness* signal, not a defect predictor.

## Cognitive complexity deviations from SonarSource

Faithful to Campbell where it matters, with documented judgment calls:

- `else if` chains are flat (+1 each, no nesting increase) in both languages.
- Boolean operator chains (`a && b || c`) score +1 per maximal same-operator
  run, +1 per alternation; conditions are scored at the *outer* nesting level
  (`if (a && b)` at top level = +1 if, +1 for the chain).
- `switch`/`case`: cases sit at the switch's level (+1 + outer nesting each),
  no compounding.
- Comprehensions count as loops (including `if` filters).

## Determinism

No timestamps, no randomness, sorted output. `inputHash` (sha256 of sorted
paths + contents) lets you verify a rerun. Tested: two runs are byte-identical
for the same tree at the same path — the JSON payload records the absolute
`root` path, and external-tool findings depend on the installed tool
versions, which are recorded in `externalTools`. Runtime timing metadata is
excluded from the JSON output; pin your linters for reproducible gates.

## Clone-detection exclusions

Framework boilerplate is excluded from clone detection (never from metrics):
Django `migrations/`, `apps.py`, `urlpatterns` files; Rails `db/migrate/`,
`config/routes.rb`. Repetition there is convention, not debt. Add your own via
`cloneIgnore` (regex list) in `codeready.json`. Deliberately conservative:
`admin.py` is *not* excluded — it routinely carries real custom logic.

## Limits (honest)

- Won't judge architecture, naming, or correctness.
- `unused_function` is a heuristic — framework-wired entry points (decorated
  functions, exports) are excluded, but dynamic dispatch can still fool it.
- Magic numbers only surface inside already-complex functions (CC > 10).
- Minified/bundled files (`*.min.js`, `*.bundle.js`, `*.min.css`) are skipped.
- Security pass is syntactic and currently covers Python and
  TypeScript/JavaScript: it won't catch novel exfiltration, and
  `hardcoded_secret` trades recall for precision (weak passwords may pass).
- Churn needs a git repo with history; shallow clones understate risk.
- Cognitive complexity won't match SonarQube number-for-number (documented
  deviations above) — treat it as CodeReady's own dialect.
