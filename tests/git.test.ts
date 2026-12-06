// Unit tests for the git-churn / trend layer. Pure functions only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseNameOnlyLog } from "../src/git/churn";
import { computeRiskHotspots } from "../src/git/risk";
import { describeTrendDelta } from "../src/trend";
import { FileResult, TrendPoint } from "../src/model";

interface FnSpec {
  id: string;
  name: string;
  line: number;
  cognitive: number;
  cyclomatic: number;
  churn?: number;
}

function fileResult(
  file: string,
  churn: number | undefined,
  fns: FnSpec[]
): FileResult {
  return {
    file,
    language: "python",
    loc: 100,
    functions: fns.map((fn) => ({
      id: fn.id,
      file,
      name: fn.name,
      kind: "function" as const,
      line: fn.line,
      endLine: fn.line + 10,
      loc: 10,
      params: 1,
      returns: 1,
      cyclomatic: fn.cyclomatic,
      cognitive: fn.cognitive,
      nestingDepth: 1,
      churn: fn.churn,
    })),
    classes: [],
    findings: [],
    readiness: 100,
    satdCount: 0,
    stubCount: 0,
    churn,
  };
}

function trendPoint(over: Partial<TrendPoint>): TrendPoint {
  return {
    commit: "abc1234def56789012345678901234567890123456",
    date: "2026-10-03T00:00:00Z",
    files: 10,
    readiness: 92,
    avgCognitive: 6.0,
    maxCognitive: 20,
    duplicationRate: 4.1,
    findings: 120,
    externalFindings: 5,
    ...over,
  };
}

describe("parseNameOnlyLog", () => {
  const LOG = [
    "COMMIT:aaa111",
    "",
    "src/a.py",
    "src/b.py",
    "",
    "COMMIT:bbb222",
    "",
    "src/a.py",
    "src/a.py", // listed twice in one commit — counts once
    '"src/wéird.py"',
    "",
  ].join("\n");

  it("counts each path once per commit", () => {
    const m = parseNameOnlyLog(LOG);
    assert.equal(m.get("src/a.py"), 2);
    assert.equal(m.get("src/b.py"), 1);
  });

  it("strips simple surrounding quotes from git-quoted paths", () => {
    const m = parseNameOnlyLog(LOG);
    assert.equal(m.get("src/wéird.py"), 1);
    assert.equal(m.has('"src/wéird.py"'), false);
  });

  it("empty output yields an empty map", () => {
    assert.equal(parseNameOnlyLog("").size, 0);
    assert.equal(parseNameOnlyLog("\n\n").size, 0);
  });
});

describe("computeRiskHotspots", () => {
  it("risk = cognitive * (1 + ln(1 + churn)), 2 decimals", () => {
    const files = [
      fileResult("a.py", undefined, [
        { id: "a.py::f#0", name: "f", line: 1, cognitive: 5, cyclomatic: 4, churn: 3 },
      ]),
    ];
    const [h] = computeRiskHotspots(files);
    // 5 * (1 + ln 4) = 11.93147... -> 11.93
    assert.equal(h.risk, 11.93);
    assert.equal(h.churn, 3);
    assert.equal(h.functionId, "a.py::f#0");
  });

  it("zero churn reduces to raw cognitive", () => {
    const files = [
      fileResult("a.py", 0, [
        { id: "a.py::f#0", name: "f", line: 1, cognitive: 20, cyclomatic: 12 },
      ]),
    ];
    const [h] = computeRiskHotspots(files);
    assert.equal(h.risk, 20);
  });

  it("excludes low-cognitive, zero-churn functions", () => {
    const files = [
      fileResult("a.py", 0, [
        { id: "a.py::quiet#0", name: "quiet", line: 1, cognitive: 5, cyclomatic: 3 },
        { id: "a.py::loud#1", name: "loud", line: 20, cognitive: 11, cyclomatic: 8 },
      ]),
    ];
    const hs = computeRiskHotspots(files);
    assert.equal(hs.length, 1);
    assert.equal(hs[0].name, "loud");
  });

  it("churned-but-simple functions are included", () => {
    const files = [
      fileResult("a.py", 7, [
        { id: "a.py::simple#0", name: "simple", line: 1, cognitive: 2, cyclomatic: 2 },
      ]),
    ];
    const [h] = computeRiskHotspots(files);
    assert.equal(h.churn, 7);
    assert.ok(h.risk > 2);
  });

  it("per-function churn overrides file churn", () => {
    const files = [
      fileResult("a.py", 10, [
        { id: "a.py::f#0", name: "f", line: 1, cognitive: 12, cyclomatic: 6, churn: 0 },
      ]),
    ];
    const [h] = computeRiskHotspots(files);
    assert.equal(h.churn, 0);
    assert.equal(h.risk, 12);
  });

  it("sorts risk desc, then file, then line", () => {
    const files = [
      fileResult("b.py", 0, [
        { id: "b.py::f#0", name: "f", line: 5, cognitive: 11, cyclomatic: 5 },
      ]),
      fileResult("a.py", 0, [
        { id: "a.py::g#0", name: "g", line: 9, cognitive: 11, cyclomatic: 5 },
        { id: "a.py::h#1", name: "h", line: 1, cognitive: 30, cyclomatic: 15 },
      ]),
    ];
    const hs = computeRiskHotspots(files);
    assert.deepEqual(
      hs.map((h) => h.name),
      ["h", "g", "f"] // 30 first; then the tied 11s ordered by file
    );
  });

  it("caps at 500 entries", () => {
    const fns: FnSpec[] = [];
    for (let i = 0; i < 600; i++) {
      fns.push({
        id: `a.py::f${i}#${i}`,
        name: `f${i}`,
        line: i,
        cognitive: 50,
        cyclomatic: 20,
      });
    }
    const hs = computeRiskHotspots([fileResult("a.py", 0, fns)]);
    assert.equal(hs.length, 500);
  });
});

describe("describeTrendDelta", () => {
  it("reports regressions with signed deltas and short commit", () => {
    const lines = describeTrendDelta(
      trendPoint({}),
      trendPoint({
        commit: "def5678901234567890123456789012345678901234",
        readiness: 84,
        duplicationRate: 7.4,
        avgCognitive: 7.0,
        findings: 135,
      })
    );
    assert.deepEqual(lines, [
      "readiness 92 → 84 (-8) since def5678",
      "duplication 4.1% → 7.4% (+3.3) since def5678",
      "avg cognitive 6.0 → 7.0 (+1.0) since def5678",
      "findings 120 → 135 (+15) since def5678",
    ]);
  });

  it("reports improvements too", () => {
    const lines = describeTrendDelta(
      trendPoint({ readiness: 84 }),
      trendPoint({ readiness: 92 })
    );
    assert.deepEqual(lines, ["readiness 84 → 92 (+8) since abc1234"]);
  });

  it("omits metrics below the noise thresholds", () => {
    const lines = describeTrendDelta(
      trendPoint({}),
      trendPoint({
        readiness: 92.4, // |Δ| < 1
        duplicationRate: 4.4, // |Δ| < 0.5
        avgCognitive: 6.2, // |Δ| < 0.5
        findings: 120, // no change
      })
    );
    assert.deepEqual(lines, []);
  });

  it("keeps deterministic metric order regardless of input", () => {
    const lines = describeTrendDelta(
      trendPoint({}),
      trendPoint({ readiness: 80, findings: 100 })
    );
    assert.ok(lines[0].startsWith("readiness"));
    assert.ok(lines[1].startsWith("findings"));
  });
});
