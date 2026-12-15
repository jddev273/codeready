// Duplication detection: normalized token-sequence clone detection (Type-1/2).
import { Finding } from "../model";
import { LangAdapter, SyntaxNode, SyntaxTree, nodeText, startLine } from "../languages/adapter";

const WINDOW = 30;
const MIN_LINES = 10;
const MAX_OCCS_PER_HASH = 32;
const MAX_CLASS_OCCS = 50;

/** Normalized token with its 1-based source line. */
export interface Token {
  text: string;
  line: number;
}

/** File and line span of a single clone occurrence. */
export interface CloneLocation {
  file: string;
  line: number;
  endLine: number;
}

/** Group of 2+ matching normalized token blocks. */
export interface CloneClass {
  id: string;
  tokens: number;
  lines: number;
  occurrences: number;
  locations: CloneLocation[];
}

interface Occ {
  file: string;
  fileIdx: number;
  start: number;
}

interface Pair {
  aFile: string;
  aStart: number;
  aEnd: number;
  bFile: string;
  bStart: number;
  bEnd: number;
}

interface RangeRef {
  f: string;
  s: number;
  e: number;
}

function leafToken(adapter: LangAdapter, node: SyntaxNode): string | null {
  const t = node.type as string;
  if (t === adapter.commentKind) return null;
  if (adapter.identifierKinds.includes(t)) return "ID";
  if (adapter.numberKinds.includes(t)) return "NUM";
  if (t.includes("string") && t !== "string") return "STR";
  const text = nodeText(node);
  return text.trim() ? text : null;
}

const SKIP_CLONE_NODE_TYPES = new Set([
  "import_statement",
  "import_from_statement",
  "import_declaration",
  "use_declaration",
  "namespace_use_declaration",
  "using_directive",
  "interface_declaration",
  "type_alias_declaration",
]);

/** Normalized token stream for a whole file, in order (imports/interfaces excluded). */
export function extractTokens(adapter: LangAdapter, tree: SyntaxTree): Token[] {
  const out: Token[] = [];
  const visit = (node: SyntaxNode): void => {
    if (SKIP_CLONE_NODE_TYPES.has(node.type as string)) return;
    if (node.childCount === 0) {
      const tok = leafToken(adapter, node);
      if (tok !== null) out.push({ text: tok, line: startLine(node) });
      return;
    }
    for (const c of node.children as SyntaxNode[]) visit(c);
  };
  visit(tree.rootNode as SyntaxNode);
  return out;
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

class UF {
  parent: number[] = [];
  make(): number {
    const id = this.parent.length;
    this.parent.push(id);
    return id;
  }
  find(x: number): number {
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]];
      x = this.parent[x];
    }
    return x;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[ra] = rb;
  }
}

function hashFileWindows(ctx: {
  file: string;
  tokens: Token[];
  fileIdx: number;
  byHash: Map<number, Occ[]>;
}): void {
  if (ctx.tokens.length < WINDOW) return;
  for (let i = 0; i + WINDOW <= ctx.tokens.length; i++) {
    let key = "";
    for (let j = 0; j < WINDOW; j++) key += ctx.tokens[i + j].text + "\x00";
    const h = fnv1a(key);
    const arr = ctx.byHash.get(h) ?? [];
    if (arr.length < MAX_OCCS_PER_HASH) {
      arr.push({ file: ctx.file, fileIdx: ctx.fileIdx, start: i });
      ctx.byHash.set(h, arr);
    }
  }
}

function hashWindows(streams: { file: string; tokens: Token[] }[]): Map<number, Occ[]> {
  const byHash = new Map<number, Occ[]>();
  streams.forEach((s, fileIdx) =>
    hashFileWindows({ file: s.file, tokens: s.tokens, fileIdx, byHash })
  );
  return byHash;
}

function matchLen(ctx: { a: Token[]; b: Token[]; i: number; j: number }): number {
  let k = 0;
  while (
    ctx.i + k < ctx.a.length &&
    ctx.j + k < ctx.b.length &&
    ctx.a[ctx.i + k].text === ctx.b[ctx.j + k].text
  ) {
    k++;
  }
  return k;
}

function pairFromOccs(a: Occ, b: Occ, toks: Token[][]): Pair | null {
  const [p, q] =
    a.fileIdx > b.fileIdx || (a.fileIdx === b.fileIdx && a.start > b.start) ? [b, a] : [a, b];
  if (p.fileIdx === q.fileIdx && q.start < p.start + WINDOW) return null;
  const len = matchLen({ a: toks[p.fileIdx], b: toks[q.fileIdx], i: p.start, j: q.start });
  if (len < WINDOW) return null;
  return {
    aFile: p.file,
    aStart: p.start,
    aEnd: p.start + len - 1,
    bFile: q.file,
    bStart: q.start,
    bEnd: q.start + len - 1,
  };
}

/** An occurrence pair in canonical order (earlier file, then earlier start). */
interface OccPair {
  p: Occ;
  q: Occ;
}

function normalizeOccPair(a: Occ, b: Occ): OccPair {
  const [p, q] =
    a.fileIdx > b.fileIdx || (a.fileIdx === b.fileIdx && a.start > b.start) ? [b, a] : [a, b];
  return { p, q };
}

function collectOccPairs(byHash: Map<number, Occ[]>): OccPair[] {
  const out: OccPair[] = [];
  for (const occs of byHash.values()) {
    if (occs.length < 2) continue;
    for (let x = 0; x < occs.length; x++) {
      for (let y = x + 1; y < occs.length; y++) out.push(normalizeOccPair(occs[x], occs[y]));
    }
  }
  return out;
}

/**
 * Pairs on one diagonal (same file pair, same start offset) share a single
 * token alignment: a match extended from the earliest uncovered start
 * contains every later match on that diagonal, so each diagonal segment is
 * extended once instead of once per window pair. Pairs skipped here are
 * exactly the ones dropSubsumed would discard as subsumed.
 */
function extendDiagonal(group: OccPair[], toks: Token[][], out: Pair[]): void {
  group.sort((a, b) => a.p.start - b.p.start);
  let coveredEnd = -1;
  for (const { p, q } of group) {
    if (p.start <= coveredEnd) continue;
    const pair = pairFromOccs(p, q, toks);
    if (pair) {
      out.push(pair);
      coveredEnd = pair.aEnd;
    }
  }
}

function collectCandidatePairs(byHash: Map<number, Occ[]>, toks: Token[][]): Pair[] {
  const byDiagonal = new Map<string, OccPair[]>();
  for (const pair of collectOccPairs(byHash)) {
    const key = `${pair.p.fileIdx}:${pair.q.fileIdx}:${pair.q.start - pair.p.start}`;
    const group = byDiagonal.get(key) ?? [];
    group.push(pair);
    byDiagonal.set(key, group);
  }
  const pairs: Pair[] = [];
  for (const group of byDiagonal.values()) extendDiagonal(group, toks, pairs);
  return pairs;
}

function covers(big: RangeRef, small: RangeRef): boolean {
  return big.f === small.f && big.s <= small.s && big.e >= small.e;
}

function isSubsumed(p: Pair, maximal: Pair[]): boolean {
  const pa: RangeRef = { f: p.aFile, s: p.aStart, e: p.aEnd };
  const pb: RangeRef = { f: p.bFile, s: p.bStart, e: p.bEnd };
  return maximal.some((m) => {
    const ma: RangeRef = { f: m.aFile, s: m.aStart, e: m.aEnd };
    const mb: RangeRef = { f: m.bFile, s: m.bStart, e: m.bEnd };
    return (covers(ma, pa) && covers(mb, pb)) || (covers(ma, pb) && covers(mb, pa));
  });
}

function filePairKey(aFile: string, bFile: string): string {
  return aFile < bFile ? `${aFile}\x00${bFile}` : `${bFile}\x00${aFile}`;
}

function dropSubsumed(pairs: Pair[]): Pair[] {
  pairs.sort(
    (p, q) => q.aEnd - q.aStart - (p.aEnd - p.aStart) || p.aFile.localeCompare(q.aFile) || p.aStart - q.aStart
  );
  const maximal: Pair[] = [];
  // A pair can only be subsumed by a maximal pair over the same two files
  // (covers() requires file equality on both sides), so the subsumption
  // scan only ever needs the maximal pairs indexed under that file pair.
  const byFilePair = new Map<string, Pair[]>();
  for (const p of pairs) {
    const key = filePairKey(p.aFile, p.bFile);
    const candidates = byFilePair.get(key) ?? [];
    if (!isSubsumed(p, candidates)) {
      maximal.push(p);
      candidates.push(p);
      byFilePair.set(key, candidates);
    }
  }
  return maximal;
}

// In each file, a run of overlapping intervals is connected. Joining
// each interval to the previous one with the farthest end preserves
// that connectivity without enumerating all overlapping pairs.
function unionOverlappingRanges(uf: UF, locRanges: RangeRef[]): void {
  const ordered = locRanges.map((range, index) => ({ ...range, pair: Math.floor(index / 2) }));
  ordered.sort((a, b) => a.f === b.f ? a.s - b.s : a.f < b.f ? -1 : 1);
  let farthest = ordered[0];
  for (const range of ordered.slice(1)) {
    if (range.f !== farthest.f || range.s > farthest.e) {
      farthest = range;
      continue;
    }
    uf.union(farthest.pair, range.pair);
    if (range.e > farthest.e) farthest = range;
  }
}

function indexByRoot(uf: UF, pairIdx: number[]): Map<number, number[]> {
  const byRoot = new Map<number, number[]>();
  pairIdx.forEach((pi, i) => {
    const r = uf.find(pi);
    const arr = byRoot.get(r) ?? [];
    arr.push(i);
    byRoot.set(r, arr);
  });
  return byRoot;
}

function groupPairs(maximal: Pair[]) {
  const uf = new UF();
  const pairIdx = maximal.map(() => uf.make());
  const locRanges: RangeRef[] = [];
  const pairLocs = maximal.map((p) => [
    locRanges.push({ f: p.aFile, s: p.aStart, e: p.aEnd }) - 1,
    locRanges.push({ f: p.bFile, s: p.bStart, e: p.bEnd }) - 1,
  ]);
  unionOverlappingRanges(uf, locRanges);
  return { byRoot: indexByRoot(uf, pairIdx), pairLocs, locRanges };
}

function shouldMergeRanges(cur: { s: number; e: number }, next: { s: number; e: number }): boolean {
  const overlap = Math.max(0, Math.min(cur.e, next.e) - Math.max(cur.s, next.s) + 1);
  const smaller = Math.min(cur.e - cur.s + 1, next.e - next.s + 1);
  return next.s <= cur.e + 1 && smaller > 0 && overlap / smaller >= 0.5;
}

function mergeFileRanges(rs: { s: number; e: number }[]): { s: number; e: number }[] {
  rs.sort((a, b) => a.s - b.s);
  let cur = rs[0];
  const merged: { s: number; e: number }[] = [];
  for (let k = 1; k < rs.length; k++) {
    if (shouldMergeRanges(cur, rs[k])) cur.e = Math.max(cur.e, rs[k].e);
    else {
      merged.push(cur);
      cur = rs[k];
    }
  }
  merged.push(cur);
  return merged;
}

function collectGroupRanges(
  members: number[],
  pairLocs: number[][],
  locRanges: RangeRef[]
): Map<string, { s: number; e: number }[]> {
  const ranges = new Map<string, { s: number; e: number }[]>();
  for (const mi of members) {
    for (const li of pairLocs[mi]) {
      const lr = locRanges[li];
      const arr = ranges.get(lr.f) ?? [];
      arr.push({ s: lr.s, e: lr.e });
      ranges.set(lr.f, arr);
    }
  }
  return ranges;
}

function buildLocations(ctx: {
  members: number[];
  pairLocs: number[][];
  locRanges: RangeRef[];
  fileIndex: Map<string, number>;
  toks: Token[][];
}): (CloneLocation & { tokens: number })[] {
  const ranges = collectGroupRanges(ctx.members, ctx.pairLocs, ctx.locRanges);
  const locations: (CloneLocation & { tokens: number })[] = [];
  for (const [file, rs] of ranges) {
    const fileIdx = ctx.fileIndex.get(file)!;
    for (const m of mergeFileRanges(rs)) {
      locations.push({
        file, line: ctx.toks[fileIdx][m.s].line, endLine: ctx.toks[fileIdx][m.e].line, tokens: m.e - m.s + 1,
      });
    }
  }
  return locations;
}

function toCloneClass(locations: (CloneLocation & { tokens: number })[], id: string): CloneClass {
  locations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return {
    id,
    tokens: Math.max(...locations.map((l) => l.tokens)),
    lines: Math.max(...locations.map((l) => l.endLine - l.line + 1)),
    occurrences: locations.length,
    locations: locations.map(({ file, line, endLine }) => ({ file, line, endLine })),
  };
}

function buildClasses(maximal: Pair[], files: string[], toks: Token[][]): CloneClass[] {
  const { byRoot, pairLocs, locRanges } = groupPairs(maximal);
  const classes: CloneClass[] = [];
  const fileIndex = new Map(files.map((file, index) => [file, index]));
  for (const members of byRoot.values()) {
    const locations = buildLocations({ members, pairLocs, locRanges, fileIndex, toks });
    if (locations.length < 2 || locations.length > MAX_CLASS_OCCS) continue;
    const lines = Math.max(...locations.map((l) => l.endLine - l.line + 1));
    if (lines < MIN_LINES) continue;
    classes.push(toCloneClass(locations, `clone-${classes.length + 1}`));
  }
  classes.sort((a, b) => b.lines - a.lines || b.occurrences - a.occurrences);
  return classes;
}

function markLocationLines(covered: Map<string, Set<number>>, l: CloneLocation): void {
  const set = covered.get(l.file) ?? new Set<number>();
  for (let ln = l.line; ln <= l.endLine; ln++) set.add(ln);
  covered.set(l.file, set);
}

function computeDupRate(classes: CloneClass[], totalLoc: number): number {
  const covered = new Map<string, Set<number>>();
  for (const c of classes) {
    for (const l of c.locations) markLocationLines(covered, l);
  }
  let dupLines = 0;
  for (const set of covered.values()) dupLines += set.size;
  return totalLoc > 0 ? Math.round((dupLines / totalLoc) * 1000) / 10 : 0;
}

function cloneFindings(classes: CloneClass[]): Finding[] {
  const findings: Finding[] = [];
  for (const c of classes) {
    for (const l of c.locations) {
      findings.push({
        kind: "duplication",
        file: l.file,
        line: l.line,
        column: 0,
        message:
          `duplicated block: ${c.lines} lines × ${c.occurrences} occurrences (${c.id})` +
          (c.occurrences > 2 ? " — extract a shared function" : " — consider extracting"),
        severity: "warning",
        evidence: "strong",
      });
    }
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return findings;
}

/** Find Type-1/2 clone classes across normalized per-file token streams. */
export function findClones(
  streams: { file: string; tokens: Token[] }[],
  totalLoc: number
): { classes: CloneClass[]; duplicationRate: number; findings: Finding[] } {
  const files = streams.map((s) => s.file);
  const toks = streams.map((s) => s.tokens);
  const maximal = dropSubsumed(collectCandidatePairs(hashWindows(streams), toks));
  const classes = buildClasses(maximal, files, toks);
  return { classes, duplicationRate: computeDupRate(classes, totalLoc), findings: cloneFindings(classes) };
}
