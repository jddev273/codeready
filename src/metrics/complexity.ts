// Complexity metrics: McCabe cyclomatic, Campbell/SonarSource cognitive,
// and max nesting depth. One generic walker driven by the language adapter.
import {
  LangAdapter,
  RawFunction,
  SyntaxNode,
  insideNestedFunction,
  nodeId,
  startLine,
  endLine,
} from "../languages/adapter";

/** Complexity and size metrics computed for a single function AST node. */
export interface FunctionComplexity {
  cyclomatic: number;
  cognitive: number;
  nestingDepth: number;
  returns: number;
  loc: number;
  params: number;
}

function countAlternations(ops: string[]): number {
  let alt = 0;
  for (let i = 1; i < ops.length; i++) if (ops[i] !== ops[i - 1]) alt++;
  return alt;
}

function boolSpine(adapter: LangAdapter, root: SyntaxNode): Set<number> {
  const spine = new Set<number>();
  let cur: SyntaxNode | null = root;
  while (cur && adapter.isBoolChain(cur)) {
    spine.add(nodeId(cur));
    const named = cur.namedChildren as SyntaxNode[];
    cur = named[0] && adapter.isBoolChain(named[0]) ? (named[0] as SyntaxNode) : null;
  }
  return spine;
}

interface WalkState {
  cyclomatic: number;
  cognitive: number;
  maxNesting: number;
  returns: number;
}

type WalkFn = (node: SyntaxNode, nesting: number) => void;

interface ScoreCtx {
  adapter: LangAdapter;
  node: SyntaxNode;
  nesting: number;
  state: WalkState;
  visit: WalkFn;
}

function visitChildren(node: SyntaxNode, nesting: number, visit: WalkFn): void {
  for (const c of node.namedChildren as SyntaxNode[]) visit(c, nesting);
}

function scoreBoolChain(ctx: ScoreCtx): boolean {
  if (!ctx.adapter.isBoolChain(ctx.node)) return false;
  const ops = ctx.adapter.boolOps(ctx.node);
  if (ops.length === 0) return false;
  ctx.state.cognitive += 1 + ctx.nesting + countAlternations(ops);
  ctx.state.cyclomatic += ops.length;
  const spine = boolSpine(ctx.adapter, ctx.node);
  for (const c of ctx.node.namedChildren as SyntaxNode[]) {
    if (!spine.has(nodeId(c))) ctx.visit(c, ctx.nesting);
  }
  return true;
}

function scoreElseIf(ctx: ScoreCtx): boolean {
  if (ctx.adapter.id === "python") return false;
  const kids = ctx.node.namedChildren as SyntaxNode[];
  if (ctx.node.type === "else_clause") {
    if (!(kids.length === 1 && kids[0].type === "if_statement")) ctx.state.cognitive += 1;
    visitChildren(ctx.node, ctx.nesting, ctx.visit);
    return true;
  }
  if (ctx.node.type === "if_statement" && ctx.node.parent?.type === "else_clause") {
    ctx.state.cognitive += 1;
    ctx.state.cyclomatic += 1;
    visitChildren(ctx.node, ctx.nesting, ctx.visit);
    return true;
  }
  return false;
}

function scoreSwitch(ctx: ScoreCtx): boolean {
  const t = ctx.node.type;
  if (t !== "switch_case" && t !== "switch_default") return false;
  if (t === "switch_case") {
    ctx.state.cognitive += 1 + Math.max(0, ctx.nesting - 1);
    ctx.state.cyclomatic += 1;
  }
  visitChildren(ctx.node, ctx.nesting, ctx.visit);
  return true;
}

function scoreFlowBreak(ctx: ScoreCtx): void {
  ctx.state.cognitive += 1 + ctx.nesting;
  ctx.state.cyclomatic += 1;
  ctx.state.maxNesting = Math.max(ctx.state.maxNesting, ctx.nesting + 1);
  const cond = ctx.node.childForFieldName("condition") as SyntaxNode | null;
  const condId = cond ? nodeId(cond) : -1;
  for (const c of ctx.node.namedChildren as SyntaxNode[]) {
    ctx.visit(c, nodeId(c) === condId ? ctx.nesting : ctx.nesting + 1);
  }
}

function scoreFlowOrFlat(ctx: ScoreCtx): boolean {
  if (ctx.adapter.isFlowBreak(ctx.node)) {
    scoreFlowBreak(ctx);
    return true;
  }
  if (!ctx.adapter.isFlatBreak(ctx.node)) return false;
  ctx.state.cognitive += 1;
  if (/elif|else_if/.test(ctx.node.type)) ctx.state.cyclomatic += 1;
  visitChildren(ctx.node, ctx.nesting, ctx.visit);
  return true;
}

function hasSelfRecursion(adapter: LangAdapter, fn: RawFunction): boolean {
  if (!fn.name || fn.name.startsWith("<")) return false;
  for (const call of fn.node.descendantsOfType(adapter.callKinds) as SyntaxNode[]) {
    if (insideNestedFunction(call, fn.node, adapter.functionKinds)) continue;
    if (adapter.callName(call) === fn.name) return true;
  }
  return false;
}

function walkFunctionNode(ctx: ScoreCtx, rootFnNode: SyntaxNode): void {
  if (ctx.adapter.functionKinds.includes(ctx.node.type) && ctx.node !== rootFnNode) return;
  if (scoreBoolChain(ctx) || scoreElseIf(ctx) || scoreSwitch(ctx) || scoreFlowOrFlat(ctx)) return;
  const extra = ctx.adapter.extraCyclomatic(ctx.node);
  if (extra > 0) {
    ctx.state.cognitive += extra * (1 + ctx.nesting);
    ctx.state.cyclomatic += extra;
  }
  if (ctx.adapter.isReturn(ctx.node)) ctx.state.returns += 1;
  visitChildren(ctx.node, ctx.nesting, ctx.visit);
}

/** Compute McCabe cyclomatic, cognitive complexity, nesting depth, returns, LOC, and param count. */
export function computeComplexity(
  adapter: LangAdapter,
  fn: RawFunction
): FunctionComplexity {
  const state: WalkState = { cyclomatic: 1, cognitive: 0, maxNesting: 0, returns: 0 };
  const visit: WalkFn = (node, nesting) =>
    walkFunctionNode({ adapter, node, nesting, state, visit }, fn.node);
  visit(fn.node, 0);
  if (hasSelfRecursion(adapter, fn)) state.cognitive += 1;
  return {
    ...state,
    nestingDepth: state.maxNesting,
    loc: endLine(fn.node) - startLine(fn.node) + 1,
    params: adapter.paramsOf(fn),
  };
}
