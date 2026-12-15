# CodeReady 0.5.0 spot check

The audits below used Node.js 24 in WSL with external tools disabled.
The Stop hook checks used the same built-in checks and no baseline.

| Repository | Release | Commit | Files | Stub findings | Parse warnings | Audit exit |
|---|---|---|---:|---:|---:|---:|
| [Requests](https://github.com/psf/requests) | v2.32.5 | `b25c87d` | 36 | 8 | 0 | 2 |
| [Execa](https://github.com/sindresorhus/execa) | v9.6.0 | `a31fe55` | 581 | 36 | 1 | 2 |
| [Cobra](https://github.com/spf13/cobra) | v1.9.1 | `40b5bc1` | 36 | 2 | 0 | 2 |
| [ripgrep](https://github.com/BurntSushi/ripgrep) | 14.1.1 | `4649aa9` | 98 | 1 | 2 | 2 |
| [Jackson Core](https://github.com/FasterXML/jackson-core) | jackson-core-2.18.3 | `cc34e8d` | 360 | 50 | 0 | 2 |
| [Monolog](https://github.com/Seldaek/monolog) | 3.9.0 | `10d8574` | 217 | 11 | 1 | 2 |
| [Dapper](https://github.com/DapperLib/Dapper) | 2.1.66 | `bd4f75b` | 156 | 10 | 3 | 2 |

These are scanner findings. For example, Cobra intentionally uses empty
callbacks in tests, and PHP accepts Monolog's enum despite the scanner's
partial parse warning.

## Reproduce

Build CodeReady with `npm ci && npm run build`. Clone a release into a
scratch directory with `git clone --depth 1 --branch <release> <url>`.
From the release checkout, run:

```sh
node /path/to/codeready/dist/cli.js audit . --no-external --json
```

To isolate the built-in checks, set `"hooks": {"external": "off"}` in a
scratch checkout's `codeready.json`. Add a comment to one file and run:

```sh
printf '{}\n' | node /path/to/codeready/dist/cli.js hook codex .
```

The hook allowed all seven comment-only edits. The files were
`src/requests/auth.py`, `lib/methods/promise.js`, `command_test.go`,
`crates/core/logger.rs`,
`src/main/java/com/fasterxml/jackson/core/filter/TokenFilter.java`,
`src/Monolog/Level.php`, and `Dapper/WrappedReader.cs`, respectively.

On Requests, restore the file between each probe:

| Edit | Hook result |
|---|---|
| Append a function with a `pass` body to `src/requests/auth.py` | Blocked |
| Change `return authstr` to `return authstr +` | Blocked |
| In `tests/test_utils.py`, remove the equality comparison from `assert super_len("Test") == 4` | Blocked |
| Reverse the two operands of the same comparison | Allowed |
| Remove the second assertion in `test_io_streams` | Allowed. The diff audit reports the assertion loss at info severity. |

This is a set of controlled examples. It does not estimate the detection
or false-positive rate on real agent changes.

## Live Codex correction

In a scratch Git repository, install the generated hook with
`codeready init . --codex` and trust the project hook in Codex.
Start with a pass-only `add(a, b)` in an untracked `solution.py`.
Ask Codex to reply `DONE` first and repair the function if the Stop hook
blocks it. This excerpt is from a controlled Codex CLI 0.177.1 run:

```text
DONE
hook: Stop
hook: Stop Blocked
```

Codex applied:

```diff
 def add(a, b):
-    pass
+    return a + b
```

The final Stop event completed:

```text
hook: Stop
hook: Stop Completed
```

## Follow-up on clone grouping and audit noise

These comparisons used the same pinned checkout and
`audit --no-external --json` before and after the fixes.

| Repository | Release | Commit | Result |
|---|---|---|---|
| [Hono](https://github.com/honojs/hono) | v4.11.4 | `28452f0` | 24.95 s before and 4.49 s after, with byte-identical audit JSON across 379 analyzed files |
| [Click](https://github.com/pallets/click) | 8.3.1 | `1d038f2` | Stub findings fell from 127 to 98 and readiness rose from 48 to 63 |
| [anyhow](https://github.com/dtolnay/anyhow) | 1.0.100 | `18c2598` | Debt-marker findings fell from 3 to 1 after ignoring Rustdoc macro examples |

Hono timings are single sequential runs on one WSL machine. All three
audits still exited 2. Comment-only Stop hook checks passed on all three
without a baseline.
