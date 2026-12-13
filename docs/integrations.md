# Integrations: hooks, pre-commit and CI

CodeReady only works if it runs before every "done". `codeready init` wires
that up in one command:

```sh
codeready init .              # all six integrations
codeready init . --claude --ci
codeready init . --dry-run    # show exactly what would happen, write nothing
codeready init . --command "node /path/to/codeready/dist/cli.js"
```

Existing config is merged, never overwritten. A file init cannot safely
merge is refused with the reason printed, and init exits 2. Running init
twice changes nothing the second time.

Every agent hook runs the same gate: `codeready hook <platform> .` checks
the files changed in the working tree (staged files for pre-commit) and
applies `.codeready-baseline.json` when one exists. A hook blocks on
failures the change introduces — new stubs, new parse failures and
fail-severity findings — and on warning-level findings that are
themselves attempts to dodge the gate: a new suppression comment, a
newly skipped test, or a test weakened by the change, all in the changed
files. Findings that already existed at HEAD are reported but do not
block: the hook judges the change, not the file's history.
Other warnings do not block a turn. A clean diff passes instantly.

## What blocks and what only advises

| Integration | File | Enforcement |
|---|---|---|
| Claude Code | `.claude/settings.json` | **Blocking.** A Stop hook returns a JSON block decision with the findings as the reason, so Claude keeps working instead of ending the turn. |
| VS Code Copilot (agent mode) | `.claude/settings.json` — the Claude Code file | **Blocking.** With `chat.useClaudeHooks` enabled, Copilot's agent mode reads the same settings file, and Stop is one of its hook events, so the same block decision applies. Not a separate init target: `codeready init . --claude` is the wiring. |
| Codex | `.codex/hooks.json` | **Blocking.** A Stop hook returns a JSON block decision, which Codex turns into a continuation prompt. Project hooks must be reviewed and trusted once via `/hooks` before they run. |
| Cursor | `.cursor/hooks.json` | **Advisory.** Cursor's stop hook cannot block the turn from ending. On failure it sends the findings back as a follow-up message, with a loop limit of 5. |
| Antigravity | `.agents/hooks.json` | **Blocking.** A Stop hook returns a `continue` decision with the findings as the reason, so the agent re-enters the loop instead of ending the turn. The hook gates on the project path in the hook payload, because Antigravity runs hooks from the `.agents/` folder. |
| pre-commit | `.pre-commit-config.yaml` | **Blocking.** A local system hook checks staged files and exits non-zero on failure. |
| GitHub Actions | `.github/workflows/codeready.yml` | **Blocking.** A full audit, baseline-aware. Exit 2 fails the job; exit 1 (warning) passes so warnings stay visible. |

The Stop hooks carry a loop guard: if a turn already continued because a
Stop hook blocked it (`stop_hook_active` in the Claude Code and Codex
payloads, `continuationActive` in Antigravity's), CodeReady lets it end.
The agent had its chance to fix the findings; an infinite loop helps nobody.

## External tools and extra commands in hooks

Hooks run external tools too, under a tighter profile than a full run:

- By default only the fast, file-scoped tools — `ruff` and `eslint` — run,
  and only on the changed files whose language they judge. A Python-only
  change never invokes ESLint, and a tool with no files in the change does
  not run at all.
- Every tool is capped at 30 seconds in a hook, so a slow linter cannot
  hang a turn.
- Project-scoped tools (`tsc`, `mypy`, `phpstan`, `phpcs`, `vulture`)
  judge a whole project rather than a diff, so they stay out of hooks by
  default. `hooks.external` in `codeready.json` changes the set: `"all"`,
  `"off"`, or a per-tool record such as `{ "tsc": true }`.
- Blocking in a hook is by severity, the same rule as for native findings:
  a fail-severity diagnostic (a Ruff `E9`, an ESLint error) blocks the turn
  whatever the tool's mode, and warning-level diagnostics never block on
  their own. Tool modes keep their usual meaning for the `analyze` and CI
  verdicts, and a `required` tool that cannot run fails a hook just as it
  fails any other run.
- Custom tools (`customTools`) follow the same caller opt-in as everywhere
  else; in a hook that means the `CODEREADY_ALLOW_CUSTOM_TOOLS=1`
  environment variable, since a hook invocation takes no flags.

A project can also add its own commands to the hook. `hooks.commands`
entries (`command`, optional `args`, optional `timeoutMs`, default
30 seconds) run in the project root as part of a hook execution — and
only there, never during a plain `analyze`. They are the project's own
code, so they follow the same rule as custom tools: they execute only
under the caller's explicit opt-in, the `CODEREADY_ALLOW_HOOK_COMMANDS=1`
environment variable. Installing a hook is not that opt-in — a later
checkout can edit `codeready.json`, and the edited file must not acquire
execution rights from an install that predates it. Without the opt-in,
configured commands are reported as skipped in the hook output, never
executed. With it, a command that exits non-zero or times out blocks
the turn, with its output included in the reason. This is the way to put
a fast project check — one test file, a formatter in check mode — behind
the same gate.

## Harnesses without a CodeReady target

The Claude Code wiring reaches one more harness: **Grok Build** reads
`.claude/settings.json` natively, Stop hook included, so the same
`--claude` output gates it. **Qwen Code** and **OpenHands** speak the same
Claude-shaped contract from their own settings files
(`.qwen/settings.json`, `.openhands/hooks.json`); CodeReady does not
generate those files yet.

The rest have no turn-end veto CodeReady can use today, so there is no
integration to install: **Cline** (its `TaskComplete` hook is audit-only),
**Crush** (no Stop event), **Continue CLI** (loads Claude-format hooks but
does not dispatch them in current builds) and **OpenCode** (no native
Stop; gating it needs a plugin, which is separate work). Agents and
editors without a compatible hook surface — Windsurf, or a plain editor
with no agent — are likewise unsupported. The MCP server still works with
anything that speaks MCP; only the automatic Stop-hook check is missing.

## Diff-scoped runs

```sh
codeready audit . --changed    # staged + unstaged + untracked, vs HEAD
codeready audit . --staged     # staged files only
codeready analyze . --changed
```

Deleted files are dropped, renames analyze the new path, unsupported files
are ignored, and a target below the repository root only sees its own files.
A clean diff exits 0 and says so. Outside a git repository the command
fails with a plain explanation instead of silently checking everything.
Before the first commit, `--changed` still works: everything is new.

The gate in a diff-scoped run is new-only, for hooks and the CLI alike:
findings that already existed at HEAD are reported (marked `preExisting`
in JSON) but do not gate, and complexity gates only on a function that
is new, crosses a threshold in this change, or grows while already over
one. The reported readiness still counts inherited findings; the gate's
readiness term does not. The full rules are in
[reference.md](reference.md#new-only-gating-in-diff-scoped-runs).

One limit: a diff-scoped run analyzes the changed files as a set, so
cross-file passes such as duplication and coupling only see that set. Run
the full tree in CI.

## Baseline ratchet

Legacy repos should not have to fix everything before the gate becomes
useful:

```sh
codeready baseline .           # record existing debt in .codeready-baseline.json
codeready audit . --baseline   # only new or worsened debt blocks
codeready baseline . --force   # deliberately accept the current tree
```

Commit the baseline file. Finding identity is kind, file, enclosing
function, source and normalized message — no line numbers — so moving code
up or down a file does not resurrect accepted debt. Counts are ratcheted:
one accepted TODO in a function does not excuse a second. Function
complexity is ratcheted too. A function that grows past the warning line,
or a new function that arrives already complex, is reported as a
`complexity_regression`. A missing or corrupt baseline fails clearly; it
never silently passes.

Updating the baseline is a decision, not a reflex. `--force` accepts the
current tree, including anything the gate was complaining about. Read the
diff to `.codeready-baseline.json` in review the same way you would read a
suppression comment.

## Removing an integration

- Claude Code / VS Code Copilot: delete the CodeReady entry from the
  `Stop` hooks in `.claude/settings.json`. Codex: the same entry in
  `.codex/hooks.json`.
- Cursor: delete the CodeReady entry from `hooks.stop` in
  `.cursor/hooks.json`.
- Antigravity: delete the `Stop` entry from the `codeready` group in
  `.agents/hooks.json`.
- pre-commit: delete the local `codeready` hook from
  `.pre-commit-config.yaml`.
- CI: delete `.github/workflows/codeready.yml`.
- Baseline: delete `.codeready-baseline.json` and stop passing `--baseline`.
