// CK class metrics (WMC, DIT, NOC, LCOM Henderson-Sellers).
import { LanguageId, ClassMetrics, FunctionMetrics, Finding } from "../model";

type AnyNode = any;

const sLine = (n: AnyNode): number => (n.startPosition.row as number) + 1;
const eLine = (n: AnyNode): number => (n.endPosition.row as number) + 1;
const sCol = (n: AnyNode): number => n.startPosition.column as number;
const text = (n: AnyNode): string => n.text as string;

interface RawClass {
  name: string;
  kind: ClassMetrics["kind"];
  line: number;
  column: number;
  endLine: number;
  bases: string[];
  node: AnyNode;
}

function simpleName(t: string): string {
  const noGen = t.split("<")[0].trim();
  const parts = noGen.split(".");
  return parts[parts.length - 1].trim();
}

function namedChildren(n: AnyNode): AnyNode[] {
  return (n.namedChildren as AnyNode[]) ?? [];
}

function field(n: AnyNode, name: string): AnyNode | null {
  try {
    return (n.childForFieldName(name) as AnyNode | null) ?? null;
  } catch {
    return null;
  }
}

function nameOf(n: AnyNode | null): string {
  if (!n) return "<anonymous>";
  const t = text(n).trim();
  return t ? t : "<anonymous>";
}

function childOfType(n: AnyNode, t: string): AnyNode | null {
  return namedChildren(n).find((c) => c.type === t) ?? null;
}

function buildRawClass(spec: {
  node: AnyNode;
  nameNode: AnyNode | null;
  kind: ClassMetrics["kind"];
  bases: string[];
}): RawClass {
  return {
    name: nameOf(spec.nameNode),
    kind: spec.kind,
    line: sLine(spec.node),
    column: sCol(spec.node),
    endLine: eLine(spec.node),
    bases: spec.bases,
    node: spec.node,
  };
}

// ---------------------------------------------------------------------------
// class discovery per language
// ---------------------------------------------------------------------------

function pushArgBases(al: AnyNode, bases: string[]): void {
  for (const b of namedChildren(al)) {
    if (b.type === "identifier" || b.type === "attribute") bases.push(simpleName(text(b)));
  }
}

function pythonClassBases(c: AnyNode): string[] {
  const bases: string[] = [];
  const cid = (c as AnyNode).id;
  for (const al of c.descendantsOfType("argument_list") as AnyNode[]) {
    if ((al.parent as AnyNode).id === cid) pushArgBases(al, bases);
  }
  return bases;
}

function discoverPython(root: AnyNode): RawClass[] {
  return (root.descendantsOfType("class_definition") as AnyNode[]).map((c) =>
    buildRawClass({ node: c, nameNode: field(c, "name"), kind: "class", bases: pythonClassBases(c) })
  );
}

function clauseBases(clause: AnyNode): string[] {
  if (clause.type === "extends_clause") {
    const v = namedChildren(clause)[0];
    return v ? [simpleName(text(v))] : [];
  }
  return clause.type === "implements_clause"
    ? namedChildren(clause).map((t) => simpleName(text(t)))
    : [];
}

function tsBases(c: AnyNode): string[] {
  const bases: string[] = [];
  const cid = (c as AnyNode).id;
  for (const h of c.descendantsOfType("class_heritage") as AnyNode[]) {
    if ((h.parent as AnyNode).id !== cid) continue;
    for (const clause of namedChildren(h)) bases.push(...clauseBases(clause));
  }
  return bases;
}

function discoverTypeScript(root: AnyNode): RawClass[] {
  const out: RawClass[] = [];
  for (const t of ["class_declaration", "abstract_class_declaration"]) {
    for (const c of root.descendantsOfType(t) as AnyNode[]) {
      out.push(buildRawClass({ node: c, nameNode: field(c, "name"), kind: "class", bases: tsBases(c) }));
    }
  }
  return out;
}

function javaTypeNames(n: AnyNode | null): string[] {
  if (!n) return [];
  return (n.descendantsOfType("type_identifier") as AnyNode[]).map((t) => simpleName(text(t)));
}

function discoverPairKinds(ctx: {
  root: AnyNode;
  classType: string;
  ifaceType: string;
  nameOfNode: (c: AnyNode) => AnyNode | null;
  basesOfNode: (c: AnyNode, kind: "class" | "interface") => string[];
}): RawClass[] {
  const classes = (ctx.root.descendantsOfType(ctx.classType) as AnyNode[]).map((c) =>
    buildRawClass({ node: c, nameNode: ctx.nameOfNode(c), kind: "class", bases: ctx.basesOfNode(c, "class") })
  );
  const ifaces = (ctx.root.descendantsOfType(ctx.ifaceType) as AnyNode[]).map((c) =>
    buildRawClass({ node: c, nameNode: ctx.nameOfNode(c), kind: "interface", bases: ctx.basesOfNode(c, "interface") })
  );
  return [...classes, ...ifaces];
}

function discoverJava(root: AnyNode): RawClass[] {
  const bases = (c: AnyNode, kind: "class" | "interface") =>
    kind === "class"
      ? [...javaTypeNames(field(c, "superclass")), ...javaTypeNames(childOfType(c, "super_interfaces"))]
      : javaTypeNames(childOfType(c, "extends_interfaces"));
  return discoverPairKinds({
    root, classType: "class_declaration", ifaceType: "interface_declaration",
    nameOfNode: (c) => field(c, "name"), basesOfNode: bases,
  });
}

function discoverGo(root: AnyNode): RawClass[] {
  const out: RawClass[] = [];
  for (const td of root.descendantsOfType("type_declaration") as AnyNode[]) {
    for (const spec of namedChildren(td).filter((c) => c.type === "type_spec")) {
      if (childOfType(spec, "struct_type")) {
        out.push(buildRawClass({ node: td, nameNode: field(spec, "name"), kind: "struct", bases: [] }));
      }
    }
  }
  return out;
}

function discoverRust(root: AnyNode): RawClass[] {
  return (root.descendantsOfType("struct_item") as AnyNode[]).map((s) =>
    buildRawClass({ node: s, nameNode: field(s, "name"), kind: "struct", bases: [] })
  );
}

const CS_CLASS_KINDS: Record<string, ClassMetrics["kind"]> = {
  class_declaration: "class",
  interface_declaration: "interface",
  struct_declaration: "struct",
  record_declaration: "struct",
};

function csharpBases(c: AnyNode): string[] {
  const bl = childOfType(c, "base_list");
  return bl ? namedChildren(bl).map((b) => simpleName(text(b))).filter(Boolean) : [];
}

function discoverCSharp(root: AnyNode): RawClass[] {
  const out: RawClass[] = [];
  const rec = (node: AnyNode): void => {
    for (const c of namedChildren(node)) {
      const kind = CS_CLASS_KINDS[c.type as string];
      if (kind) out.push(buildRawClass({ node: c, nameNode: field(c, "name"), kind, bases: csharpBases(c) }));
      rec(c);
    }
  };
  rec(root);
  return out;
}

function phpTypeName(t: string): string {
  const parts = t.replace(/^\\/, "").split("\\");
  return simpleName(parts[parts.length - 1]);
}

function phpBasesOf(c: AnyNode): string[] {
  const bases: string[] = [];
  for (const clauseType of ["base_clause", "class_interface_clause"]) {
    const clause = childOfType(c, clauseType);
    if (!clause) continue;
    for (const nm of namedChildren(clause).filter((k) => k.type === "name")) {
      const t = text(nm).trim();
      if (t) bases.push(phpTypeName(t));
    }
  }
  return bases;
}

function discoverPhp(root: AnyNode): RawClass[] {
  return discoverPairKinds({
    root, classType: "class_declaration", ifaceType: "interface_declaration",
    nameOfNode: (c) => childOfType(c, "name"), basesOfNode: phpBasesOf,
  });
}

function discoverForLanguage(language: LanguageId, root: AnyNode): RawClass[] {
  if (language === "python") return discoverPython(root);
  if (language === "typescript" || language === "javascript") return discoverTypeScript(root);
  if (language === "java") return discoverJava(root);
  if (language === "go") return discoverGo(root);
  if (language === "rust") return discoverRust(root);
  return language === "php" ? discoverPhp(root) : discoverCSharp(root);
}

// ---------------------------------------------------------------------------
// method -> class mapping
// ---------------------------------------------------------------------------

function goReceiver(m: AnyNode): { typeName: string; varName: string } | null {
  const pls = namedChildren(m).filter((c) => c.type === "parameter_list");
  const decl = pls[0] ? childOfType(pls[0], "parameter_declaration") : null;
  if (!decl) return null;
  const kids = namedChildren(decl);
  const varNode = kids.find((c) => c.type === "identifier");
  const typeNode = kids.find((c) => c.type !== "identifier");
  if (!varNode || !typeNode) return null;
  return { typeName: simpleName(text(typeNode).replace(/^\*/, "")), varName: text(varNode) };
}

function defaultReceiver(language: LanguageId): string {
  return language === "python" || language === "rust" ? "self" : "this";
}

type MethodEntry = { className: string; receiver: string; fn: FunctionMetrics };

function mapMethodsInBlock(ctx: {
  methods: FunctionMetrics[];
  out: Map<string, MethodEntry>;
  node: AnyNode;
  className: string;
  receiver: string;
}): void {
  const start = sLine(ctx.node);
  const end = eLine(ctx.node);
  for (const fn of ctx.methods) {
    if (!ctx.out.has(fn.id) && fn.line >= start && fn.endLine <= end) {
      ctx.out.set(fn.id, { className: ctx.className, receiver: ctx.receiver, fn });
    }
  }
}

function mapExternalMethods(ctx: {
  root: AnyNode;
  byName: Map<string, RawClass>;
  methods: FunctionMetrics[];
  nodeType: string;
  extract: (n: AnyNode) => { className: string; receiver: string } | null;
}): Map<string, MethodEntry> {
  const out = new Map<string, MethodEntry>();
  for (const node of ctx.root.descendantsOfType(ctx.nodeType) as AnyNode[]) {
    const info = ctx.extract(node);
    if (!info || !ctx.byName.has(info.className)) continue;
    mapMethodsInBlock({ methods: ctx.methods, out, node, ...info });
  }
  return out;
}

function mapGoMethods(root: AnyNode, byName: Map<string, RawClass>, methods: FunctionMetrics[]) {
  return mapExternalMethods({
    root, byName, methods, nodeType: "method_declaration",
    extract: (m) => {
      const r = goReceiver(m);
      return r ? { className: r.typeName, receiver: r.varName } : null;
    },
  });
}

function mapRustMethods(root: AnyNode, byName: Map<string, RawClass>, methods: FunctionMetrics[]) {
  return mapExternalMethods({
    root, byName, methods, nodeType: "impl_item",
    extract: (imp) => {
      const tn = field(imp, "type");
      return tn ? { className: simpleName(text(tn)), receiver: "self" } : null;
    },
  });
}

function mapInlineMethods(
  language: LanguageId,
  classes: RawClass[],
  methods: FunctionMetrics[]
): Map<string, MethodEntry> {
  const out = new Map<string, MethodEntry>();
  const sorted = [...classes].sort((a, b) => b.line - a.line || b.endLine - a.endLine);
  for (const fn of methods) {
    const owner = sorted.find((c) => fn.line >= c.line && fn.endLine <= c.endLine);
    if (owner) out.set(fn.id, { className: owner.name, receiver: defaultReceiver(language), fn });
  }
  return out;
}

function mapMethods(ctx: {
  language: LanguageId;
  root: AnyNode;
  classes: RawClass[];
  functions: FunctionMetrics[];
}): Map<string, MethodEntry> {
  const methods = ctx.functions.filter((f) => f.kind === "method");
  if (!methods.length || !ctx.classes.length) return new Map();
  const byName = new Map(ctx.classes.map((c) => [c.name, c]));
  if (ctx.language === "go") return mapGoMethods(ctx.root, byName, methods);
  if (ctx.language === "rust") return mapRustMethods(ctx.root, byName, methods);
  return mapInlineMethods(ctx.language, ctx.classes, methods);
}

// ---------------------------------------------------------------------------
// field access collection (for LCOM)
// ---------------------------------------------------------------------------

function inRange(n: AnyNode, fn: FunctionMetrics): boolean {
  return sLine(n) >= fn.line && eLine(n) <= fn.endLine;
}

const CALL_CALLEE: Record<string, { type: string; field: string }> = {
  python: { type: "call", field: "function" },
  typescript: { type: "call_expression", field: "function" },
  javascript: { type: "call_expression", field: "function" },
  java: { type: "method_invocation", field: "name" },
  go: { type: "call_expression", field: "function" },
  rust: { type: "call_expression", field: "function" },
};

function isCallee(language: LanguageId, n: AnyNode): boolean {
  const spec = CALL_CALLEE[language];
  if (!spec || n.parent?.type !== spec.type) return false;
  const callee = field(n.parent, spec.field);
  return !!callee && callee.id === n.id;
}

interface FieldSpec {
  types: string[];
  objField: string;
  propField: string;
  fixedReceiver?: string;
}

const FIELD_SPECS: Record<LanguageId, FieldSpec> = {
  python: { types: ["attribute"], objField: "object", propField: "attribute" },
  typescript: { types: ["member_expression"], objField: "object", propField: "property" },
  javascript: { types: ["member_expression"], objField: "object", propField: "property" },
  java: { types: ["field_access"], objField: "object", propField: "field" },
  go: { types: ["selector_expression"], objField: "operand", propField: "field" },
  rust: { types: ["field_expression"], objField: "value", propField: "field", fixedReceiver: "self" },
  php: { types: ["member_access_expression"], objField: "object", propField: "name", fixedReceiver: "$this" },
  csharp: { types: ["member_access_expression"], objField: "expression", propField: "name", fixedReceiver: "this" },
};

function receiverSet(language: LanguageId, spec: FieldSpec, receiver: string): Set<string> {
  if (spec.fixedReceiver) return new Set([spec.fixedReceiver]);
  return language === "python" ? new Set([receiver, "cls"]) : new Set([receiver]);
}

function fieldAccessName(
  n: AnyNode,
  spec: FieldSpec,
  receivers: Set<string>
): string | null {
  const obj = field(n, spec.objField);
  if (!obj || !receivers.has(text(obj).trim())) return null;
  const prop = field(n, spec.propField);
  const propName = prop ? text(prop).trim() : "";
  return propName || null;
}

function fieldsInMethod(ctx: {
  language: LanguageId;
  root: AnyNode;
  fn: FunctionMetrics;
  receiver: string;
}): Set<string> {
  const spec = FIELD_SPECS[ctx.language];
  const receivers = receiverSet(ctx.language, spec, ctx.receiver);
  const fields = new Set<string>();
  for (const n of ctx.root.descendantsOfType(spec.types) as AnyNode[]) {
    if (!inRange(n, ctx.fn) || isCallee(ctx.language, n)) continue;
    const name = fieldAccessName(n, spec, receivers);
    if (name) fields.add(name);
  }
  return fields;
}

// ---------------------------------------------------------------------------
// metrics
// ---------------------------------------------------------------------------

interface DitCtx {
  cls: RawClass;
  byName: Map<string, RawClass>;
  memo: Map<string, number>;
  visiting: Set<string>;
}

function bestBaseDit(ctx: DitCtx): number {
  let best = -1;
  for (const b of ctx.cls.bases) {
    const base = ctx.byName.get(b);
    if (base) best = Math.max(best, computeDit({ ...ctx, cls: base }));
  }
  return best;
}

function computeDit(ctx: DitCtx): number {
  const hit = ctx.memo.get(ctx.cls.name);
  if (hit !== undefined) return hit;
  let d = 0;
  if (ctx.cls.bases.length && !ctx.visiting.has(ctx.cls.name)) {
    ctx.visiting.add(ctx.cls.name);
    const best = bestBaseDit(ctx);
    ctx.visiting.delete(ctx.cls.name);
    d = best >= 0 ? 1 + best : 1;
  }
  ctx.memo.set(ctx.cls.name, d);
  return d;
}

function computeLcom(methodFields: Set<string>[]): number {
  const m = methodFields.length;
  if (m < 2) return -1;
  const attrMethods = new Map<string, number>();
  for (const fs of methodFields) {
    for (const f of fs) attrMethods.set(f, (attrMethods.get(f) ?? 0) + 1);
  }
  if (attrMethods.size === 0) return -1;
  let sum = 0;
  for (const n of attrMethods.values()) sum += n;
  const lcom = (m - sum / attrMethods.size) / (m - 1);
  return Math.round(Math.min(1, Math.max(0, lcom)) * 100) / 100;
}

type IndexedClass = RawClass & { id: string };

function indexClasses(raw: RawClass[], rel: string): IndexedClass[] {
  const seen = new Map<string, number>();
  return raw.map((c) => {
    const n = (seen.get(c.name) ?? 0) + 1;
    seen.set(c.name, n);
    return { ...c, id: n === 1 ? `${rel}::${c.name}` : `${rel}::${c.name}#${c.line}` };
  });
}

function groupClassMethods(
  withIds: IndexedClass[],
  byName: Map<string, IndexedClass>,
  methodEntries: Map<string, MethodEntry>
): {
  methodClass: Map<string, string>;
  classMethods: Map<string, { fn: FunctionMetrics; receiver: string }[]>;
} {
  const methodClass = new Map<string, string>();
  const classMethods = new Map<string, { fn: FunctionMetrics; receiver: string }[]>();
  for (const c of withIds) classMethods.set(c.id, []);
  for (const [fnId, e] of methodEntries) {
    const owner = byName.get(e.className);
    if (!owner) continue;
    classMethods.get(owner.id)!.push({ fn: e.fn, receiver: e.receiver });
    methodClass.set(fnId, owner.name);
  }
  return { methodClass, classMethods };
}

function populateNoc(withIds: IndexedClass[], classes: ClassMetrics[]): void {
  const byId = new Map(classes.map((c) => [c.id, c]));
  const idByName = new Map(withIds.map((c) => [c.name, c.id]));
  for (const c of withIds) {
    for (const b of c.bases) {
      const parentId = idByName.get(b);
      if (parentId && parentId !== c.id) byId.get(parentId)!.noc += 1;
    }
  }
}

interface ClassFindCtx {
  c: ClassMetrics;
  col: number;
  rel: string;
  out: Finding[];
}

function pushGodClassFinding(ctx: ClassFindCtx): void {
  const { c, col, rel, out } = ctx;
  if (c.wmc <= 50 && !(c.wmc > 30 && c.lcom > 0.8)) return;
  out.push({
    kind: "god_class", file: rel, line: c.line, column: col, severity: "warning", evidence: "moderate",
    message: `"${c.name}" looks like a god class: WMC=${c.wmc} across ${c.methodCount} methods, LCOM=${c.lcom} — consider splitting responsibilities`,
  });
}

function pushDeepHierarchyFinding(ctx: ClassFindCtx): void {
  const { c, col, rel, out } = ctx;
  if (c.dit < 5) return;
  out.push({
    kind: "deep_hierarchy", file: rel, line: c.line, column: col, severity: "info", evidence: "lore",
    message: `"${c.name}" has inheritance depth ${c.dit} — deep hierarchies are hard to reason about`,
  });
}

function classFindings(classes: ClassMetrics[], withIds: IndexedClass[], rel: string): Finding[] {
  const byId = new Map(withIds.map((w) => [w.id, w]));
  const findings: Finding[] = [];
  for (const c of classes) {
    const col = byId.get(c.id)!.column;
    pushGodClassFinding({ c, col, rel, out: findings });
    pushDeepHierarchyFinding({ c, col, rel, out: findings });
  }
  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  return findings;
}

/** Inputs for CK class-metric analysis on one parsed file. */
export interface AnalyzeClassesInput {
  language: LanguageId;
  tree: AnyNode;
  rel: string;
  functions: FunctionMetrics[];
}

function buildSingleClassMetrics(ctx: {
  c: IndexedClass;
  input: AnalyzeClassesInput;
  root: AnyNode;
  byName: Map<string, IndexedClass>;
  methods: { fn: FunctionMetrics; receiver: string }[];
  memo: Map<string, number>;
}): ClassMetrics {
  const { c, input, root, byName, methods, memo } = ctx;
  const { id, name, kind, line, endLine } = c;
  const methodFields = methods.map((mi) =>
    fieldsInMethod({ language: input.language, root, fn: mi.fn, receiver: mi.receiver })
  );
  const wmc = methods.reduce((s, mi) => s + mi.fn.cyclomatic, 0);
  const dit = computeDit({ cls: c, byName, memo, visiting: new Set() });
  return { id, file: input.rel, name, kind, line, endLine, methodCount: methods.length, wmc, dit, noc: 0, lcom: computeLcom(methodFields) };
}

/** Compute CK metrics (WMC, DIT, NOC, LCOM) and method-to-class mappings for one file. */
export function analyzeClasses(input: AnalyzeClassesInput): {
  classes: ClassMetrics[];
  findings: Finding[];
  methodClass: Map<string, string>;
} {
  const root = input.tree.rootNode as AnyNode;
  const raw = discoverForLanguage(input.language, root).sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
  const withIds = indexClasses(raw, input.rel);
  const byName = new Map<string, IndexedClass>();
  for (const c of withIds) if (!byName.has(c.name)) byName.set(c.name, c);
  const methodEntries = mapMethods({ language: input.language, root, classes: withIds, functions: input.functions });
  const { methodClass, classMethods } = groupClassMethods(withIds, byName, methodEntries);
  const memo = new Map<string, number>();
  const classes = withIds.map((c) =>
    buildSingleClassMetrics({ c, input, root, byName, methods: classMethods.get(c.id) ?? [], memo })
  );
  populateNoc(withIds, classes);
  return { classes, findings: classFindings(classes, withIds, input.rel), methodClass };
}
