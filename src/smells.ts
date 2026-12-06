// Smell detection: long methods, magic numbers, unreachable code,
// unused module-level functions (evidence tiers + size normalization).
import { Finding } from "./model";
import {
  LangAdapter,
  RawFunction,
  SyntaxNode,
  SyntaxTree,
  makeNodeFinding,
  nodeId,
  nodeText,
} from "./languages/adapter";

/** True when `filePath` looks like a unit or integration test file. */
export function isTestFile(filePath: string): boolean {
  const base = filePath.split("/").pop() ?? "";
  return /(test|spec)/i.test(base);
}

const MAGIC_OK = new Set([-1, 0, 1, 2]);

type SmellFn = {
  raw: RawFunction;
  id: string;
  loc: number;
  cyclomatic: number;
};

type EmitSmell = (
  kind: Finding["kind"],
  node: SyntaxNode,
  opts: {
    message: string;
    severity: Finding["severity"];
    evidence: Finding["evidence"];
    functionId?: string;
  }
) => void;

function checkLongMethods(functions: SmellFn[], emit: EmitSmell): void {
  for (const fn of functions) {
    if (fn.loc <= 50) continue;
    emit("long_method", fn.raw.node, {
      message: `"${fn.raw.name}" is ${fn.loc} lines (CC ${fn.cyclomatic}) — consider splitting`,
      severity: fn.cyclomatic > 10 ? "warning" : "info",
      evidence: "lore",
      functionId: fn.id,
    });
  }
}

function enclosingFnId(
  node: SyntaxNode,
  fnKinds: Set<string>,
  byNodeId: Map<number, string>
): string | null {
  let cur: SyntaxNode | null = node.parent;
  while (cur) {
    if (fnKinds.has(cur.type as string)) return byNodeId.get(nodeId(cur)) ?? null;
    cur = cur.parent;
  }
  return null;
}

interface SmellCtx {
  adapter: LangAdapter;
  root: SyntaxNode;
  functions: SmellFn[];
  emit: EmitSmell;
}

function isMagicCandidate(adapter: LangAdapter, num: SyntaxNode): boolean {
  const v = adapter.numberValue(num);
  if (v === null || MAGIC_OK.has(v) || adapter.isNamedConstant(num)) return false;
  const parentType = ((num.parent as SyntaxNode | null)?.type as string) ?? "";
  return !/subscript|index|array_access/.test(parentType);
}

function checkMagicNumbers(ctx: SmellCtx): void {
  const hotIds = new Set(ctx.functions.filter((f) => f.cyclomatic > 10).map((f) => f.id));
  if (hotIds.size === 0) return;
  const fnKinds = new Set(ctx.adapter.functionKinds);
  const byNodeId = new Map<number, string>(ctx.functions.map((f) => [nodeId(f.raw.node), f.id]));
  for (const num of ctx.root.descendantsOfType(ctx.adapter.numberKinds) as SyntaxNode[]) {
    if (!isMagicCandidate(ctx.adapter, num)) continue;
    const enclosing = enclosingFnId(num, fnKinds, byNodeId);
    if (!enclosing || !hotIds.has(enclosing)) continue;
    ctx.emit("magic_number", num, {
      message: `magic number ${nodeText(num)} in complex function — consider a named constant`,
      severity: "info",
      evidence: "lore",
      functionId: enclosing,
    });
  }
}

function checkBlockUnreachable(adapter: LangAdapter, block: SyntaxNode, emit: EmitSmell): void {
  const stmts = (block.namedChildren as SyntaxNode[]).filter(
    (s) => s.type !== adapter.commentKind && !s.type.endsWith("_comment")
  );
  let dead = false;
  for (const s of stmts) {
    if (dead) {
      emit("unreachable_code", s, {
        message: `unreachable ${s.type} after return/throw/break/continue`,
        severity: "warning",
        evidence: "strong",
      });
      return;
    }
    if (adapter.jumpKinds.includes(s.type)) dead = true;
  }
}

function checkUnreachableCode(adapter: LangAdapter, root: SyntaxNode, emit: EmitSmell): void {
  for (const block of root.descendantsOfType(adapter.blockKinds) as SyntaxNode[]) {
    checkBlockUnreachable(adapter, block, emit);
  }
}

function bumpRef(refs: Map<string, number>, name: string): void {
  refs.set(name, (refs.get(name) ?? 0) + 1);
}

function collectIdentifierRefs(adapter: LangAdapter, root: SyntaxNode): Map<string, number> {
  const refs = new Map<string, number>();
  for (const id of root.descendantsOfType(adapter.identifierKinds) as SyntaxNode[]) {
    bumpRef(refs, nodeText(id));
  }
  if (!adapter.attributeKind) return refs;
  for (const attr of root.descendantsOfType(adapter.attributeKind) as SyntaxNode[]) {
    const prop = attr.childForFieldName("property") ?? attr.childForFieldName("attribute");
    if (prop) bumpRef(refs, nodeText(prop as SyntaxNode));
  }
  return refs;
}

function collectPythonDunderAll(root: SyntaxNode): Set<string> {
  const exported = new Set<string>();
  for (const assign of root.descendantsOfType(["assignment"]) as SyntaxNode[]) {
    const left = assign.childForFieldName("left") as SyntaxNode | null;
    const right = assign.childForFieldName("right") as SyntaxNode | null;
    if (!left || !right || nodeText(left) !== "__all__") continue;
    for (const s of right.descendantsOfType("string") as SyntaxNode[]) {
      const t = nodeText(s).replace(/['"]/g, "");
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) exported.add(t);
    }
  }
  return exported;
}

function isUnusedCandidate(
  fn: SmellFn,
  refs: Map<string, number>,
  dunderAll: Set<string>
): boolean {
  if (fn.raw.kind !== "function" || fn.raw.exported) return false;
  if (fn.raw.name.startsWith("test") || fn.raw.name === "main") return false;
  if (dunderAll.has(fn.raw.name)) return false;
  return (refs.get(fn.raw.name) ?? 0) <= 1;
}

function checkUnusedFunctions(ctx: SmellCtx): void {
  const refs = collectIdentifierRefs(ctx.adapter, ctx.root);
  const dunderAll =
    ctx.adapter.id === "python" ? collectPythonDunderAll(ctx.root) : new Set<string>();
  for (const fn of ctx.functions) {
    if (!isUnusedCandidate(fn, refs, dunderAll)) continue;
    ctx.emit("unused_function", fn.raw.node, {
      message: `function "${fn.raw.name}" is never referenced — dead code?`,
      severity: "info",
      evidence: "moderate",
      functionId: fn.id,
    });
  }
}

/** Inputs for smell analysis on one parsed file. */
export interface SmellsInput {
  adapter: LangAdapter;
  tree: SyntaxTree;
  file: string;
  functions: SmellFn[];
}

/** Detect size-normalized long methods, magic numbers, unreachable code, and unused functions. */
export function analyzeSmells(input: SmellsInput): Finding[] {
  const findings: Finding[] = [];
  const root = input.tree.rootNode as SyntaxNode;
  const emit: EmitSmell = (kind, node, opts) => {
    findings.push(makeNodeFinding({ kind, file: input.file, node, ...opts }));
  };
  checkLongMethods(input.functions, emit);
  checkUnreachableCode(input.adapter, root, emit);
  if (!isTestFile(input.file)) {
    checkMagicNumbers({ adapter: input.adapter, root, functions: input.functions, emit });
    checkUnusedFunctions({ adapter: input.adapter, root, functions: input.functions, emit });
  }
  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  return findings;
}
