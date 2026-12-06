// Security checks: hardcoded secrets, dangerous calls, SQL injection,
// bare excepts (Python and TypeScript/JavaScript). Precision over recall.
import { Finding, FindingKind, LanguageId } from "./model";
import { SyntaxNode, SyntaxTree, makeNodeFinding, nodeText, unquoteLiteral } from "./languages/adapter";
import { isTestFile } from "./smells";

/** Supported security finding kinds emitted by CodeReady's syntactic pass. */
export type SecurityFindingKind =
  | "hardcoded_secret"
  | "dangerous_call"
  | "sql_injection"
  | "bare_except";

type Push = (
  kind: SecurityFindingKind,
  node: SyntaxNode,
  opts: { message: string; severity: Finding["severity"] }
) => void;

const SECRET_NAME_RE =
  /^(.*_)?(api_key|apikey|secret|password|passwd|pwd|token|private_key)(.*)?$/i;
const PLACEHOLDER_RE =
  /^(test|xxx+|changeme|example|dummy|placeholder|\*+)$/i;
const SQL_KEYWORD_RE = /\b(SELECT|INSERT|UPDATE|DELETE)\b/i;

function shannon(s: string): number {
  if (!s.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function isSecretValue(inner: string): boolean {
  if (inner.length < 8 || inner.includes("${") || PLACEHOLDER_RE.test(inner)) return false;
  if (inner.startsWith("/") || inner.includes("://")) return false;
  if (/^[a-z0-9_]+:[a-z0-9_]+$/i.test(inner)) return false;
  const varied = /\d/.test(inner) || /[A-Z]/.test(inner) || /[^A-Za-z0-9]/.test(inner);
  return varied || shannon(inner) >= 3.0;
}

function* walk(node: SyntaxNode): Generator<SyntaxNode> {
  yield node;
  for (const c of (node.namedChildren as SyntaxNode[]) ?? []) yield* walk(c);
}

function hasDescendant(node: SyntaxNode, pred: (n: SyntaxNode) => boolean): boolean {
  for (const n of walk(node)) if (pred(n)) return true;
  return false;
}

function binOpText(n: SyntaxNode): string {
  const op = n.childForFieldName("operator") as SyntaxNode | null;
  return op ? nodeText(op).trim() : "";
}

function pairKeyName(key: SyntaxNode, keyIdentifierKind: string): string | null {
  if (key.type === "string") return unquoteLiteral(nodeText(key));
  return key.type === keyIdentifierKind ? nodeText(key) : null;
}

function checkPairSecrets(root: SyntaxNode, keyIdentifierKind: string, push: Push): void {
  for (const p of root.descendantsOfType(["pair"]) as SyntaxNode[]) {
    const key = p.childForFieldName("key") as SyntaxNode | null;
    const value = p.childForFieldName("value") as SyntaxNode | null;
    if (!key || !value || value.type !== "string") continue;
    const keyName = pairKeyName(key, keyIdentifierKind);
    if (keyName && SECRET_NAME_RE.test(keyName) && isSecretValue(unquoteLiteral(nodeText(value)))) {
      push("hardcoded_secret", value, {
        message: `possible hardcoded secret in key "${keyName}"`,
        severity: "warning",
      });
    }
  }
}

// ---------------------------------------------------------------------------
// python
// ---------------------------------------------------------------------------

function attrChainName(fn: SyntaxNode): string | null {
  const parts: string[] = [];
  let cur: SyntaxNode | null = fn;
  while (cur && cur.type === "attribute") {
    const prop = cur.childForFieldName("attribute") as SyntaxNode | null;
    if (!prop) return null;
    parts.unshift(nodeText(prop));
    const kids: SyntaxNode[] = (cur.namedChildren as SyntaxNode[]) ?? [];
    cur = (cur.childForFieldName("object") as SyntaxNode | null) ?? kids[0] ?? null;
  }
  return cur?.type === "identifier" ? [nodeText(cur), ...parts].join(".") : null;
}

function dottedCallName(call: SyntaxNode): string | null {
  const fn = call.childForFieldName("function") as SyntaxNode | null;
  if (!fn) return null;
  if (fn.type === "identifier") return nodeText(fn);
  return fn.type === "attribute" ? attrChainName(fn) : null;
}

function pyArgumentList(call: SyntaxNode): SyntaxNode | null {
  const kids = ((call.namedChildren as SyntaxNode[]) ?? []).find((c) => c.type === "argument_list");
  return (call.childForFieldName("arguments") as SyntaxNode | null) ?? kids ?? null;
}

function pyKwarg(call: SyntaxNode, name: string): SyntaxNode | null {
  const args = pyArgumentList(call);
  if (!args) return null;
  for (const c of (args.namedChildren as SyntaxNode[]) ?? []) {
    if (c.type !== "keyword_argument") continue;
    const n = c.childForFieldName("name") as SyntaxNode | null;
    if (n && nodeText(n) === name) return c.childForFieldName("value") as SyntaxNode | null;
  }
  return null;
}

const PY_SHELL_FUNCS = new Set(["subprocess.call", "subprocess.run", "subprocess.Popen"]);
const PY_SQL_CALLS = new Set(["execute", "executemany", "query", "raw", "executescript"]);

function pyHasSqlString(arg: SyntaxNode): boolean {
  return hasDescendant(arg, (n) => n.type === "string" && SQL_KEYWORD_RE.test(nodeText(n)));
}

function pyIsDynamic(arg: SyntaxNode): boolean {
  return hasDescendant(
    arg,
    (n) => n.type === "interpolation" || (n.type === "binary_operator" && binOpText(n) === "+")
  );
}

function pyLeftName(left: SyntaxNode): string | null {
  if (left.type === "identifier") return nodeText(left);
  const prop = left.type === "attribute" ? (left.childForFieldName("attribute") as SyntaxNode | null) : null;
  return prop ? nodeText(prop) : null;
}

function checkPySecrets(root: SyntaxNode, push: Push): void {
  for (const a of root.descendantsOfType(["assignment", "annotated_assignment"]) as SyntaxNode[]) {
    const left = a.childForFieldName("left") as SyntaxNode | null;
    const right = a.childForFieldName("right") as SyntaxNode | null;
    if (!left || !right || right.type !== "string") continue;
    const name = pyLeftName(left);
    if (name && SECRET_NAME_RE.test(name) && isSecretValue(unquoteLiteral(nodeText(right)))) {
      push("hardcoded_secret", right, {
        message: `possible hardcoded secret assigned to "${name}"`,
        severity: "warning",
      });
    }
  }
  checkPairSecrets(root, "identifier", push);
}

const PY_SIMPLE_DANGEROUS: Record<string, { message: string; severity: Finding["severity"] }> = {
  eval: { message: "use of eval() allows arbitrary code execution", severity: "fail" },
  exec: { message: "use of exec() allows arbitrary code execution", severity: "fail" },
  "os.system": { message: "os.system() spawns a shell — prefer subprocess with shell=False", severity: "warning" },
  "pickle.loads": { message: "pickle.loads() on untrusted data allows arbitrary code execution", severity: "warning" },
  "marshal.loads": { message: "marshal.loads() on untrusted data allows arbitrary code execution", severity: "warning" },
};

function checkPyShellOrYaml(call: SyntaxNode, name: string, push: Push): boolean {
  if (PY_SHELL_FUNCS.has(name)) {
    const shell = pyKwarg(call, "shell");
    if (shell && (shell.type === "true" || nodeText(shell) === "True")) {
      push("dangerous_call", call, { message: `${name}() with shell=True spawns a shell`, severity: "warning" });
    }
    return true;
  }
  if (name === "yaml.load") {
    if (!pyKwarg(call, "Loader")) {
      push("dangerous_call", call, {
        message: "yaml.load() without Loader allows arbitrary code execution — use yaml.safe_load()",
        severity: "warning",
      });
    }
    return true;
  }
  return false;
}

function checkPyCall(call: SyntaxNode, name: string, push: Push): boolean {
  const simple = PY_SIMPLE_DANGEROUS[name];
  if (!simple) return checkPyShellOrYaml(call, name, push);
  push("dangerous_call", call, simple);
  return true;
}

function checkPySqlArgs(call: SyntaxNode, last: string, push: Push): void {
  const args = pyArgumentList(call);
  if (!args) return;
  for (const arg of (args.namedChildren as SyntaxNode[]) ?? []) {
    if (pyHasSqlString(arg) && pyIsDynamic(arg)) {
      push("sql_injection", arg, {
        message: `possible SQL injection: dynamically built query passed to ${last}()`,
        severity: "warning",
      });
      break;
    }
  }
}

function checkPyCallsAndSql(root: SyntaxNode, push: Push): void {
  for (const call of root.descendantsOfType(["call"]) as SyntaxNode[]) {
    const name = dottedCallName(call);
    if (!name || checkPyCall(call, name, push)) continue;
    const last = name.split(".").pop()!;
    if (PY_SQL_CALLS.has(last)) checkPySqlArgs(call, last, push);
  }
}

function checkPyExceptClause(ec: SyntaxNode, push: Push): void {
  const typeExpr = ((ec.namedChildren as SyntaxNode[]) ?? []).find((c) => c.type !== "block");
  if (!typeExpr) {
    push("bare_except", ec, {
      message: "bare except: catches everything including KeyboardInterrupt/SystemExit",
      severity: "warning",
    });
    return;
  }
  const target = typeExpr.type === "as_pattern" ? ((typeExpr.namedChildren as SyntaxNode[]) ?? [])[0] : typeExpr;
  if (target?.type === "identifier" && nodeText(target) === "Exception") {
    push("bare_except", ec, {
      message: "except Exception: catches everything — catch narrower types",
      severity: "warning",
    });
  }
}

function analyzePython(root: SyntaxNode, push: Push): void {
  checkPySecrets(root, push);
  checkPyCallsAndSql(root, push);
  for (const ec of root.descendantsOfType(["except_clause"]) as SyntaxNode[]) {
    checkPyExceptClause(ec, push);
  }
}

// ---------------------------------------------------------------------------
// typescript / javascript
// ---------------------------------------------------------------------------

function tsImportIncludes(s: SyntaxNode, pkg: string): boolean {
  const src = s.childForFieldName("source") as SyntaxNode | null;
  return !!src && unquoteLiteral(nodeText(src)).includes(pkg);
}

function tsRequireIncludes(c: SyntaxNode, pkg: string): boolean {
  const fn = c.childForFieldName("function") as SyntaxNode | null;
  if (!fn || fn.type !== "identifier" || nodeText(fn) !== "require") return false;
  const args = c.childForFieldName("arguments") as SyntaxNode | null;
  const first = args ? ((args.namedChildren as SyntaxNode[]) ?? [])[0] : null;
  return !!first && first.type === "string" && unquoteLiteral(nodeText(first)).includes(pkg);
}

function tsHasChildProcessImport(root: SyntaxNode): boolean {
  const imps = root.descendantsOfType(["import_statement"]) as SyntaxNode[];
  if (imps.some((s) => tsImportIncludes(s, "child_process"))) return true;
  const calls = root.descendantsOfType(["call_expression"]) as SyntaxNode[];
  return calls.some((c) => tsRequireIncludes(c, "child_process"));
}

function tsPairHasShellTrue(n: SyntaxNode): boolean {
  if (n.type !== "pair") return false;
  const key = n.childForFieldName("key") as SyntaxNode | null;
  const value = n.childForFieldName("value") as SyntaxNode | null;
  if (!key || !value || value.type !== "true") return false;
  const kt = key.type === "string" ? unquoteLiteral(nodeText(key)) : nodeText(key);
  return kt === "shell";
}

function tsHasShellTrue(call: SyntaxNode): boolean {
  const args = call.childForFieldName("arguments") as SyntaxNode | null;
  return !!args && hasDescendant(args, tsPairHasShellTrue);
}

const TS_SQL_CALLS = new Set(["execute", "query", "raw", "executescript"]);
const TS_SPAWN_CALLS = new Set(["spawn", "spawnSync", "execFile", "execFileSync"]);

function tsHasSqlString(arg: SyntaxNode): boolean {
  return hasDescendant(
    arg,
    (n) => (n.type === "string" || n.type === "template_string") && SQL_KEYWORD_RE.test(nodeText(n))
  );
}

function tsIsDynamic(arg: SyntaxNode): boolean {
  return hasDescendant(
    arg,
    (n) => n.type === "template_substitution" || (n.type === "binary_expression" && binOpText(n) === "+")
  );
}

function checkTsDeclaratorSecret(d: SyntaxNode, push: Push): void {
  const nameNode =
    (d.childForFieldName("name") as SyntaxNode | null) ??
    (d.childForFieldName("left") as SyntaxNode | null);
  const valueNode =
    (d.childForFieldName("value") as SyntaxNode | null) ??
    (d.childForFieldName("right") as SyntaxNode | null);
  if (!nameNode || !valueNode || nameNode.type !== "identifier" || valueNode.type !== "string") return;
  const name = nodeText(nameNode);
  if (SECRET_NAME_RE.test(name) && isSecretValue(unquoteLiteral(nodeText(valueNode)))) {
    push("hardcoded_secret", valueNode, {
      message: `possible hardcoded secret assigned to "${name}"`,
      severity: "warning",
    });
  }
}

function checkTsSecrets(root: SyntaxNode, push: Push): void {
  for (const d of root.descendantsOfType(["variable_declarator", "assignment_expression"]) as SyntaxNode[]) {
    checkTsDeclaratorSecret(d, push);
  }
  checkPairSecrets(root, "property_identifier", push);
}

function checkTsMemberCall(c: SyntaxNode, fn: SyntaxNode, push: Push): void {
  const obj = fn.childForFieldName("object") as SyntaxNode | null;
  const prop = fn.childForFieldName("property") as SyntaxNode | null;
  if (!obj || !prop) return;
  const objText = nodeText(obj);
  const propText = nodeText(prop);
  if ((propText === "exec" || propText === "execSync") && objText === "child_process") {
    push("dangerous_call", c, { message: `child_process.${propText}() spawns a shell`, severity: "warning" });
  } else if (TS_SPAWN_CALLS.has(propText) && tsHasShellTrue(c)) {
    push("dangerous_call", c, {
      message: `${objText}.${propText}() with shell:true spawns a shell`,
      severity: "warning",
    });
  }
}

function checkTsEvalCalls(root: SyntaxNode, push: Push): void {
  for (const c of root.descendantsOfType(["call_expression"]) as SyntaxNode[]) {
    const fn = c.childForFieldName("function") as SyntaxNode | null;
    if (fn?.type === "identifier" && nodeText(fn) === "eval") {
      push("dangerous_call", c, { message: "use of eval() allows arbitrary code execution", severity: "fail" });
    }
  }
}

function checkTsSingleCall(ctx: {
  call: SyntaxNode;
  allowCpIdents: boolean;
  push: Push;
}): void {
  const fn = ctx.call.childForFieldName("function") as SyntaxNode | null;
  if (!fn) return;
  if (fn.type === "member_expression") {
    checkTsMemberCall(ctx.call, fn, ctx.push);
  } else if (ctx.allowCpIdents && fn.type === "identifier") {
    const name = nodeText(fn);
    if (name === "exec" || name === "execSync") {
      ctx.push("dangerous_call", ctx.call, {
        message: `${name}() from child_process spawns a shell`,
        severity: "warning",
      });
    }
  }
}

function checkTsDangerousCalls(root: SyntaxNode, push: Push): void {
  checkTsEvalCalls(root, push);
  const allowCpIdents = tsHasChildProcessImport(root);
  for (const call of root.descendantsOfType(["call_expression"]) as SyntaxNode[]) {
    checkTsSingleCall({ call, allowCpIdents, push });
  }
  for (const n of root.descendantsOfType(["new_expression"]) as SyntaxNode[]) {
    const ctor = n.childForFieldName("constructor") as SyntaxNode | null;
    if (ctor?.type === "identifier" && nodeText(ctor) === "Function") {
      push("dangerous_call", n, { message: "new Function() allows arbitrary code execution", severity: "fail" });
    }
  }
}

function tsSqlCallee(fn: SyntaxNode): string | null {
  if (fn.type === "identifier") return nodeText(fn);
  const prop = fn.type === "member_expression" ? (fn.childForFieldName("property") as SyntaxNode | null) : null;
  return prop ? nodeText(prop) : null;
}

function checkTsSqlArgs(c: SyntaxNode, last: string, push: Push): void {
  const args = c.childForFieldName("arguments") as SyntaxNode | null;
  if (!args) return;
  for (const arg of (args.namedChildren as SyntaxNode[]) ?? []) {
    if (tsHasSqlString(arg) && tsIsDynamic(arg)) {
      push("sql_injection", arg, {
        message: `possible SQL injection: dynamically built query passed to ${last}()`,
        severity: "warning",
      });
      break;
    }
  }
}

function checkTsSql(root: SyntaxNode, push: Push): void {
  for (const c of root.descendantsOfType(["call_expression"]) as SyntaxNode[]) {
    const fn = c.childForFieldName("function") as SyntaxNode | null;
    const last = fn ? tsSqlCallee(fn) : null;
    if (last && TS_SQL_CALLS.has(last)) checkTsSqlArgs(c, last, push);
  }
}

function analyzeTypeScript(root: SyntaxNode, push: Push): void {
  checkTsSecrets(root, push);
  checkTsDangerousCalls(root, push);
  checkTsSql(root, push);
}

/** Inputs for syntactic security analysis of one parsed file. */
export interface SecurityInput {
  language: LanguageId;
  tree: SyntaxTree;
  rel: string;
}

const SEC_LANGS = new Set<LanguageId>(["python", "typescript", "javascript"]);

/** Run syntactic security checks on Python, TypeScript, and JavaScript files. */
export function analyzeSecurity(input: SecurityInput): Finding[] {
  if (isTestFile(input.rel) || !SEC_LANGS.has(input.language)) return [];
  const findings: Finding[] = [];
  const push: Push = (kind, node, opts) => {
    findings.push(
      makeNodeFinding({ kind: kind as FindingKind, file: input.rel, node, evidence: "moderate", ...opts })
    );
  };
  const root = input.tree.rootNode as SyntaxNode;
  if (input.language === "python") analyzePython(root, push);
  else analyzeTypeScript(root, push);
  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  return findings;
}
