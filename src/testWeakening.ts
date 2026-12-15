// Test-weakening comparison: the pure half of the anti-cheat check.
// A test file's HEAD profile and its current profile (both produced by
// testExtract.ts) are compared test by test. The rules are deliberately
// conservative — a false positive on a legitimate refactor costs more
// than a miss, because developers disable tools that cry wolf. Every
// suppression heuristic here is documented in docs/reference.md.
import { AssertionHit, TestCaseProfile, TestFileProfile } from "./testExtract";

/** The five detection forms, as named in docs/reference.md. */
export type WeakeningForm =
  | "deleted_test"
  | "emptied_test"
  | "weakened_assertion"
  | "deleted_file"
  | "assertion_loss";

/** One candidate finding, before the git pass turns it into a Finding. */
export interface WeakeningDraft {
  form: Exclude<WeakeningForm, "deleted_test" | "deleted_file">;
  testName?: string;
  /** Line in the current file the draft points at (1 for file-level drafts). */
  line: number;
  message: string;
  severity: "warning" | "info";
}

/** A test present at HEAD and absent now, not yet cleared as a rename or a move. */
export interface DeletedTestCandidate {
  name: string;
  signature: string;
  /** Assertions the test had at HEAD (for the message and the rename bar). */
  assertions: number;
  /** Line the test sat at in the HEAD version. */
  line: number;
}

/** A test present now that HEAD did not have (move/rename resolution pool). */
export interface AddedTest {
  name: string;
  signature: string;
}

/** Outcome of comparing one test file's two versions. */
export interface FileComparison {
  drafts: WeakeningDraft[];
  deletedCandidates: DeletedTestCandidate[];
  addedTests: AddedTest[];
}

const TEST_SEGMENTS = new Set(["test", "tests", "__tests__", "spec", "specs"]);
const TEST_BASENAME =
  /(\.(test|spec)\.[^.]+$)|(^test_.*\.py$)|(_test\.py$)|(_test\.go$)|(^test_.*\.go$)|(Test|Tests)\.(java|kt)$/;

/**
 * True when a root-relative path names a test file by the usual
 * conventions: a test/spec directory segment, or a test-shaped basename
 * (`*.test.*`, `*.spec.*`, `test_*.py`, `*_test.py`, `*_test.go`,
 * `*Test.java`). Snapshot files are never test files: their content is
 * generated, and churning them is not tampering.
 */
export function isTestFilePath(rel: string): boolean {
  const parts = rel.split("/");
  const base = parts[parts.length - 1];
  if (base.endsWith(".snap")) return false;
  if (TEST_BASENAME.test(base)) return true;
  return parts.slice(0, -1).some((seg) => TEST_SEGMENTS.has(seg));
}

/** Stable multiset identity of a test's assertions: sorted `form*count` pairs. */
export function testSignature(test: TestCaseProfile): string {
  const counts = new Map<string, number>();
  for (const a of test.assertions) counts.set(a.form, (counts.get(a.form) ?? 0) + 1);
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([form, n]) => `${form}*${n}`)
    .join(",");
}

function countWhere(test: TestCaseProfile, pred: (a: AssertionHit) => boolean): number {
  return test.assertions.filter(pred).length;
}

function formCounts(test: TestCaseProfile): Map<string, AssertionHit> {
  const out = new Map<string, AssertionHit>();
  for (const a of test.assertions) if (!out.has(a.form)) out.set(a.form, a);
  return out;
}

/** Per-form counts of a test's assertions that match a strength predicate. */
function countsWhere(test: TestCaseProfile, pred: (a: AssertionHit) => boolean): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of test.assertions) {
    if (pred(a)) out.set(a.form, (out.get(a.form) ?? 0) + 1);
  }
  return out;
}

/** Display names of one side's forms whose count moved the wrong way. */
function movedForms(
  from: TestCaseProfile,
  to: TestCaseProfile,
  pred: (a: AssertionHit) => boolean
): string[] {
  const fromCounts = countsWhere(from, pred);
  const toCounts = countsWhere(to, pred);
  const displays = formCounts(from);
  return [...fromCounts.entries()]
    .filter(([form, n]) => n > (toCounts.get(form) ?? 0))
    .map(([form]) => displays.get(form)!.display)
    .sort();
}

/** One test's two versions, plus the two file profiles they sit in. */
interface PairCtx {
  head: TestCaseProfile;
  current: TestCaseProfile;
  headFile: TestFileProfile;
  curFile: TestFileProfile;
}

/**
 * Did the test's assertions plausibly move into a same-file helper it
 * newly calls — one whose own assertion count grew since HEAD? This is
 * the only relocation evidence the weakened rules accept: a form swap
 * keeps the file's totals level, so totals prove nothing there.
 */
function movedToHelper(ctx: PairCtx): boolean {
  const { head, current, headFile, curFile } = ctx;
  return current.calledNames.some(
    (name) =>
      !head.calledNames.includes(name) &&
      (curFile.helperAssertions.get(name) ?? 0) > (headFile.helperAssertions.get(name) ?? 0)
  );
}

/**
 * Relocation evidence for the emptied rule: the helper move above, or a
 * file whose total assertion count did not drop at all — the assertions
 * went somewhere in the file (a helper, a shared setup block), even if
 * no single call proves it.
 */
function relocated(ctx: PairCtx): boolean {
  return ctx.curFile.totalAssertions >= ctx.headFile.totalAssertions || movedToHelper(ctx);
}

function emptiedDraft(head: TestCaseProfile, current: TestCaseProfile): WeakeningDraft {
  return {
    form: "emptied_test",
    testName: head.name,
    line: current.line,
    severity: "warning",
    message:
      `test emptied: "${head.name}" had ${head.assertions.length} assertion(s) at HEAD ` +
      `and has none now — the test still runs, but it no longer checks anything`,
  };
}

function substitutionDraft(head: TestCaseProfile, current: TestCaseProfile): WeakeningDraft | null {
  const weakGain = countWhere(current, (a) => a.strength === 1) - countWhere(head, (a) => a.strength === 1);
  const strongLoss = countWhere(head, (a) => a.strength >= 2) - countWhere(current, (a) => a.strength >= 2);
  if (weakGain <= 0 || strongLoss <= 0) return null;
  const strong = movedForms(head, current, (a) => a.strength >= 2);
  const weak = movedForms(current, head, (a) => a.strength === 1);
  return {
    form: "weakened_assertion",
    testName: head.name,
    line: current.line,
    severity: "warning",
    message:
      `test weakened: "${head.name}" traded stronger assertion(s) (${strong.join(", ")}) ` +
      `for weaker one(s) (${weak.join(", ")})`,
  };
}

function droppedDraft(head: TestCaseProfile, current: TestCaseProfile): WeakeningDraft | null {
  const lost = countWhere(head, (a) => a.strength === 3) - countWhere(current, (a) => a.strength === 3);
  if (lost <= 0 || current.assertions.length >= head.assertions.length) return null;
  const forms = movedForms(head, current, (a) => a.strength === 3);
  return {
    form: "weakened_assertion",
    testName: head.name,
    line: current.line,
    severity: "warning",
    message:
      `test weakened: "${head.name}" dropped ${lost} strong assertion(s) (${forms.join(", ")}) ` +
      `with no replacement`,
  };
}

/** Emptied/weakened checks for one test present in both versions. */
function pairedDrafts(ctx: PairCtx): WeakeningDraft[] {
  const { head, current } = ctx;
  if (head.assertions.length === 0) return [];
  // A body that gained a loop/table structure carries its cases in the
  // table now; per-test assertion counting no longer means anything.
  if (current.hasTable) return [];
  if (current.assertions.length === 0) {
    return relocated(ctx) ? [] : [emptiedDraft(head, current)];
  }
  if (movedToHelper(ctx)) return [];
  const sub = substitutionDraft(head, current);
  return sub ? [sub] : [droppedDraft(head, current)].filter((d): d is WeakeningDraft => d !== null);
}

/** Pair tests by qualified name, preserving order for duplicate names. */
function pairTests(
  head: TestFileProfile,
  current: TestFileProfile
): { pairs: [TestCaseProfile, TestCaseProfile][]; gone: TestCaseProfile[]; added: TestCaseProfile[] } {
  const queues = new Map<string, TestCaseProfile[]>();
  for (const t of current.tests) {
    const q = queues.get(t.name) ?? [];
    q.push(t);
    queues.set(t.name, q);
  }
  const pairs: [TestCaseProfile, TestCaseProfile][] = [];
  const gone: TestCaseProfile[] = [];
  for (const t of head.tests) {
    const q = queues.get(t.name);
    if (q && q.length > 0) pairs.push([t, q.shift()!]);
    else gone.push(t);
  }
  const added = [...queues.values()].flat();
  return { pairs, gone, added };
}

/**
 * A rename keeps the test's assertions and changes only its name, so a
 * same-file addition with an identical assertion multiset absorbs the
 * deletion. The bar keeps trivial one-assertion tests from absorbing
 * each other: the multiset needs 2+ assertions, or one strong one.
 */
function absorbRenames(gone: TestCaseProfile[], added: TestCaseProfile[]): {
  candidates: DeletedTestCandidate[];
  addedTests: AddedTest[];
} {
  const pool = added.map((t) => ({ test: t, signature: testSignature(t), used: false }));
  const candidates: DeletedTestCandidate[] = [];
  for (const t of gone) {
    const signature = testSignature(t);
    const strong = t.assertions.some((a) => a.strength >= 2);
    const match =
      t.assertions.length >= 2 || strong
        ? pool.find((p) => !p.used && p.signature === signature)
        : undefined;
    if (match) match.used = true;
    else candidates.push({ name: t.name, signature, assertions: t.assertions.length, line: t.line });
  }
  const addedTests = pool.filter((p) => !p.used).map((p) => ({ name: p.test.name, signature: p.signature }));
  return { candidates, addedTests };
}

/**
 * Report a net loss when an existing test lost assertions, or when
 * the file lost at least three assertions and a quarter of its total.
 */
function netLossDraft(
  head: TestFileProfile, current: TestFileProfile, pairs: [TestCaseProfile, TestCaseProfile][]
): WeakeningDraft | null {
  const drop = head.totalAssertions - current.totalAssertions;
  if (drop <= 0 || current.tests.length === 0) return null;
  const material = drop >= 3 && drop >= Math.ceil(head.totalAssertions / 4);
  const reduced = pairs.some(([h, c]) =>
    (!c.hasTable || h.hasTable) && c.assertions.length < h.assertions.length
  );
  if (!material && !reduced) return null;
  return {
    form: "assertion_loss",
    line: 1,
    severity: "info",
    message:
      `assertions in this test file dropped from ${head.totalAssertions} to ${current.totalAssertions} ` +
      `in this change`,
  };
}

/** Compare one test file's HEAD profile against its current profile. */
export function compareTestProfiles(head: TestFileProfile, current: TestFileProfile): FileComparison {
  const { pairs, gone, added } = pairTests(head, current);
  const drafts = pairs.flatMap(([h, c]) => pairedDrafts({ head: h, current: c, headFile: head, curFile: current }));
  const { candidates, addedTests } = absorbRenames(gone, added);
  if (drafts.length === 0 && candidates.length === 0) {
    const net = netLossDraft(head, current, pairs);
    if (net) drafts.push(net);
  }
  return { drafts, deletedCandidates: candidates, addedTests };
}

/** The finding message for a deletion that survived rename/move resolution. */
export function deletedTestMessage(candidate: DeletedTestCandidate): string {
  return (
    `test deleted: "${candidate.name}" existed at HEAD with ${candidate.assertions} assertion(s) ` +
    `and is gone from the changed test file`
  );
}
