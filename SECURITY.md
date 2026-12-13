# Security policy

## Supported versions

Only the latest release is supported. Fixes land there first; there are
no backports to older tags.

## Reporting a vulnerability

Report privately through GitHub: the **Report a vulnerability** button
under this repository's **Security** tab, or
<https://github.com/jddev273/codeready/security/advisories/new>.
Please do not open a public issue for a vulnerability.

For a non-sensitive bug — a wrong verdict, a crash, a bad parse — a
regular GitHub issue is the right channel.

## Scope notes

CodeReady is a local CLI and stdio MCP server. It makes no network calls
of its own and sends nothing anywhere. Two behaviours are worth knowing
when judging a report:

- When external tools are enabled, CodeReady executes the linters it
  finds on `PATH` (`ruff`, `eslint`, `mypy`, `tsc`, `vulture`, `phpstan`,
  `phpcs`). Project-local binaries are never executed unless the user
  explicitly allows them (`--allow-local-tools`), and a tree's own
  `codeready.json` cannot authorize executing its own binaries. Custom
  tools declared in `codeready.json` follow the same rule: they execute
  only under the caller's explicit opt-in (`--allow-custom-tools`). So
  do project commands declared for hooks (`hooks.commands`): they run
  only when the caller sets `CODEREADY_ALLOW_HOOK_COMMANDS=1`, and
  installing a hook is not that opt-in — a checkout that edits
  `codeready.json` cannot acquire execution rights from an install that
  predates the edit. Without the opt-in, configured hook commands are
  reported as skipped, never executed. To scan a tree you do not trust,
  run with `--no-external`.
- The security pass is syntactic pattern matching over the parse tree,
  not data-flow analysis. A finding it misses is a coverage limit, not a
  vulnerability in CodeReady; a way to make CodeReady itself execute
  code from a scanned tree, or to write outside the paths it documents,
  is in scope.
