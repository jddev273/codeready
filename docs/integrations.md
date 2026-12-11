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
the files changed in the working tree (staged files for pre-commit), applies
`.codeready-baseline.json` when one exists, and blocks only on failures —
stubs, parse errors and fail-severity findings. Warnings do not block a
turn. A clean diff passes instantly. Hooks skip external linters so the
check stays fast and deterministic; CI and manual runs still get the full
orchestration.

## What blocks and what only advises

| Integration | File | Enforcement |
|---|---|---|
| Claude Code | `.claude/settings.json` | **Blocking.** A Stop hook returns a JSON block decision with the findings as the reason, so Claude keeps working instead of ending the turn. |
| Codex | `.codex/hooks.json` | **Blocking.** A Stop hook returns a JSON block decision, which Codex turns into a continuation prompt. Project hooks must be reviewed and trusted once via `/hooks` before they run. |
| Cursor | `.cursor/hooks.json` | **Advisory.** Cursor's stop hook cannot block the turn from ending. On failure it sends the findings back as a follow-up message, with a loop limit of 5. |
| Antigravity | `.agents/hooks.json` | **Blocking.** A Stop hook returns a `continue` decision with the findings as the reason, so the agent re-enters the loop instead of ending the turn. The hook gates on the project path in the hook payload, because Antigravity runs hooks from the `.agents/` folder. |
| pre-commit | `.pre-commit-config.yaml` | **Blocking.** A local system hook checks staged files and exits non-zero on failure. |
| GitHub Actions | `.github/workflows/codeready.yml` | **Blocking.** A full audit, baseline-aware. Exit 2 fails the job; exit 1 (warning) passes so warnings stay visible. |

The Stop hooks carry a loop guard: if a turn already continued because a
Stop hook blocked it (`stop_hook_active` in the Claude Code and Codex
payloads, `continuationActive` in Antigravity's), CodeReady lets it end.
The agent had its chance to fix the findings; an infinite loop helps nobody.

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

One honest limit: a diff-scoped run analyzes the changed files as a set, so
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

- Claude Code / Codex: delete the CodeReady entry from the `Stop` hooks in
  `.claude/settings.json` or `.codex/hooks.json`.
- Cursor: delete the CodeReady entry from `hooks.stop` in
  `.cursor/hooks.json`.
- Antigravity: delete the `Stop` entry from the `codeready` group in
  `.agents/hooks.json`.
- pre-commit: delete the local `codeready` hook from
  `.pre-commit-config.yaml`.
- CI: delete `.github/workflows/codeready.yml`.
- Baseline: delete `.codeready-baseline.json` and stop passing `--baseline`.
