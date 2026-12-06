import assert from "node:assert/strict";
import * as path from "path";

/** Path to tests/fixtures whether running from src or compiled dist-test. */
export const FIXTURES_DIR = path.join(__dirname, "..", "..", "tests", "fixtures");

/** Locate a file entry in an AnalyzeResult, asserting its presence. */
export function fileResult(result: any, file: string): any {
  const fr = result.files.find((f: any) => f.file === file);
  assert.ok(fr, `file ${file} analyzed`);
  return fr;
}

/** Group all findings for a single analyzed file by finding kind. */
export function kindsMap(fr: any): Map<string, any[]> {
  const m = new Map<string, any[]>();
  for (const f of fr.findings) {
    const arr = m.get(f.kind) ?? [];
    arr.push(f);
    m.set(f.kind, arr);
  }
  return m;
}

/** Index discovered functions for a file by function name. */
export function fnsFor(result: any, file: string): Map<string, any> {
  const fr = fileResult(result, file);
  const map = new Map<string, any>();
  for (const fn of fr.functions) map.set(fn.name, fn);
  return map;
}
