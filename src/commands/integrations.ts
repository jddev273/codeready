// The commands that wire CodeReady into other tools: `init` writes the
// configuration, `hook` is what that configuration calls back into.
import { formatInit, formatInitDryRun, Integration, runInit } from "../init";
import { HookPlatform, runHook } from "../hook";
import { flagVal } from "./args";

const INTEGRATIONS: Integration[] = ["claude", "codex", "cursor", "antigravity", "pre-commit", "ci"];
const HOOK_PLATFORMS: HookPlatform[] = ["claude", "codex", "cursor", "antigravity", "pre-commit"];

function pickedIntegrations(args: string[]): Integration[] {
  const picked = INTEGRATIONS.filter((n) => args.includes(`--${n}`));
  // Naming none means all of them: init with no flags is the common case,
  // and a no-op that writes nothing would be a trap.
  return args.includes("--all") || picked.length === 0 ? INTEGRATIONS : picked;
}

/** Wire the gate into the agents, pre-commit and CI the flags name. */
export function runInitCmd(args: string[]): number {
  const target = args[1] && !args[1].startsWith("--") ? args[1] : ".";
  const dryRun = args.includes("--dry-run");
  const actions = runInit(target, {
    integrations: pickedIntegrations(args),
    command: flagVal(args, "--command") ?? "codeready",
    dryRun,
  });
  console.log(dryRun ? formatInitDryRun(actions) : formatInit(actions));
  return actions.some((a) => a.action === "refuse") ? 2 : 0;
}

/** Answer one platform's hook call, in that platform's own dialect. */
export async function runHookCmd(args: string[]): Promise<number> {
  const platform = HOOK_PLATFORMS.find((p) => p === args[1]);
  if (!platform) {
    console.error("usage: codeready hook <claude|codex|cursor|antigravity|pre-commit> [path]");
    return 2;
  }
  const outcome = await runHook(platform, args[2] ?? ".");
  if (outcome.stdout) process.stdout.write(outcome.stdout);
  if (outcome.stderr) process.stderr.write(outcome.stderr);
  return outcome.code;
}
