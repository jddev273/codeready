# Python adapter — design notes

## Design defaults (2026-10-11)

1. **Thresholds configurable via `.codeready.json`?**
   DEFAULT: hardcoded, matching the other adapters (LONG_WARN=20,
   LONG_FAIL=40, MANY_PARAMS=3, UNEXPLAINED_COGNITIVE=15). Configurability
   is a cross-adapter feature — when it's built, Python inherits it. Do not
   build Python-only config.

2. **Keep `poor_name`?**
   DEFAULT: LEFT OUT (`skipPoorName: true` on the adapter; `checkNames`
   gates on the flag), matching the C# and TypeScript adapters. The cleancode
   fixture keeps the would-be cases (x, strName, tmp, thing) so the opt-out
   is exercised, not the absence of candidates.

## Grammar notes (tree-sitter-python, tree-sitter-wasms 0.20.x)

- `elif_clause` / `else_clause` are flat breaks (+1 cognitive, no nesting;
  elif also +1 cyclomatic). `if_statement` nests.
- `except_clause` has NO `body` field in this grammar version —
  `isEmptyCatch` falls back to finding the `block` named child. The same
  fallback covers `except_group_clause` (3.11 `except*`, a distinct node
  type the adapter now includes in `catchKinds`).
- `boolean_operator` carries the operator in an `operator` field
  (`and`/`or`); `boolOps` flattens the left spine like the other adapters.
- Comprehension clauses (`for_in_clause`, `if_clause`) are flow breaks —
  deliberate: a filtered comprehension is a genuine decision point.
- `match`/`case` parses as `match_statement` > `case_clause`; cases score
  +1 flat via `extraCyclomatic` (mirrors switch_default handling
  elsewhere). Ternaries are `conditional_expression` (+1).
- Splat params are `list_splat_pattern` / `dictionary_splat_pattern`
  (NOT `*_splat_parameter` — the old spelling silently dropped `*args` /
  `**kwargs` from param counts; fixed 2026-10-11). Typed splats
  (`*args: bool`) wrap in `typed_parameter`.
- `/` and `*` separators are `positional_separator` / `keyword_separator`
  nodes; skipped by text match in `paramsOf`/`paramInfo`.
- `self`/`cls` (bare or annotated) are skipped in `paramsOf`/`paramInfo`
  for methods — the receiver is not an argument. Bare `identifier` params
  carry the name directly (no children); `pyParamDetail` handles them
  explicitly (a missing branch silently dropped them from paramInfo while
  paramsOf counted them — fixed 2026-10-11).
- A docstring as the first statement counts as a doc comment (in addition
  to leading `#` comments, which attach above `decorated_definition`).
- `@abstractmethod` functions are exempt from the stub check (design
  pattern, not incompleteness). A docstring-ONLY body is still a stub —
  it documents nothing that exists yet.
- Decorated module-level functions (`@app.route`, `@require_POST`) count
  as exported: they're wired by name elsewhere, never "unused".
- `isNamedConstant` accepts `annotated_assignment` targets too
  (`MAX_X: int = 5`).
- `numberValue` goes through `Number()`, which handles `0x`/`0o`/`0b`
  and `_` separators uniformly.

## Not discovered (conservative set)

- Nothing Python-specific is excluded beyond the shared policy; lambdas
  are discovered but never stub/doc-checked (expression bodies).

## Param carve-outs (found 2026-10-11 via grammar probes)

- `*args` / `**kwargs` (typed or not) count toward `many_params` — they
  were invisible before the splat-pattern fix.
- `except*` (`except_group_clause`) gets the same empty-catch treatment as
  `except` (was a false negative before).
- `self`/`cls` never count, bare or annotated (`self: Foo`).

## Dogfood carve-outs (found 2026-10-11 auditing our own code)

- A method is exported only if its enclosing class is public: public
  methods of a `_Private` class are not public API (same noise class as the
  TS adapter's module-private classes — `missing_doc_comment` on
  internals).
- `isPlaceholderReturn` exempts guard clauses: `if not x: return []` is a
  legitimate early return, not an unfinished function (the shared
  `insideGuardIf` helper in `adapter.ts` stops at function boundaries).
