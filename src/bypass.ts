// Anti-bypass: the completeness layer's logic applied to cheating the
// gate itself. Suppression comments and skipped tests are reported as
// findings (evidence tier [codeready]) so a change cannot quietly opt
// itself out of the checks that would have caught it. Detection is
// deliberately narrow: a directive must start a comment line, and skip
// markers must sit on a test construct — the same words in prose, string
// literals and documentation examples never fire.
import { Finding, Severity } from "./model";
import { LangAdapter, SyntaxNode, SyntaxTree, makeNodeFinding, nodeText } from "./languages/adapter";
import { CompletenessOptions } from "./completeness";

/** Inputs for anti-bypass analysis on one parsed file. */
export interface BypassInput {
  adapter: LangAdapter;
  tree: SyntaxTree;
  file: string;
  checks?: CompletenessOptions;
}

interface Hit {
  ruleId: string;
  severity: Severity;
  message: string;
}

/** One physical line of a comment with its markers stripped. */
function commentLines(text: string): string[] {
  return text.split("\n").map((line) =>
    line
      .replace(/^\s*(?:\/\/+|#+|\/\*+|\*)\s?/, "")
      .replace(/\*\/\s*$/, "")
      .trim()
  );
}

function blanket(directive: string, scope: string): Hit {
  return {
    ruleId: directive,
    severity: "warning",
    message: `blanket suppression "${directive}" names no rule — it silences every check ${scope}`,
  };
}

function specific(directive: string, rules: string, scope: string): Hit {
  return {
    ruleId: `${directive}:${rules}`,
    severity: "info",
    message: `suppression "${directive}" silences rule(s) ${rules} ${scope}`,
  };
}

/** The hash-comment directives (Python style) a comment line starts with, if any. */
function hashDirective(line: string): Hit | null {
  let m = /^noqa\b\s*(?::\s*(.+))?$/.exec(line);
  if (m) return m[1] ? specific("noqa", m[1].trim(), "on this line") : blanket("noqa", "on this line");
  m = /^type:\s*ignore\s*(?:\[([^\]]+)\])?/.exec(line);
  if (m) return m[1] ? specific("type: ignore", m[1].trim(), "on this line") : blanket("type: ignore", "on this line");
  m = /^pylint:\s*disable\s*=\s*(.*)$/.exec(line);
  if (m) return pylintHit(m[1].trim());
  return null;
}

/** The slash-comment directives (JS/TS style) a comment line starts with, if any. */
function slashDirective(line: string): Hit | null {
  if (/^@ts-ignore\b/.test(line)) {
    return {
      ruleId: "@ts-ignore",
      severity: "warning",
      message: `suppression "@ts-ignore" silences the type error on the next line and cannot name a rule`,
    };
  }
  const m = /^eslint-disable(-next-line|-line)?\b\s*(.*)$/.exec(line);
  return m ? eslintHit(m[1] ?? "", m[2].trim()) : null;
}

/** The suppression directive a comment line starts with, if any. */
function suppressionInLine(line: string): Hit | null {
  return hashDirective(line) ?? slashDirective(line);
}

function eslintHit(form: string, rules: string): Hit {
  const directive = `eslint-disable${form}`;
  const scope = form === "" ? "for the rest of this file" : "on the targeted line";
  return rules ? specific(directive, rules, scope) : blanket(directive, scope);
}

function pylintHit(list: string): Hit {
  if (!list || /(^|,)\s*all\s*(,|$)/.test(list)) return blanket("pylint: disable", "for this file or block");
  return specific("pylint: disable", list, "for this file or block");
}

function suppressionFindings(input: BypassInput, root: SyntaxNode): Finding[] {
  const out: Finding[] = [];
  const comments = root.descendantsOfType(input.adapter.commentKind) as SyntaxNode[];
  for (const comment of comments) {
    for (const line of commentLines(nodeText(comment))) {
      const hit = line ? suppressionInLine(line) : null;
      if (hit) {
        out.push(makeNodeFinding({
          kind: "suppression", file: input.file, node: comment,
          message: hit.message, severity: hit.severity, evidence: "codeready",
        }));
        (out[out.length - 1] as Finding).ruleId = hit.ruleId;
      }
    }
  }
  return out;
}

const SKIP_CALLEE = /^(it|describe|test|context|specify|suite)\.skip(\.|$)/;
const SKIP_NAME = /^(xit|xdescribe|xtest)$/;
const SKIP_DECORATOR = /^(pytest\.mark\.skip|pytest\.mark\.skipif|unittest\.skip|unittest\.skipIf|unittest\.skipUnless)\b/;

function calleeText(call: SyntaxNode): string | null {
  const fn = call.childForFieldName("function") as SyntaxNode | null;
  return fn ? nodeText(fn).trim() : null;
}

function skipCallHit(input: BypassInput, call: SyntaxNode): Finding | null {
  const callee = calleeText(call);
  if (!callee || (!SKIP_CALLEE.test(callee) && !SKIP_NAME.test(callee))) return null;
  return makeNodeFinding({
    kind: "skipped_test", file: input.file, node: call,
    message: `skipped test: "${callee}" disables the test instead of fixing or removing it`,
    severity: "warning", evidence: "codeready",
  });
}

function skippedCallFindings(input: BypassInput, root: SyntaxNode): Finding[] {
  const out: Finding[] = [];
  for (const kind of input.adapter.callKinds) {
    for (const call of root.descendantsOfType(kind) as SyntaxNode[]) {
      const hit = skipCallHit(input, call);
      if (hit) out.push(hit);
    }
  }
  return out;
}

function skippedDecoratorFindings(input: BypassInput, root: SyntaxNode): Finding[] {
  if (input.adapter.id !== "python") return [];
  const out: Finding[] = [];
  for (const dec of root.descendantsOfType("decorator") as SyntaxNode[]) {
    const text = nodeText(dec).trim().replace(/^@/, "");
    if (!SKIP_DECORATOR.test(text)) continue;
    out.push(makeNodeFinding({
      kind: "skipped_test", file: input.file, node: dec,
      message: `skipped test: "@${text.split("(")[0]}" disables the test instead of fixing or removing it`,
      severity: "warning", evidence: "codeready",
    }));
  }
  return out;
}

/** Apply the file's check options (off / path exclusion / severity override) to raw findings. */
function applyOptions(findings: Finding[], checks?: CompletenessOptions): Finding[] {
  if (!checks) return findings;
  return findings
    .filter((f) => !checks.off.has(f.kind) && !checks.excluded.has(f.kind))
    .map((f) => {
      const severity = checks.severity[f.kind];
      return severity && severity !== f.severity ? { ...f, severity } : f;
    });
}

/**
 * Detect suppression comments and skipped tests in one parsed file.
 * Two deliberate non-goals, documented in docs/reference.md: the TS
 * expect-error directive (it fails the build when the error disappears,
 * so it cannot silently rot) and pytest's expected-failure marker (the
 * test still runs and an unexpected pass is reported).
 */
export function analyzeBypass(input: BypassInput): Finding[] {
  const root = input.tree.rootNode as SyntaxNode;
  const findings = [
    ...suppressionFindings(input, root),
    ...skippedCallFindings(input, root),
    ...skippedDecoratorFindings(input, root),
  ];
  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  return applyOptions(findings, input.checks);
}
