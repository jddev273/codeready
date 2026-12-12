// `codeready init`: wire the gate into agents, pre-commit and CI in one command.
// Existing config is merged, never clobbered; anything unsafe is refused loudly.
import * as fs from "fs";
import * as path from "path";

/** Integrations init can write. */
export type Integration = "claude" | "codex" | "cursor" | "antigravity" | "pre-commit" | "ci";

/** One planned or performed init action. */
export interface InitAction {
  integration: Integration;
  file: string;
  action: "write" | "merge" | "skip" | "refuse";
  detail: string;
  content?: string;
}

/** Options for an init run. */
export interface InitOptions {
  integrations: Integration[];
  command: string;
  dryRun: boolean;
}

type Json = Record<string, any>;

function readJson(file: string): { data?: Json; error?: string } {
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { error: "existing file is not a JSON object" };
    }
    return { data: parsed as Json };
  } catch (err) {
    return { error: `existing file is not valid JSON (${(err as Error).message})` };
  }
}

function hookPresent(groups: unknown, marker: string): boolean {
  return JSON.stringify(groups ?? []).includes(marker);
}

/**
 * One agent's JSON hook file. The platforms differ in file, event name and
 * entry shape, but the merge discipline is the same for all of them: keep
 * whatever config is already there, append once, refuse what cannot be read.
 */
interface JsonHookSpec {
  integration: Integration;
  file: string;
  event: string;
  entry: Json;
  /** Substring that means our hook is already wired in. */
  marker: string;
  /** Keys a brand-new document starts with, before the hooks table. */
  fresh?: Json;
  /** Keys the platform requires, filled in when an existing file lacks them. */
  defaults?: Json;
  /** Fixed report line; without one the merge describes itself. */
  detail?: string;
}

function hookDocument(spec: JsonHookSpec, existing: Json | undefined): Json {
  const data: Json = existing ?? { ...(spec.fresh ?? {}), hooks: {} };
  for (const [key, value] of Object.entries(spec.defaults ?? {})) {
    if (data[key] === undefined) data[key] = value;
  }
  return data;
}

function hookGroups(data: Json, event: string): unknown[] {
  data.hooks = typeof data.hooks === "object" && data.hooks !== null ? data.hooks : {};
  return Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
}

function mergeDetail(spec: JsonHookSpec, existing: Json | undefined): string {
  if (spec.detail) return spec.detail;
  return existing
    ? `added CodeReady ${spec.event} hook, kept existing config`
    : `created with CodeReady ${spec.event} hook`;
}

function appendJsonHook(spec: JsonHookSpec, existing: Json | undefined): InitAction {
  const { integration, file, event } = spec;
  const data = hookDocument(spec, existing);
  const groups = hookGroups(data, event);
  if (hookPresent(groups, spec.marker)) {
    return { integration, file, action: "skip", detail: "CodeReady hook already present" };
  }
  data.hooks[event] = [...groups, spec.entry];
  return {
    integration,
    file,
    action: existing ? "merge" : "write",
    detail: mergeDetail(spec, existing),
    content: `${JSON.stringify(data, null, 2)}\n`,
  };
}

function mergeJsonHook(spec: JsonHookSpec): InitAction {
  const existing = readJson(spec.file);
  if (!existing.error) return appendJsonHook(spec, existing.data);
  const { integration, file } = spec;
  return { integration, file, action: "refuse", detail: `${existing.error}; fix it or remove it, then rerun init` };
}

/** Agents whose Stop hook can block the turn, and where each keeps its config. */
const STOP_AGENTS: Record<"claude" | "codex", { dir: string; file: string; statusMessage?: string }> = {
  claude: { dir: ".claude", file: "settings.json" },
  codex: { dir: ".codex", file: "hooks.json", statusMessage: "CodeReady gate" },
};

function stopAgentAction(integration: "claude" | "codex", root: string, command: string): InitAction {
  const agent = STOP_AGENTS[integration];
  const hook: Json = { type: "command", command: `${command} hook ${integration} .`, timeout: 120 };
  if (agent.statusMessage) hook.statusMessage = agent.statusMessage;
  return mergeJsonHook({
    integration,
    file: path.join(root, agent.dir, agent.file),
    event: "Stop",
    entry: { hooks: [hook] },
    marker: `hook ${integration}`,
  });
}

/**
 * Antigravity keeps hooks in .agents/hooks.json, shaped differently from the
 * Stop agents above: a top-level map of named groups to event to a direct
 * handler list (no "hooks" table, no matcher wrapper on Stop). CodeReady
 * owns the "codeready" group; other groups and other events in that group
 * are the user's and survive untouched.
 */
/** The "codeready" group of an Antigravity hooks file, or an empty group when absent or malformed. */
function antigravityGroup(data: Json): Json {
  const group = data.codeready;
  return typeof group === "object" && group !== null && !Array.isArray(group) ? group : {};
}

/** Existing Antigravity hooks state: parsed data, our group, its Stop handlers, and whether the file existed. */
interface AntigravityState {
  data: Json;
  group: Json;
  handlers: unknown[];
  existed: boolean;
}

function readAntigravityState(file: string): { state?: AntigravityState; error?: string } {
  const existing = readJson(file);
  if (existing.error) return { error: existing.error };
  const data: Json = existing.data ?? {};
  const group = antigravityGroup(data);
  const handlers: unknown[] = Array.isArray(group.Stop) ? group.Stop : [];
  return { state: { data, group, handlers, existed: existing.data !== undefined } };
}

/** The write/merge action that installs the Stop hook into existing Antigravity state. */
function antigravityWriteAction(file: string, state: AntigravityState, command: string): InitAction {
  const entry: Json = { type: "command", command: `${command} hook antigravity .`, timeout: 120 };
  const data: Json = { ...state.data, codeready: { ...state.group, Stop: [...state.handlers, entry] } };
  return {
    integration: "antigravity",
    file,
    action: state.existed ? "merge" : "write",
    detail: state.existed
      ? "added CodeReady Stop hook, kept existing config"
      : "created with CodeReady Stop hook",
    content: `${JSON.stringify(data, null, 2)}\n`,
  };
}

function antigravityAction(root: string, command: string): InitAction {
  const integration: Integration = "antigravity";
  const file = path.join(root, ".agents", "hooks.json");
  const { state, error } = readAntigravityState(file);
  if (!state) {
    return { integration, file, action: "refuse", detail: `${error}; fix it or remove it, then rerun init` };
  }
  if (hookPresent(state.handlers, "hook antigravity")) {
    return { integration, file, action: "skip", detail: "CodeReady hook already present" };
  }
  return antigravityWriteAction(file, state, command);
}

function cursorAction(root: string, command: string): InitAction {
  return mergeJsonHook({
    integration: "cursor",
    file: path.join(root, ".cursor", "hooks.json"),
    event: "stop",
    entry: { command: `${command} hook cursor .`, loop_limit: 5 },
    marker: "hook cursor",
    fresh: { version: 1 },
    defaults: { version: 1 },
    detail: "stop hook sends a follow-up message on failure (advisory: Cursor cannot block the turn)",
  });
}

function preCommitBlock(command: string): string {
  return [
    "- repo: local",
    "  hooks:",
    "    - id: codeready",
    "      name: CodeReady gate (staged files)",
    `      entry: ${command} hook pre-commit .`,
    "      language: system",
    "      pass_filenames: false",
    "      always_run: true",
    "",
  ].join("\n");
}

function preCommitAction(root: string, command: string): InitAction {
  const file = path.join(root, ".pre-commit-config.yaml");
  const block = preCommitBlock(command);
  if (!fs.existsSync(file)) {
    return { integration: "pre-commit", file, action: "write", detail: "created local CodeReady hook", content: block };
  }
  return mergePreCommit(file, fs.readFileSync(file, "utf8"), block);
}

function mergePreCommit(file: string, text: string, block: string): InitAction {
  if (text.includes("hook pre-commit") || /id:\s*codeready\b/.test(text)) {
    return { integration: "pre-commit", file, action: "skip", detail: "CodeReady hook already present" };
  }
  // Appending a repo entry is only safe when the file already is a repo
  // list; anything else gets refused instead of quietly mangled YAML.
  if (text.trim() !== "" && !/^\s*-\s/m.test(text)) {
    return {
      integration: "pre-commit",
      file,
      action: "refuse",
      detail: "existing file does not look like a pre-commit repo list; add the local hook from docs/integrations.md by hand",
    };
  }
  const joined = text.trim() === "" ? block : `${text.replace(/\n*$/, "\n")}${block}`;
  return { integration: "pre-commit", file, action: "merge", detail: "appended local CodeReady hook, kept existing repos", content: joined };
}

/** The workflow init writes, kept as the YAML it is. {{command}} is the gate invocation. */
const CI_WORKFLOW = `# CodeReady gate: bad code does not merge.
# Written by \`codeready init --ci\`. Exit 2 (FAIL) fails the job;
# exit 1 (WARNING) passes so warnings stay visible without blocking.
name: codeready

on:
  pull_request:
  push:

permissions:
  contents: read

jobs:
  codeready:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - name: Install CodeReady from source
        run: |
          git clone --depth 1 https://github.com/jddev273/codeready.git /tmp/codeready
          npm --prefix /tmp/codeready ci
          npm --prefix /tmp/codeready run build
      - name: CodeReady audit
        run: |
          set +e
          if [ -f .codeready-baseline.json ]; then {{command}} audit . --baseline; else {{command}} audit .; fi
          rc=$?
          set -e
          [ "$rc" -eq 0 ] || [ "$rc" -eq 1 ]
`;

function ciWorkflow(command: string): string {
  // A bare `codeready` is not on the runner PATH; the workflow builds the
  // clone it just made, so the default command points into that clone.
  const run = command === "codeready" ? "node /tmp/codeready/dist/cli.js" : command;
  return CI_WORKFLOW.split("{{command}}").join(run);
}

function ciAction(root: string, command: string): InitAction {
  const file = path.join(root, ".github", "workflows", "codeready.yml");
  if (fs.existsSync(file)) {
    return {
      integration: "ci",
      file,
      action: "skip",
      detail: "workflow already exists; init never overwrites CI. Delete it and rerun to regenerate",
    };
  }
  return { integration: "ci", file, action: "write", detail: "GitHub Actions audit gate, baseline-aware", content: ciWorkflow(command) };
}

const BUILDERS: Record<Integration, (root: string, command: string) => InitAction> = {
  claude: (root, command) => stopAgentAction("claude", root, command),
  codex: (root, command) => stopAgentAction("codex", root, command),
  cursor: cursorAction,
  antigravity: antigravityAction,
  "pre-commit": preCommitAction,
  ci: ciAction,
};

/** Plan init actions without touching disk. */
export function planInit(root: string, opts: InitOptions): InitAction[] {
  return opts.integrations.map((name) => BUILDERS[name](path.resolve(root), opts.command));
}

/** Apply planned actions unless this is a dry run. Returns the actions taken. */
export function runInit(root: string, opts: InitOptions): InitAction[] {
  const actions = planInit(root, opts);
  if (opts.dryRun) return actions;
  for (const action of actions) {
    if ((action.action === "write" || action.action === "merge") && action.content !== undefined) {
      fs.mkdirSync(path.dirname(action.file), { recursive: true });
      fs.writeFileSync(action.file, action.content);
    }
  }
  return actions;
}

const INIT_NOTES = [
  "",
  "Blocking: Claude Code, Codex and Antigravity Stop hooks, pre-commit, CI.",
  "Advisory: Cursor (its stop hook can only send a follow-up message).",
  "Codex project hooks must be reviewed and trusted once via /hooks.",
  "Details and removal steps: docs/integrations.md in the CodeReady repo.",
];

function initReport(actions: InitAction[], heading: string, verb: (a: InitAction) => string): string {
  const lines = actions.map((a) => `  [${verb(a)}] ${a.integration}: ${a.file} — ${a.detail}`);
  return [heading, ...lines, ...INIT_NOTES].join("\n");
}

/** Human-readable init report: exactly what was written, merged, skipped or refused. */
export function formatInit(actions: InitAction[]): string {
  return initReport(actions, "codeready init", (a) => a.action);
}

function dryRunVerb(a: InitAction): string {
  return a.action === "write" || a.action === "merge" ? `would ${a.action}` : a.action;
}

/** The same report for a dry run, where pending writes are only promised. */
export function formatInitDryRun(actions: InitAction[]): string {
  return initReport(actions, "codeready init (dry run, nothing written)", dryRunVerb);
}
