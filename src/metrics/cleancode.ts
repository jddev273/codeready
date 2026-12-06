// Clean-code ("Uncle Bob") metrics: function size, parameter lists,
// flag arguments, commented-out code, redundant comments, poor names,
// missing doc comments, unexplained complexity.
//
// The commenting philosophy, enforced as a pair: redundant_comment and
// commented_out_code forbid noise; missing_doc_comment and
// unexplained_complexity require signal. Comment the why, not the what.
//
// Conservative by design: only what static analysis can honestly detect,
// never intent guessing. Every finding is evidence tier "lore" — industry
// rule of thumb, not replicated science.
import { Finding } from "../model";
import {
  LangAdapter,
  RawFunction,
  SyntaxNode,
  nodeText,
  startLine,
  endLine,
  ancestor,
} from "../languages/adapter";
import { parseSource } from "../parsers";
import { isTestFile } from "../smells";

/** Uncle Bob: functions should be small, then smaller. */
const LONG_WARN = 20;
const LONG_FAIL = 40;
/** Uncle Bob: three params max — more means a parameter object is missing. */
const MANY_PARAMS = 3;
/** Redundant-comment overlap threshold (comment words found in the code). */
const REDUNDANT_OVERLAP = 0.5;
const MIN_COMMENT_LEN = 8;
const MAX_COMMENT_LEN = 140;
/** Cognitive complexity at/above which a comment-free function must explain itself. */
const UNEXPLAINED_COGNITIVE = 15;
/** Single-letter names allowed as loop indices / catch bindings. */
const LOOP_OK = new Set(["i", "j", "k"]);
/** Hungarian / systems-prefix encodings: the type already says that. */
const HUNGARIAN_RE = /^(str|int|bool|arr|lst|obj|dict|num|dbl|[bif])[A-Z]/;
/** Names that carry no meaning at all. */
const MEANINGLESS_RE = /^(tmp|temp|foo|bar|baz|qux|stuff|thing|asdf|xyz)$/i;
const SATD_RE = /\b(TODO|FIXME|HACK|XXX)\b/i;
/** Code-shaped content: operators/braces or a language keyword. */
const CODE_SIG_RE =
  /[=;{}()]|\b(if|for|while|return|function|class|import|from|let|const|var|def|fn|public|private|protected|new|throw|try|catch|elif|else|switch|case|foreach|echo|print)\b/;
const STOPWORDS = new Set(
  "a,an,the,of,to,in,on,for,and,or,is,are,be,with,this,that,it,as,by,from,at,we,you,into,over,under,do,does,not,no,so,such,than,then,when,where,all,any,each,per".split(
    ","
  )
);

interface FnCtx {
  raw: RawFunction;
  id: string;
  loc: number;
  cyclomatic: number;
  cognitive: number;
}

interface PushInput {
  kind: Finding["kind"];
  node: SyntaxNode;
  message: string;
  severity: Finding["severity"];
  functionId?: string;
}

interface CheckCtx {
  adapter: LangAdapter;
  tree: any;
  file: string;
  functions: FnCtx[];
  push(input: PushInput): void;
}

/**
 * Run the clean-code check set over one parsed file. Findings are
 * evidence tier "lore" throughout: Uncle Bob's rules are industry wisdom,
 * not replicated science — enforced here because they keep agent-written
 * code maintainable, not because a study blessed the thresholds.
 */
export async function analyzeCleanCode(args: {
  adapter: LangAdapter;
  tree: any;
  file: string;
  functions: FnCtx[];
}): Promise<Finding[]> {
  const findings: Finding[] = [];
  const ctx = makeCtx(args, findings);
  if (!isTestFile(ctx.file)) {
    checkSize(ctx);
    await checkCommentedCode(ctx);
    checkNames(ctx);
  }
  for (const pass of [checkParams, checkRedundantComments, checkMissingDoc, checkUnexplained]) pass(ctx);
  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  return findings;
}

function toFinding(file: string, input: PushInput): Finding {
  return {
    kind: input.kind,
    file,
    line: startLine(input.node),
    column: input.node.startPosition.column as number,
    message: input.message,
    functionId: input.functionId,
    severity: input.severity,
    evidence: "lore",
  };
}

function makeCtx(
  args: { adapter: LangAdapter; tree: any; file: string; functions: FnCtx[] },
  findings: Finding[]
): CheckCtx {
  return {
    adapter: args.adapter,
    tree: args.tree,
    file: args.file,
    functions: args.functions,
    push: (input) => {
      findings.push(toFinding(args.file, input));
    },
  };
}

interface FnFinding {
  kind: Finding["kind"];
  message: string;
  severity: Finding["severity"];
}

/** Shorthand for findings attached to a function. */
function flagFn(ctx: CheckCtx, fn: FnCtx, finding: FnFinding): void {
  ctx.push({
    kind: finding.kind,
    node: fn.raw.node,
    message: finding.message,
    severity: finding.severity,
    functionId: fn.id,
  });
}

/** Depth-first walk; return true from visit to prune the subtree. */
function walkTree(node: SyntaxNode, visit: (node: SyntaxNode) => boolean): void {
  if (visit(node)) return;
  for (const child of node.namedChildren as SyntaxNode[]) walkTree(child, visit);
}

function checkSize(ctx: CheckCtx): void {
  for (const fn of ctx.functions) reportSize(ctx, fn);
}

function reportSize(ctx: CheckCtx, fn: FnCtx): void {
  if (fn.loc > LONG_FAIL) {
    flagFn(ctx, fn, {
      kind: "long_function",
      message: `"${fn.raw.name}" is ${fn.loc} lines — functions should be small, then smaller`,
      severity: "fail",
    });
  } else if (fn.loc > LONG_WARN) {
    flagFn(ctx, fn, {
      kind: "long_function",
      message: `"${fn.raw.name}" is ${fn.loc} lines — consider splitting`,
      severity: "warning",
    });
  }
}

function checkParams(ctx: CheckCtx): void {
  for (const fn of ctx.functions) {
    reportParamCount(ctx, fn);
    reportFlagArgs(ctx, fn);
  }
}

function reportParamCount(ctx: CheckCtx, fn: FnCtx): void {
  if (ctx.adapter.isExternSignature?.(fn.raw)) return;
  const count = ctx.adapter.paramsOf(fn.raw);
  if (count <= MANY_PARAMS) return;
  flagFn(ctx, fn, {
    kind: "many_params",
    message: `"${fn.raw.name}" takes ${count} params (max 3) — consider a parameter object`,
    severity: "warning",
  });
}

function reportFlagArgs(ctx: CheckCtx, fn: FnCtx): void {
  for (const param of ctx.adapter.paramInfo(fn.raw)) {
    if (!param.booleanFlag) continue;
    ctx.push({
      kind: "flag_argument",
      node: param.node,
      message: `boolean param "${param.name}" in "${fn.raw.name}" is a flag — the function does two things; split it`,
      severity: "warning",
      functionId: fn.id,
    });
  }
}

/** All comment nodes, whatever the grammar calls them. */
function commentNodes(adapter: LangAdapter, root: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  walkTree(root, (node) => {
    const type = node.type as string;
    if (type === adapter.commentKind || type.endsWith("comment")) {
      out.push(node);
      return true; // don't descend into comments
    }
    return false;
  });
  return out;
}

function stripMarkers(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("//")) return trimmed.slice(2).trim();
  if (trimmed.startsWith("#")) return trimmed.slice(1).trim();
  if (trimmed.startsWith("/*")) {
    let inner = trimmed.slice(2);
    if (inner.endsWith("*/")) inner = inner.slice(0, -2);
    return inner
      .split("\n")
      .map((line) => line.trim().replace(/^\*/, "").trim())
      .join("\n")
      .trim();
  }
  return trimmed;
}

/** True when a comment's content parses as code in the file's language. */
async function parsesAsCode(
  adapter: LangAdapter,
  stripped: string
): Promise<boolean> {
  const text = stripped.trim();
  if (text.length < 4 || text.length > 2000 || text.startsWith("@")) return false;
  if (/https?:\/\//.test(text) || !CODE_SIG_RE.test(text)) return false;
  let parsed: any;
  try {
    parsed = await parseSource(adapter.id, text);
  } catch {
    return false;
  }
  const clean = !parsed.rootNode.hasError();
  parsed.delete();
  return clean;
}

async function checkCommentedCode(ctx: CheckCtx): Promise<void> {
  for (const comment of commentNodes(ctx.adapter, ctx.tree.rootNode)) {
    if (SATD_RE.test(nodeText(comment))) continue; // already reported as satd
    if (await parsesAsCode(ctx.adapter, stripMarkers(nodeText(comment)))) {
      ctx.push({
        kind: "commented_out_code",
        node: comment,
        message: "commented-out code — delete it, version control remembers",
        severity: "warning",
      });
    }
  }
}

function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0 && !STOPWORDS.has(word));
}

/** The code a comment describes: trailing code on its line, else the next statement. */
function describedCode(comment: SyntaxNode): string | null {
  const parent = comment.parent as SyntaxNode | null;
  if (!parent) return null;
  const sibs = parent.namedChildren as SyntaxNode[];
  const idx = sibs.findIndex((s) => (s as SyntaxNode).id === (comment as SyntaxNode).id);
  if (idx < 0) return null;
  const prev = sibs[idx - 1] as SyntaxNode | undefined;
  if (prev && endLine(prev) === startLine(comment))
    return nodeText(prev).slice(0, 500);
  const next = sibs[idx + 1] as SyntaxNode | undefined;
  if (next) return nodeText(next).slice(0, 500);
  return null;
}

/** True when the comment sits directly above a declaration — it documents it. */
function isDocPosition(comment: SyntaxNode): boolean {
  // C# /// comments are doc comments by definition, wherever they sit.
  if (nodeText(comment).startsWith("///")) return true;
  const parent = comment.parent as SyntaxNode | null;
  if (!parent) return false;
  const sibs = parent.namedChildren as SyntaxNode[];
  const idx = sibs.findIndex((s) => (s as SyntaxNode).id === (comment as SyntaxNode).id);
  const next = sibs[idx + 1] as SyntaxNode | undefined;
  if (!next) return false;
  const type = next.type as string;
  return (
    type === "export_statement" ||
    type === "decorated_definition" ||
    /function|method|class|interface|struct|enum|trait|type_alias|module|property|field|event|delegate/.test(
      type
    )
  );
}

/**
 * Why-language: the check's own advice is "explain why, not what" — a comment
 * already explaining why (purpose, consequence, avoided pitfall) is not
 * redundant even when it shares vocabulary with the code.
 */
const WHY_RE =
  /\b(so that|because|instead of|to avoid|in order to|which means|this ensures|that ensures|otherwise)\b/i;

function checkRedundantComments(ctx: CheckCtx): void {
  for (const comment of commentNodes(ctx.adapter, ctx.tree.rootNode)) {
    reportRedundant(ctx, comment);
  }
}

/** Word overlap between comment and code, or null when too thin to judge. */
function redundancyRatio(text: string, code: string): number | null {
  const commentWords = words(text);
  const codeWords = new Set(words(code));
  if (commentWords.length < 2 || codeWords.size < 1) return null;
  const hit = commentWords.filter((word) => codeWords.has(word)).length;
  return hit / commentWords.length;
}

function shouldSkipRedundant(text: string): boolean {
  if (SATD_RE.test(text) || WHY_RE.test(text)) return true;
  if (text.length < MIN_COMMENT_LEN || text.length > MAX_COMMENT_LEN) return true;
  return text.includes("?") || /^(note|warning|caution|important)\s*:/i.test(text);
}

function reportRedundant(ctx: CheckCtx, comment: SyntaxNode): void {
  if (isDocPosition(comment)) return;
  const text = stripMarkers(nodeText(comment));
  if (shouldSkipRedundant(text)) return;
  const code = describedCode(comment);
  const ratio = code ? redundancyRatio(text, code) : null;
  if (ratio !== null && ratio >= REDUNDANT_OVERLAP) {
    ctx.push({
      kind: "redundant_comment",
      node: comment,
      message: "comment restates the code it describes — explain why, not what",
      severity: "info",
    });
  }
}

/** Single-letter name declared in a loop header or catch binding. */
function isLoopOrCatchVar(node: SyntaxNode): boolean {
  return (
    ancestor(node, (current) => {
      const type = current.type as string;
      return type.includes("for") || /catch|except/.test(type);
    }) !== null
  );
}

function nameIssue(name: string, node: SyntaxNode): string | null {
  if (name.length === 1 && !LOOP_OK.has(name) && !isLoopOrCatchVar(node))
    return `single-letter name "${name}" — say what it holds`;
  if (HUNGARIAN_RE.test(name))
    return `hungarian prefix in "${name}" — the type already says that`;
  if (MEANINGLESS_RE.test(name)) return `meaningless name "${name}" — say what it's for`;
  return null;
}

function checkNames(ctx: CheckCtx): void {
  // poor_name is a questioned check; adapters can opt out (C# does).
  if (ctx.adapter.skipPoorName) return;
  const seen = new Set<string>();
  const check = (name: string, node: SyntaxNode, functionId?: string): void => {
    const key = `${(node as SyntaxNode).id}:${name}`;
    if (seen.has(key) || name === "<anonymous>") return;
    seen.add(key);
    const issue = nameIssue(name, node);
    if (issue)
      ctx.push({ kind: "poor_name", node, message: issue, severity: "info", functionId });
  };
  for (const fn of ctx.functions) {
    check(fn.raw.name, fn.raw.node, fn.id);
    for (const param of ctx.adapter.paramInfo(fn.raw)) check(param.name, param.node, fn.id);
    for (const local of ctx.adapter.localNames(fn.raw)) check(local.name, local.node, fn.id);
  }
}

/** Test functions document themselves by name — no doc comment required. */
function isTestFn(fn: { raw: RawFunction }): boolean {
  return (
    fn.raw.name.startsWith("test") ||
    fn.raw.decorators.some((marker) => marker.toLowerCase().includes("test"))
  );
}

function pushMissingDoc(
  ctx: CheckCtx,
  target: { node: SyntaxNode; subject: string; functionId?: string }
): void {
  ctx.push({
    kind: "missing_doc_comment",
    node: target.node,
    message: `${target.subject} has no doc comment — the public surface must explain itself`,
    severity: "info",
    functionId: target.functionId,
  });
}

function checkMissingFnDocs(ctx: CheckCtx): void {
  for (const fn of ctx.functions) {
    if (fn.raw.kind === "lambda" || fn.raw.kind === "arrow") continue;
    if (!fn.raw.exported || isTestFn(fn) || ctx.adapter.hasDocComment(fn.raw.node)) continue;
    pushMissingDoc(ctx, { node: fn.raw.node, subject: `exported "${fn.raw.name}"`, functionId: fn.id });
  }
}

/**
 * missing_doc_comment: exported/public functions, classes and interfaces
 * without a leading doc comment.
 */
function checkMissingDoc(ctx: CheckCtx): void {
  checkMissingFnDocs(ctx);
  for (const type of ctx.adapter.exportedTypes(ctx.tree)) {
    if (!ctx.adapter.hasDocComment(type.node)) {
      pushMissingDoc(ctx, { node: type.node, subject: `exported ${type.kind} "${type.name}"` });
    }
  }
}

/** True when any comment node exists anywhere under `node`. */
function hasAnyComment(node: SyntaxNode): boolean {
  let found = false;
  walkTree(node, (current) => {
    const type = current.type as string;
    if (type === "comment" || type.endsWith("_comment")) {
      found = true;
      return true;
    }
    return found;
  });
  return found;
}

/**
 * unexplained_complexity: a function at/above the high cognitive threshold
 * with zero comments. Complex code with no explanation of WHY is the
 * maintainability killer — this is the one that matters for agent-written code.
 * A leading why-comment counts: it explains the function even from outside.
 */
function checkUnexplained(ctx: CheckCtx): void {
  for (const fn of ctx.functions) {
    if (fn.cognitive < UNEXPLAINED_COGNITIVE) continue;
    if (hasAnyComment(fn.raw.node)) continue;
    if (ctx.adapter.hasDocComment(fn.raw.node)) continue;
    flagFn(ctx, fn, {
      kind: "unexplained_complexity",
      message: `"${fn.raw.name}" has cognitive complexity ${fn.cognitive} with zero comments — complex code must explain why`,
      severity: "warning",
    });
  }
}
