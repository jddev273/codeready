// Shared CLI argument handling: flag parsing, exit codes and the
// validations every command owes the user before it starts work.
import { AnalyzeOptions } from "../engine";
import { CompareTask } from "../compare";
import { DiffMode } from "../git/changed";
import { GateVerdict } from "../model";

/** Tasks `codeready compare` can judge a change against. */
export const TASKS: CompareTask[] = ["feature_addition", "refactor", "bugfix", "ai_generated_review"];

/** Rows shown when --top or --last is absent or unusable. */
const DEFAULT_LIMIT = 10;

/** The exit code a gate verdict maps to: 0 pass, 1 warning, 2 fail. */
export function exitFor(v: GateVerdict): number {
  return v === "pass" ? 0 : v === "warning" ? 1 : 2;
}

/** Report a missing <path> argument, so commands can bail in one line. */
export function isMissingPath(target: string | undefined): target is undefined {
  if (target) return false;
  console.error("missing <path>");
  return true;
}

/** Flags every command may be handed, parsed once at dispatch. */
export interface CliFlags {
  json: boolean;
  sarif: boolean;
  top: number;
  task: CompareTask | undefined;
  opts: AnalyzeOptions;
  last: number;
  diff?: DiffMode;
  baseline: boolean;
  baselineValue?: string;
}

/** The argument after `flag`, when the flag is present at all. */
export function flagVal(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function csvFlag(args: string[], flag: string): string[] | undefined {
  const v = flagVal(args, flag);
  return v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
}

/** A flag whose value may be left off: another flag after it is not a value. */
function optionalFlagVal(args: string[], flag: string): string | undefined {
  const next = flagVal(args, flag);
  return next && !next.startsWith("--") ? next : undefined;
}

function limitFlag(args: string[], flag: string): number {
  const raw = flagVal(args, flag);
  return raw ? parseInt(raw, 10) || DEFAULT_LIMIT : DEFAULT_LIMIT;
}

function diffMode(args: string[]): DiffMode | undefined {
  // Staged wins when both are given: it is the narrower, more deliberate set.
  if (args.includes("--staged")) return "staged";
  return args.includes("--changed") ? "changed" : undefined;
}

function analyzeOptions(args: string[], task: CompareTask | undefined): AnalyzeOptions {
  return {
    task,
    withTools: csvFlag(args, "--with"),
    withoutTools: csvFlag(args, "--without"),
    skipExternal: args.includes("--no-external"),
    // Absent flag stays undefined; CODEREADY_ALLOW_LOCAL_TOOLS=1 is the other caller-side opt-in. A tree's own codeready.json can request local binaries but never authorize them.
    allowLocalTools: args.includes("--allow-local-tools") ? true : undefined,
    // Same caller-side-only rule for custom tools declared in codeready.json.
    allowCustomTools: args.includes("--allow-custom-tools") ? true : undefined,
  };
}

/** Parse the flags shared across commands; each command reads what it needs. */
export function parseFlags(args: string[]): CliFlags {
  const task = flagVal(args, "--task") as CompareTask | undefined;
  return {
    json: args.includes("--json"),
    sarif: args.includes("--sarif"),
    top: limitFlag(args, "--top"),
    task,
    last: limitFlag(args, "--last"),
    diff: diffMode(args),
    baseline: args.includes("--baseline"),
    baselineValue: optionalFlagVal(args, "--baseline"),
    opts: analyzeOptions(args, task),
  };
}
