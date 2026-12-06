# C# adapter — design notes

## Design defaults (2026-10-10)

1. **Thresholds configurable via `.codeready.json`?**
   DEFAULT: hardcoded, matching the other adapters (LONG_WARN=20,
   LONG_FAIL=40, MANY_PARAMS=3, UNEXPLAINED_COGNITIVE=15). Configurability
   is a cross-adapter feature — when it's built, C# inherits it. Do not
   build C#-only config.

2. **Keep `poor_name`?**
   DEFAULT: LEFT OUT for C# (`skipPoorName: true` on the adapter; `checkNames`
   gates on the flag). The conservative set excludes it.

## Grammar notes (tree-sitter-c-sharp, tree-sitter-wasms 0.20.x)

- No `else_clause` node: `else if` nests `if_statement` directly (same
  deviation as Java/Go — documented in the adapter header).
- `///` doc comments are plain `comment` nodes; doc detection is positional
  (prevSiblingIsComment).
- `variable_declarator` has no `name` field — the identifier is a plain
  named child. (Bit us in isNamedConstant/localNames; fixed.)
- Const shape: field/local declaration -> variable_declaration ->
  variable_declarator. The intermediate variable_declaration node is easy
  to miss.
- Expression-bodied members use `arrow_expression_clause`, not `block`.
- `member_access_expression` fields are `expression` + `name` (NOT `object`
  like tree-sitter-java).
- Modifiers are repeated `modifier` nodes (not a `modifiers` wrapper).

## Not discovered (conservative set)

- Property accessors (usually trivial)
- Operator declarations
- Top-level statements (C# 9+ program without a class)

## Grammar gap: C# 11 raw string literals (found 2026-10-10 via ClipForge)

The tree-sitter-c-sharp build in use does NOT parse `"""` raw string
literals. Their content is parsed as C# statements: SQL like
`SELECT last_insert_rowid();` inside a raw string became a phantom
`local_function_statement` named "last_insert_rowid", which produced a false
`unused_function` finding. Fix: `discover()` skips `local_function_statement`
nodes entirely in any file whose source contains `"""`. Methods, constructors,
and lambdas are unaffected (they cannot appear inside a method body, so the
misparse cannot fabricate them). Trade-off: real local functions in
raw-string files are missed (false negative) — preferred over phantom
findings.

## Param carve-outs (found 2026-10-10 via ClipForge)

- `[DllImport]` methods are exempt from `many_params` via the new
  `isExternSignature(fn)` adapter hook (adapter.ts): P/Invoke signatures are
  dictated by the Win32 API and cannot be refactored. ClipForge's
  NativeMethods.cs had 12-param `CreateWindowExW` etc. flagged — all noise.
- `ref`/`out`/`in` bool params are not `flag_argument` (by-reference
  channels like WndProc's `handled`, not control flags).
- `Dispose(bool)` is not `flag_argument` (canonical .NET dispose pattern).

## Classes.ts / coupling.ts additions

- `discoverCSharp`: class/interface/enum/struct/record via `base_list`.
- Field access: `this.x` via member_access_expression (expression == "this").
- Coupling: `using_directive` namespaces (skips `using static` and aliases).
