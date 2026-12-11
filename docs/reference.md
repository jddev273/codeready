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
  P --> M["Complexity, Completeness, Clones, Coupling, CK, Security"]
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
