# TypeScript adapter — design notes

## Design defaults (2026-10-11)

The typescriptAdapter also serves JavaScript (`.js/.jsx/.mjs/.cjs` map to it
in parsers.ts); grammar differences between the two TS grammars are noted
where they matter.

1. **Thresholds configurable via `.codeready.json`?**
   DEFAULT: hardcoded, matching the other adapters (LONG_WARN=20,
   LONG_FAIL=40, MANY_PARAMS=3, UNEXPLAINED_COGNITIVE=15). Configurability
   is a cross-adapter feature — when it's built, TS inherits it. Do not
   build TS-only config.

2. **Keep `poor_name`?**
   DEFAULT: LEFT OUT (`skipPoorName: true` on the adapter; `checkNames`
   gates on the flag), matching Python and C#. The cleancode fixture
   keeps the would-be cases (x, strName, tmp, thing) so the opt-out is
   exercised, not the absence of candidates.

## Grammar notes (tree-sitter-typescript, tree-sitter-wasms 0.20.x)

- `else if` parses as `else_clause` > `if_statement` (NOT nested
  if-in-if like C#/Java/Go). complexity.ts special-cases this: an
  else_clause wrapping a single if adds nothing; the inner if scores flat
  (+1, no nesting). A final `else` adds +1 cognitive, no cyclomatic.
- `switch_statement` > `switch_body` > `switch_case` / `switch_default`
  (NOT switch_section like C#). Cases score flat at the switch's level
  (+1 cognitive each); default scores 0.
- Defaulted params stay `required_parameter`/`optional_parameter` nodes
  with the default as a named child (no `assignment_pattern` wrapper in
  this grammar version) — `isTsBooleanParam` spots `= true`/`= false` via
  the `true`/`false` child nodes.
- Boolean flag detection requires an EXACT `: boolean` annotation match
  (colon stripped first) so type predicates (`x is string`, a
  `type_predicate_annotation` node) and `=> boolean` return annotations
  don't false-positive.
- `this: Foo` receiver params are `required_parameter` nodes with an
  anonymous `this` token and no name field: `paramCount` skips them (the TS
  analogue of Python's self-skip); `tsParamDetail` returns null for them.
- Destructured params (`{a, b}: Opts`) are counted but not flag-assessable
  (no single name — `tsParamDetail` returns null). Rest params (`...rest`)
  are counted; their name nests inside `rest_pattern`, also not
  flag-assessable.
- Arrow functions with expression bodies are implementations, not stubs
  (body isn't a `statement_block`). Single-identifier arrows (`x => x`)
  have no `formal_parameters` node — the param is a bare identifier child
  and is recovered by `arrowInferredParam` (mirrors C#'s inferred lambda
  params). Constructors with parameter properties are exempt from the stub
  check (the properties do the work).
- Methods without an accessibility modifier default public;
  `private`/`protected` modifiers and `#`-prefixed names are internal.
- Decorator names are extracted (`@Test()` → `"Test"`, dotted prefixes
  stripped) so `isTestFn` recognizes decorated test methods. NOTE: the
  grammar puts `@Deco` as a PRECEDING SIBLING of the declaration, not a
  child — `tsDecoratorNames` scans backwards over decorator siblings
  (skipping comments).
- `numberValue` goes through `Number()`, which handles hex/binary/octal
  and `_` separators uniformly.
- Abstract methods parse as `abstract_method_signature`, NOT
  `method_declaration` — they are not discovered (see below).

## Not discovered (conservative set)

- `abstract_method_signature` nodes (no body to analyze; the class itself
  is still an exportedType). Future work if missing_doc_comment wants them.
- Property getters/setters parse as plain `method_definition` — the grammar
  doesn't distinguish them, so they ARE discovered as methods (unlike C#,
  which skips accessors deliberately). Trivial getters will show up as
  short clean methods; acceptable.

## Param carve-outs (found 2026-10-11 via grammar probes)

- Explicit `this: Foo` receiver params don't count toward `many_params`
  (were counted before the fix — a 4-arg method with a receiver read as 5).
- Type-predicate returns (`: x is string`) and `=> boolean` callbacks are
  not `flag_argument` (exact-annotation match).
- Destructured/rest params are never `flag_argument` (no assessable name).

## Dogfood carve-outs (found 2026-10-11 auditing our own src/)

- Object-literal methods (`export const a: LangAdapter = { discover()… }`)
  are NOT marked exported: they implement an interface whose contract —
  with doc comments — lives on the interface type. Before the fix every
  adapter method was flagged `missing_doc_comment` (100+ noise findings on
  our own codebase). Trade-off: an unannotated exported object's methods
  are also exempt (false negative) — preferred over the noise.
- A method is exported only if its enclosing class is exported: public
  methods of a module-private class (e.g. `class UF` in duplication.ts)
  are not public API. `abstract_class_declaration` is tracked as a class
  (it wasn't — its methods fell through to the default branch).
- `isPlaceholderReturn` exempts guard clauses: `if (!x) return []` /
  `catch { return []; }` are legitimate early returns, not unfinished
  functions (the shared `insideGuardIf` helper in `adapter.ts` stops at
  function boundaries). Dogfooding flagged our own `tsDecoratorNames`
  (`if (!parent) return [];`) before the fix.
