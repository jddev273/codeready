// Module coupling: import graph between analyzed local files.
import { LanguageId } from "./model";
import { SyntaxNode, SyntaxTree, nodeText, unquoteLiteral } from "./languages/adapter";

/** File entry supplied to coupling analysis. */
export interface CouplingInput {
  rel: string;
  language: LanguageId;
  source: string;
  tree: SyntaxTree;
}

/** Module-level afferent/efferent coupling counts and sorted local edges. */
export interface CouplingResult {
  fanIn: Map<string, number>;
  fanOut: Map<string, number>;
  edges: [string, string][];
}

function dirname(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

function normalize(p: string): string {
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

function pyImportChildName(c: SyntaxNode): string | null {
  if (c.type === "dotted_name" || c.type === "identifier") return nodeText(c);
  if (c.type === "aliased_import") {
    const n = c.childForFieldName("name") as SyntaxNode | null;
    return n ? nodeText(n) : null;
  }
  return null;
}

function pyFromSubmodules(s: SyntaxNode, dots: number): string[] {
  const prefix = ".".repeat(dots);
  const out: string[] = [];
  for (const c of (s.namedChildren as SyntaxNode[]) ?? []) {
    const name = pyImportChildName(c);
    if (name) out.push(prefix + name);
  }
  return out;
}

function pyFromEntry(s: SyntaxNode): string[] {
  const mod = s.childForFieldName("module_name") as SyntaxNode | null;
  if (!mod) return [];
  const t = nodeText(mod);
  if (!t.startsWith(".")) return [t];
  const dots = t.match(/^\.+/)![0].length;
  return t.slice(dots) ? [t] : pyFromSubmodules(s, dots);
}

function pythonModules(root: SyntaxNode): string[] {
  const out: string[] = [];
  for (const s of root.descendantsOfType(["import_statement"]) as SyntaxNode[]) {
    for (const c of (s.namedChildren as SyntaxNode[]) ?? []) {
      const name = pyImportChildName(c);
      if (name) out.push(name);
    }
  }
  for (const s of root.descendantsOfType(["import_from_statement"]) as SyntaxNode[]) {
    out.push(...pyFromEntry(s));
  }
  return out;
}

function tsCallModule(c: SyntaxNode): string | null {
  const fn = c.childForFieldName("function") as SyntaxNode | null;
  if (!fn || fn.type !== "identifier") return null;
  const name = nodeText(fn);
  if (name !== "import" && name !== "require") return null;
  const args = c.childForFieldName("arguments") as SyntaxNode | null;
  const first = args ? ((args.namedChildren as SyntaxNode[]) ?? [])[0] : undefined;
  return first && first.type === "string" ? unquoteLiteral(nodeText(first)) : null;
}

function tsModules(root: SyntaxNode): string[] {
  const out: string[] = [];
  for (const s of root.descendantsOfType(["import_statement"]) as SyntaxNode[]) {
    const src = s.childForFieldName("source") as SyntaxNode | null;
    if (src) out.push(unquoteLiteral(nodeText(src)));
  }
  for (const c of root.descendantsOfType(["call_expression"]) as SyntaxNode[]) {
    const mod = tsCallModule(c);
    if (mod) out.push(mod);
  }
  return out;
}

function goModules(root: SyntaxNode): string[] {
  const out: string[] = [];
  for (const s of root.descendantsOfType(["import_spec"]) as SyntaxNode[]) {
    const lit = ((s.namedChildren as SyntaxNode[]) ?? []).find(
      (c) => c.type === "interpreted_string_literal"
    );
    if (lit) out.push(unquoteLiteral(nodeText(lit)));
  }
  return out;
}

function rustModules(root: SyntaxNode): string[] {
  const out: string[] = [];
  for (const u of root.descendantsOfType(["use_declaration"]) as SyntaxNode[]) {
    const kids = (u.namedChildren as SyntaxNode[]) ?? [];
    if (kids[0]) out.push(nodeText(kids[0]));
  }
  return out;
}

function javaModules(root: SyntaxNode): string[] {
  const out: string[] = [];
  for (const d of root.descendantsOfType(["import_declaration"]) as SyntaxNode[]) {
    const kids = (d.namedChildren as SyntaxNode[]) ?? [];
    if (kids[0]) out.push(nodeText(kids[0]));
  }
  return out;
}

function phpModules(root: SyntaxNode): string[] {
  const out: string[] = [];
  for (const d of root.descendantsOfType(["namespace_use_declaration"]) as SyntaxNode[]) {
    if (/^use\s+(function|const)\b/.test(nodeText(d))) continue;
    const clause = ((d.namedChildren as SyntaxNode[]) ?? []).find(
      (c) => c.type === "namespace_use_clause"
    );
    if (clause) out.push(nodeText(clause).replace(/\\/g, "."));
  }
  return out;
}

function csModules(root: SyntaxNode): string[] {
  const out: string[] = [];
  for (const d of root.descendantsOfType(["using_directive"]) as SyntaxNode[]) {
    const t = nodeText(d);
    if (/^using\s+static\b/.test(t) || /=/.test(t)) continue;
    const name = t.replace(/^using\s+/, "").replace(/;\s*$/, "").trim();
    if (name) out.push(name);
  }
  return out;
}

function firstInSet(cands: string[], relSet: Set<string>): string | null {
  return cands.find((c) => relSet.has(c)) ?? null;
}

function resolvePython(mod: string, fromRel: string, relSet: Set<string>): string | null {
  let parts: string[];
  if (mod.startsWith(".")) {
    const dots = mod.match(/^\.+/)![0].length;
    const rest = mod.slice(dots).split(".").filter(Boolean);
    const dirParts = dirname(fromRel).split("/").filter(Boolean);
    parts = [...dirParts.slice(0, Math.max(0, dirParts.length - (dots - 1))), ...rest];
  } else {
    parts = mod.split(".").filter(Boolean);
  }
  if (!parts.length) return null;
  return firstInSet([parts.join("/") + ".py", [...parts, "__init__.py"].join("/")], relSet);
}

const TS_EXT_SUFFIXES = [".ts", ".tsx", ".mts", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js"];

function resolveTS(mod: string, fromRel: string, relSet: Set<string>): string | null {
  if (!mod.startsWith(".")) return null;
  const dir = dirname(fromRel);
  const norm = normalize((dir ? dir + "/" : "") + mod);
  const cands = TS_EXT_SUFFIXES.map((ext) => norm + ext);
  if (/\.(ts|tsx|js|jsx|mts|cts)$/.test(norm)) cands.unshift(norm);
  return firstInSet(cands, relSet);
}

function resolveBasename(mod: string, byBase: Map<string, string[]>): string | null {
  const last = mod.split(/[.:/]/).filter(Boolean).pop();
  const cands = last ? byBase.get(last) : undefined;
  return cands && cands.length === 1 ? cands[0] : null;
}

function extractModules(lang: LanguageId, root: SyntaxNode): string[] {
  switch (lang) {
    case "python": return pythonModules(root);
    case "typescript":
    case "javascript": return tsModules(root);
    case "go": return goModules(root);
    case "rust": return rustModules(root);
    case "java": return javaModules(root);
    case "php": return phpModules(root);
    case "csharp": return csModules(root);
  }
}

function resolveImportTarget(ctx: {
  lang: LanguageId;
  mod: string;
  fromRel: string;
  relSet: Set<string>;
  byBase: Map<string, string[]>;
}): string | null {
  if (ctx.lang === "python") return resolvePython(ctx.mod, ctx.fromRel, ctx.relSet);
  if (ctx.lang === "typescript" || ctx.lang === "javascript") {
    return resolveTS(ctx.mod, ctx.fromRel, ctx.relSet);
  }
  return resolveBasename(ctx.mod, ctx.byBase);
}

function buildBasenameMap(inputs: CouplingInput[]): Map<string, string[]> {
  const byBase = new Map<string, string[]>();
  for (const i of inputs) {
    const base = (i.rel.split("/").pop() ?? "").replace(/\.[^.]+$/, "");
    const arr = byBase.get(base) ?? [];
    arr.push(i.rel);
    byBase.set(base, arr);
  }
  return byBase;
}

function collectEdges(
  inputs: CouplingInput[],
  relSet: Set<string>,
  byBase: Map<string, string[]>
): [string, string][] {
  const edgeSet = new Set<string>();
  for (const input of inputs) {
    const root = (input.tree as { rootNode: SyntaxNode }).rootNode;
    for (const mod of extractModules(input.language, root)) {
      const target = resolveImportTarget({ lang: input.language, mod, fromRel: input.rel, relSet, byBase });
      if (target && target !== input.rel) edgeSet.add(input.rel + "\0" + target);
    }
  }
  const edges = [...edgeSet].map((e) => e.split("\0") as [string, string]);
  edges.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return edges;
}

/** Build the local module import graph and compute fan-in/fan-out counts. */
export function analyzeCoupling(inputs: CouplingInput[]): CouplingResult {
  const relSet = new Set(inputs.map((i) => i.rel));
  const edges = collectEdges(inputs, relSet, buildBasenameMap(inputs));
  const fanIn = new Map<string, number>();
  const fanOut = new Map<string, number>();
  for (const i of inputs) {
    fanIn.set(i.rel, 0);
    fanOut.set(i.rel, 0);
  }
  for (const [from, to] of edges) {
    fanOut.set(from, (fanOut.get(from) ?? 0) + 1);
    fanIn.set(to, (fanIn.get(to) ?? 0) + 1);
  }
  return { fanIn, fanOut, edges };
}
