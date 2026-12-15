# Reference: scoring, metrics and internals

The README covers what CodeReady does and how to run it. This document
holds the reference detail behind it: how the readiness score is computed,
what the evidence tiers mean, where the complexity scoring deviates from
SonarSource, and how the clone, class-metric and clean-code passes work.

## How analysis works

```mermaid
flowchart LR
  S["Source tree + codeready.json"] --> P["tree-sitter ASTs (7 languages)"]
  S --> E["External linters (7 tools, parallel)"]
  P --> M["Complexity, Completeness, Anti-bypass, Clones, Coupling, CK, Security"]
  E --> N["Normalized Findings + Evidence Tiers"]
  M --> N
  N --> O["CLI Gate (0/1/2) · JSON · SARIF 2.1.0 · stdio MCP"]
```

## Readiness score

The completeness findings (stub, satd, empty_catch, placeholder_return)
feed a readiness score, 0–100 per file, LOC-weighted for the repo:

```
readiness = max(0, 100 − 12·stubs − 4·satd − 6·empty_catch − 4·placeholder_returns)
```

The repo-level score is a size-weighted aggregate across files, not a
probability that the work is complete — a small unfinished file barely
moves it. Reports therefore print the worst file's readiness next to the
headline number, and the JSON and MCP verdicts carry `minReadiness` and
`minReadinessFile` alongside it.

## Evidence tiers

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
for the same tree at the same path, with the same `codeready.json` config
and the same installed external tool versions — the JSON payload records the
absolute `root` path, and external-tool findings depend on the installed tool
versions, which are recorded in `externalTools`. Runtime timing metadata is
excluded from the JSON output; pin your linters for reproducible gates.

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

## Clone-detection exclusions

Framework boilerplate is excluded from clone detection (never from metrics):
Django `migrations/`, `apps.py`, `urlpatterns` files; Rails `db/migrate/`,
`config/routes.rb`. Repetition there is convention, not debt. Add your own via
`cloneIgnore` (regex list) in `codeready.json`. Deliberately conservative:
`admin.py` is *not* excluded — it routinely carries real custom logic.

## Class metrics (CK subset)

Per class/struct: **WMC** (sum of method cyclomatic), **DIT** (inheritance
depth, local bases), **NOC** (direct children), **LCOM** (Henderson-Sellers
cohesion, 0–1). Findings: `god_class` (WMC > 50, or > 30 with LCOM > 0.8),
`deep_hierarchy` (DIT ≥ 5). Class-level CBO/RFC are deliberately absent —
they need type resolution; syntactic guesses would be noisy, and module
coupling already answers the practical question.

## Clean Code checks (evidence tier `[lore]`)

Rule-of-thumb heuristics in the tradition of Robert C. Martin's *Clean Code*
(2008), scoped to what static analysis can detect — no guessing at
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

## Anti-bypass checks (evidence tier `[codeready]`)

The completeness layer's logic applied to cheating the gate itself: a
change must not quietly opt out of the checks that would have caught it.
Detection is deliberately narrow — a suppression directive must *start* a
comment line, and a skip marker must sit on a test construct — so the same
words in prose, string literals and documentation examples never fire.

- **suppression** — `noqa`, `type: ignore`, `pylint: disable=…`,
  `@ts-ignore`, and `eslint-disable` / `eslint-disable-next-line` /
  `eslint-disable-line`. A directive that names the rule(s) it silences is
  reported at info severity with the rules in `ruleId`; a blanket
  directive — no rules named, `pylint: disable=all`, or `@ts-ignore`,
  which cannot name a rule — is a warning.
- **skipped_test** — `it.skip` / `describe.skip` / `test.skip` (and the
  `context` / `specify` / `suite` aliases), `xit` / `xdescribe` / `xtest`,
  and the Python decorators `pytest.mark.skip`, `pytest.mark.skipif`,
  `unittest.skip`, `unittest.skipIf`, `unittest.skipUnless`. Warning.
- **test_weakening** — the tests themselves, tampered with by the change
  under review: a test deleted, emptied, or weakened against HEAD.
  Diff-scoped only, and covered in its own section below.

Two deliberate non-goals: `@ts-expect-error` is not flagged (it fails the
build when the error disappears, so it cannot silently rot), and
`pytest.mark.xfail` is not flagged (the test still runs, and an unexpected
pass is reported).

In a diff-scoped run — the hook case — a new non-info suppression or
skipped-test finding fails the gate outright: it blocks the turn even
though it is only warning severity, and a new test-weakening finding
does the same. One that already existed at HEAD is inherited, not new:
it is reported and never blocks (see
[New-only gating in diff-scoped runs](#new-only-gating-in-diff-scoped-runs)).
In a full run the first two kinds count at their severity
like any other finding. All three kinds accept the usual per-kind
config (`checks` severity or `"off"`, `exclude` path globs).

## Test weakening (diff-scoped only)

Where suppression and skipped_test judge one version of a file,
test_weakening compares two: the test file at HEAD and the test file in
the change. The kind exists only relative to HEAD, so full-tree runs
never report it, and a test that was already weak at HEAD and is
untouched by the change produces nothing. Coverage is Jest/Vitest
(JS/TS), pytest/unittest (Python), and Go's `testing` with testify;
other languages are not covered yet. Test files are recognized by path
convention: a `test`, `tests`, `__tests__`, `spec` or `specs` directory
segment, or a basename shaped like `*.test.*`, `*.spec.*`, `test_*.py`,
`*_test.py`, `*_test.go` or `*Test.java`. Snapshot (`.snap`) files are
excluded entirely — their content is generated, and churning it is not
tampering.

Five forms. All are warnings except the last:

- **deleted test** — a test case present at HEAD is absent from the
  changed file.
- **deleted test file** — a whole test file removed by the change,
  including when the deletion is the change's only edit.
- **emptied test** — the test still exists but lost every assertion it
  had at HEAD.
- **weakened assertion** — within one test, stronger assertions were
  traded for weaker ones, or a strong assertion was dropped with no
  replacement.
- **net assertion loss** — informational when the file loses assertions
  and a matched test has fewer assertions without moving to a table. It also
  reports otherwise unexplained losses of at least three assertions and
  a quarter of the file's total.

Assertion strength is a per-framework table. Strength 3 pins a value
down; 2 checks a property of it; 1 only asks that something exists or
is truthy:

| Strength | Jest/Vitest | pytest / unittest | Go (testify) |
|---|---|---|---|
| 3 | `toBe`, `toEqual`, `toStrictEqual`, `toHaveLength`, `toContainEqual` | `assert a == b` (any comparison), `assertEqual` and the exact-equality family | `Equal`, `EqualValues`, `ElementsMatch`, `Len`, `EqualError` |
| 2 | `toThrow`, `toMatchObject`, `toHaveProperty`, `toContain`, range and call-count matchers | `assert a is not None`, `assertIn`, `assertGreater`, `assertRaises`, `pytest.raises` | `Error`, `Contains`, `Greater`, `IsType`, `Nil`, `t.Errorf` and kin |
| 1 | `toBeTruthy`, `toBeFalsy`, `toBeDefined` | `assert x` (truthiness), `assertTrue`, `assertFalse`, `assertIsNotNone` | `True`, `False`, `NotNil`, `NotEmpty` |

A form the table does not name counts as strength 2 — neutral: it
cannot be the strong side or the weak side of a weakening on its own.
A weakening fires when a test's strength-1 count rises while its
strength-2-or-better count falls (a substitution), or when a strength-3
assertion disappears and the test's assertion total falls with it (a
drop).

What does not fire — the heuristics that keep legitimate refactors
quiet:

- **Renames.** A test that disappears under one name and appears under
  another in the same file, with an identical assertion multiset, is a
  rename. The multiset needs at least two assertions, or one of
  strength 2 or better, so trivial one-assertion tests cannot absorb
  each other.
- **Moves.** A test that appears in another file changed by the same
  diff, with the same name and the same assertions, is a move. A
  deleted test file whose tests all moved is not a deletion.
- **Helper extraction.** Assertions moved into a helper in the same
  file do not fire the emptied rule: either the file's assertion total
  did not drop, or the test newly calls a helper whose own assertions
  grew. The weakened rules accept only the helper-call evidence — a
  form swap keeps file totals level, so totals prove nothing there.
- **Tables and loops.** A test whose body gains a loop or a table form
  (`it.each`, `pytest.mark.parametrize`, a Go range over cases) is
  exempt from the emptied and weakened rules: the cases live in the
  table now, and per-test counts stop meaning anything.

Boundaries, stated plainly: Go subtests (`t.Run`) fold into their
parent test rather than counting as separate cases; an assertion moved
to a helper in a *different* file is seen as a loss unless the whole
test moved with it; chai-style `expect(x).to.equal(y)` chains are
counted at neutral strength, with their gradations unmodelled; a plain
Go conditional (`if got != want`) counts only when it reports through
`t.Error` / `t.Errorf` and kin.

## Interpreting a full-tree audit

Readiness reflects syntactic findings across the scanned tree. Empty
test doubles, base methods without abstract declarations, and no-op
implementations can be intentional and still match a stub rule.
Python overload declarations and Rustdoc `todo!()` examples are exempt.
Use `audit --changed` or a Stop hook to check newly introduced findings.
For full-tree CI, use a baseline to track new or worsened findings.

## Parse failures and partial parses

A file whose tree carries error nodes is not automatically a parse
failure. The finding fails only when the parse is not substantially
usable: more than half of the file's bytes sit inside error nodes, or
the file yielded no functions and no classes at all. Below that line
the parse is partial — the structure was extracted, and the error is
confined to a region the bundled grammar cannot read (a `const`
declaration inside a PHP enum is the known case: the shipped
tree-sitter-php grammar predates that construct, so the error node
runs from the first enum constant to the end of the enum) — and the
finding is a warning that names the affected share of the file.
Findings and metrics for the affected region may be missing either way.
A diff-scoped run fails if a tracked file that parsed cleanly at HEAD
now has a parse error, even when the rest of the file still parses.
Partial parses in new files remain advisory because the gate has no
previous parse to compare.

## New-only gating in diff-scoped runs

A diff-scoped run (the hooks, `analyze`/`audit --changed` and
`--staged`) reports everything it finds in the changed files, but its
gate judges only what the change adds or makes worse. The HEAD version
of each changed file is analyzed with the same pipeline, and the two
results are compared:

- **Findings.** stub, satd, empty_catch, placeholder_return,
  parse_error, suppression and skipped_test findings are matched
  against HEAD by the baseline identity (kind, file, enclosing
  function, source, normalized message — no line numbers), as a
  multiset: two identical findings at HEAD excuse two in the change,
  not three. A matched finding is marked `preExisting` in JSON output
  and never gates. test_weakening needs no matching — it is computed
  from the diff itself, so it is new by construction.
- **Complexity.** A function is matched to its HEAD counterpart by
  file, name and ordinal among same-named functions in the file (a
  renamed function counts as new). It gates only when it is new, or
  when a metric increased and its gate level did not improve: crossing
  a warn/fail threshold by growing gates, and growing while already
  past the fail threshold gates (worsened). A function already over a
  threshold at HEAD whose metrics are unchanged or lower does not
  gate, and neither does one whose overall level improved.
- **Readiness.** The reported score is computed exactly as in a full
  run — inherited findings count in it. The audit gate's readiness
  term, however, is computed from the non-preExisting findings only,
  so a diff whose findings are all inherited passes the gate while
  still printing the readiness those findings produce.

Full-tree runs are unaffected: there is no HEAD comparison, and every
finding gates at its severity as before. Before the first commit there
is no HEAD, so everything counts as new.

## Configuration: the tuning surface

Everything a project can tune lives in `codeready.json`; an unconfigured
install keeps the defaults described in this document. The newer keys:

- **`checks`** — per-kind severity (`"info"`, `"warning"`, `"fail"`) or
  `"off"` for the seven completeness-layer kinds: `stub`, `satd`,
  `empty_catch`, `placeholder_return`, `suppression`, `skipped_test`,
  `test_weakening`. A
  severity override changes the reported severity and how the `analyze`
  gate treats the kind. `"off"` silences the kind entirely, score
  included; the stricter `audit` keeps its own rule for stubs — a stub
  that is not off fails an audit at any severity setting, and counts
  against the readiness score.
- **`complexity`** — `cyclomaticWarn` / `cyclomaticFail` /
  `cognitiveWarn` / `cognitiveFail` (defaults 10 / 15 / 10 / 15; each warn
  must sit below its fail).
- **`readiness.warnBelow`** — the readiness score below which a run warns
  (default 90).
- **`satdAllow`** — a regular expression for SATD markers that never fire,
  for teams whose markers carry a ticket key, e.g.
  `"satdAllow": "TODO\\(JIRA-\\d+\\)"`. Matching is against the marker
  comment's text.
- **`exclude`** — per-kind path globs (`**`, `*`, `?` over root-relative
  paths): findings of that kind under a matching path are silenced, e.g.
  `"exclude": { "stub": ["fixtures/**"] }`.
- **`customTools`** — declarative extra CLI tools, each
  `{ id, command, args?, files?, format, mode?, severity?, timeoutMs? }`.
  `format` is `{ "type": "json" }` (an array of
  `{ file, line, message, severity?, ruleId? }`) or
  `{ "type": "regex", "pattern" }` with named groups `file` and `message`
  (`line`, `severity`, `ruleId` optional). `files: "changed"` (the
  default) appends the run's files to the command; `"none"` appends
  nothing. Modes work like a built-in tool's, including fail-closed
  behaviour for a `required` tool that cannot run. Execution itself needs
  the caller's opt-in — `--allow-custom-tools` or
  `CODEREADY_ALLOW_CUSTOM_TOOLS=1`; without it each declared tool appears
  in the report as a note-only run, never executed. A tree cannot
  authorize its own tools.
- **`hooks`** — the hook profile: `external` selects which built-in tools
  run in hooks (`"fast"`, the default; `"all"`; `"off"`; or a per-tool
  record), and `commands` adds project commands to hook executions (see
  [integrations.md](integrations.md#external-tools-and-extra-commands-in-hooks)).
  Those commands execute only under the caller's opt-in,
  `CODEREADY_ALLOW_HOOK_COMMANDS=1`; without it they are reported as
  skipped, never run.

A malformed `codeready.json` fails the run with the specific errors
listed — a JSON syntax error names the file and the parse problem, and
unknown keys are errors, not ignored. Every entry point (the CLI
commands, the hook and the MCP server) validates before trusting any
value, so a typo cannot silently change what the gate enforces.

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
