import { literalPath } from "../domain/managed-restore-read-access.js";
import { validateClaudePermissionRules } from "../domain/claude-permission-rules.js";
import { claudeAutoModeForLaunch, validateClaudeAutoMode } from "../domain/claude-auto-mode.js";
import { claudeDeniedMcpServersForLaunch, validateClaudeDeniedMcpServers } from "../domain/claude-denied-mcp-servers.js";
import type { NodeBinding } from "../domain/runtime-adapter.js";
import { nonInterruptiveArgs } from "./non-interruptive.js";
import { isValidThresholdPercent } from "../domain/claude-compaction-enforcer.js";
import { SettingsStore } from "../domain/user-settings/settings-store.js";
import { shellQuote } from "./shell-quote.js";
import { fileURLToPath } from "node:url";
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOOK_BRIDGE_TIMEOUT_SECONDS } from "../domain/hook-bridge.js";
import { vendoredCorePluginDir } from "../domain/claude-core-plugin-env.js";
import { isPathInsideRoot } from "../domain/cwd-resolution.js";
import { durableNodeExecutable } from "../domain/durable-node-executable.js";

import { KERNEL_CLAUDE_ALLOW, TEAM_CLAUDE_ALLOW, TEAM_CLAUDE_ASK, RECEIVING_AGENT_NO_ASK } from "../../assets/claude-permission-policies.cjs";
export { KERNEL_CLAUDE_ALLOW, TEAM_CLAUDE_ALLOW, TEAM_CLAUDE_ASK, RECEIVING_AGENT_NO_ASK };

type LaunchChoice = Pick<NodeBinding, "kernelAuthority" | "teamPermissionDefault" | "nonInterruptive" | "launchPosture" | "permissionMode" | "claudePermissions" | "claudeAutoMode" | "claudeDeniedMcpServers"> & {
  /** Whether OpenRig's managed compaction acts on this Claude launch; read from the policy when absent. */
  managedCompaction?: boolean;
  /** Slice 13: the seat opted in to its hook bridge, so this launch adds the bridge's hooks. */
  hookBridge?: boolean;
  /** #3416 (3): the throttled status line of a seat that opted in, set in this launch's --settings value. */
  statusLine?: Record<string, unknown>;
  /** #3871: the seat's `claude_remote_control`, sent as `remoteControlAtStartup`; null/absent sends nothing. */
  remoteControl?: boolean | null;
};

/** Slice 13: an opted-in Claude seat's hook bridge, merged into the session's one --settings value beside any hooks
 *  already there. SessionStart and Stop run the waiter as `asyncRewake` command hooks (Claude Code 2.1.322's schema:
 *  "runs in background and wakes the model on exit code 2"), with a timeout past an hour idle, and so does StopFailure,
 *  which Claude Code sends instead of Stop when an API error ends the turn; UserPromptSubmit runs the quick turn marker. Each command is this daemon's node and the bundled script, quoted for the shell. */
export function withHookBridge(args: string[], on: boolean, script = fileURLToPath(new URL("../../assets/claude-hook-bridge.cjs", import.meta.url))): string[] {
  if (!on || !existsSync(script)) return args;
  const node = durableNodeExecutable();
  const command = (mode: string) => [node, script, mode].map(shellQuote).join(" ");
  const waiter = { type: "command", command: command("waiter"), asyncRewake: true, timeout: HOOK_BRIDGE_TIMEOUT_SECONDS };
  const bridge: Record<string, unknown[]> = {
    SessionStart: [{ hooks: [waiter] }],
    Stop: [{ hooks: [waiter] }],
    StopFailure: [{ hooks: [waiter] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: command("turn"), timeout: 5 }] }],
  };
  const at = args.indexOf("--settings");
  const settings = at < 0 ? {} : JSON.parse(args[at + 1]!) as Record<string, unknown>;
  const hooks = { ...((settings.hooks ?? {}) as Record<string, unknown[]>) };
  for (const [event, entries] of Object.entries(bridge)) hooks[event] = [...(hooks[event] ?? []), ...entries];
  const value = JSON.stringify({ ...settings, hooks });
  return at < 0 ? [...args, "--settings", value] : [...args.slice(0, at + 1), value, ...args.slice(at + 2)];
}

/** OpenRig's managed compaction acts on Claude seats while its policy is on with a threshold the enforcer accepts (it
 *  treats any other threshold as off). Read fresh at each launch; an unreadable policy reads as off. */
export function managedCompactionActive(store: Pick<SettingsStore, "resolveClaudeCompactionPolicy"> = new SettingsStore()): boolean {
  try {
    const policy = store.resolveClaudeCompactionPolicy();
    return policy.enabled === true && isValidThresholdPercent(policy.thresholdPercent);
  } catch {
    return false;
  }
}

/** While managed compaction acts on a Claude session, Claude's own idle compaction is turned off in the session's one
 *  --settings value (merged into it, or as the only one), so the session compacts through OpenRig's sequence. Claude
 *  Code before 2.1.290 ignores the key. Higher-precedence managed settings still win. */
function withIdleCompactionOff(args: string[], on: boolean): string[] {
  if (!on) return args;
  const at = args.indexOf("--settings");
  if (at === -1) return [...args, "--settings", JSON.stringify({ idleCompaction: false })];
  const settings = JSON.parse(args[at + 1]!) as Record<string, unknown>;
  return [...args.slice(0, at + 1), JSON.stringify({ ...settings, idleCompaction: false }), ...args.slice(at + 2)];
}

/** The Press writer's own operations, so an installed Press duty (the daily post, a workstream's journal, the front page) runs
 *  without asking each time: the bundled digests script's draft and write of each, by the vendored plugin's absolute path, as
 *  the digests skill runs them (`node <skill folder>/scripts/digests.mjs draft post --out <absolute path>/draft.json`). Exactly
 *  these, never node itself or a wildcard command. None when digests isn't vendored (left out), or when the path holds a
 *  character that would change the rule's meaning. */
const PRESS_OPERATIONS = ["draft post", "write post", "draft journal", "write journal", "draft front-page", "write front-page"];
function teamPressAllow(): string[] {
  const plugin = vendoredCorePluginDir();
  const script = plugin && path.join(plugin, "skills", "digests", "scripts", "digests.mjs");
  if (!script || !existsSync(script)) return [];
  let real = script;
  try { real = realpathSync(script); } catch { /* the path as vendored */ }
  return [...new Set([script, real])].filter(at => !/[\s*()]/.test(at))
    // Bare as well as with arguments: the duty passes --pod, and a lead running one by hand may pass nothing.
    .flatMap(at => PRESS_OPERATIONS.flatMap(operation => [`Bash(node ${at} ${operation})`, `Bash(node ${at} ${operation} *)`]));
}

/** The decisions reader's own commands, so a seat reads the person's decisions for its work before acting or asking, and cites
 *  the one it acts on, without stopping for a prompt: the bundled script bare (the list), with --json, `show <id>` and `cite <id> <row>`,
 *  by the vendored plugin's absolute path, as the decisions skill runs them, and by the same path from `~` when it's in the home folder
 *  (Claude Code matches a Bash rule against the command's text, never expanding `~`, and agents often write the plugin path that way).
 *  Exactly these, never node itself or a wildcard command. None when the skill isn't vendored, or when the path holds a character that
 *  would change the rule's meaning. Every Claude seat gets them, whatever its permission mode, like the read grants OpenRig adds so a
 *  seat can restore: they only read the person's own decisions and record which one a row acts on. */
export function decisionsReaderAllow(home: string = os.homedir()): string[] {
  const plugin = vendoredCorePluginDir();
  const script = plugin && path.join(plugin, "skills", "decisions", "scripts", "decisions.mjs");
  if (!script || !existsSync(script)) return [];
  let real = script;
  try { real = realpathSync(script); } catch { /* the path as vendored */ }
  const fromHome = (at: string) => {
    if (!home || !path.isAbsolute(home) || !isPathInsideRoot(at, home)) return [];
    const rel = path.relative(path.resolve(home), path.resolve(at));
    return rel ? [`~/${rel.split(path.sep).join("/")}`] : [];
  };
  const spellings = [script, real].flatMap(at => [at, ...fromHome(at)]);
  return [...new Set(spellings)].filter(at => !/[\s*()]/.test(at))
    .flatMap(at => [`Bash(node ${at})`, `Bash(node ${at} --json)`, `Bash(node ${at} show *)`, `Bash(node ${at} cite *)`]);
}

/** The decisions reader's rules this Claude launch carries: none for a kernel seat (its own list allows node) or a launch that
 *  really skips permissions, judged as nonInterruptiveArgs and claudePostureFlag judge it (an explicit mode other than
 *  bypassPermissions wins over a retained full_bypass posture, as a handover can keep one beside the mode it selects). */
export function decisionsReaderRules(choice: Pick<LaunchChoice, "kernelAuthority" | "nonInterruptive" | "launchPosture" | "permissionMode">): string[] {
  if (choice.kernelAuthority) return [];
  const bypasses = choice.nonInterruptive === true && choice.launchPosture === "full_bypass"
    && (!choice.permissionMode || choice.permissionMode === "bypassPermissions");
  return bypasses ? [] : decisionsReaderAllow();
}

/** The team default's Claude allowances: the shared list, then the Press writer's operations, then the decisions reader's. The team's roster file comes with
 *  the launch itself (teamRosterEditRules), which replaced this line's earlier roster-folder rule. */
export function teamClaudeAllow(): string[] {
  return [...TEAM_CLAUDE_ALLOW, ...teamPressAllow(), ...decisionsReaderAllow()];
}

/** Selects a built-in hook policy; keeps native allow/ask settings when the optional hook is absent. */
function claudeCommandSettings(kind: "kernel" | "team"): string[] {
  // The hook's presence first: reading the roster folder's setting below reads files too.
  const hook = fileURLToPath(new URL("../../assets/claude-team-permissions.cjs", import.meta.url));
  const hookPresent = existsSync(hook);
  const allow = kind === "kernel" ? KERNEL_CLAUDE_ALLOW : teamClaudeAllow();
  const ask = kind === "kernel" ? [] : TEAM_CLAUDE_ASK;
  const permissions = { allow, ...(ask.length ? { ask } : {}) };
  if (!hookPresent) return ["--settings", JSON.stringify({ permissions })];
  const command = [durableNodeExecutable(), hook, kind].map(shellQuote).join(" ");
  return ["--settings", JSON.stringify({
    permissions: { allow },
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command, timeout: 5 }] }] },
  })];
}

/** Session flags only; never writes a personal/project permission file. */
export function operationalLaunchArgs(runtime: string, choice: LaunchChoice): string[] {
  if (runtime === "codex") {
    // Managed seats leave Codex upgrades to the operator. This is launch-local;
    // it does not write config or accept a rate-limit model switch.
    return ["-c", "check_for_update_on_startup=false", ...nonInterruptiveArgs(runtime,
      choice.kernelAuthority ? { launchPosture: "full_bypass", nonInterruptive: true } : choice)];
  }
  if (runtime === "claude-code") {
    let args = withHookBridge(withIdleCompactionOff(claudeOperationalArgs(choice), choice.managedCompaction ?? managedCompactionActive()), choice.hookBridge === true);
    // The decisions reader under every permission mode, not only the team default: a seat in Manual mode, or with its own settings,
    // reads the person's decisions on each pickup and before each ask. A continuation that keeps captured arguments gets them
    // through its additive grants instead (both Claude resume paths). Native deny and ask rules, and the seat's own rules below, still apply.
    args = withAllowRules(args, decisionsReaderRules(choice));
    if (choice.claudePermissions !== undefined) {
      const rules = validateClaudePermissionRules(choice.claudePermissions);
      args = withSettings(args, settings => {
        const permissions = (settings.permissions ?? {}) as { allow?: string[]; ask?: string[]; deny?: string[] };
        // A seat's asks go in Claude's native permissions.ask field, beside any the defaults already list.
        return { ...settings, permissions: { ...permissions,
          allow: [...(permissions.allow ?? []), ...rules.allow], deny: [...(permissions.deny ?? []), ...rules.deny],
          ...(rules.ask ? { ask: [...(permissions.ask ?? []), ...rules.ask] } : {}) } };
      });
    }
    if (choice.statusLine !== undefined) {
      const statusLine = choice.statusLine;
      args = withSettings(args, settings => ({ ...settings, statusLine }));
    }
    if (typeof choice.remoteControl === "boolean") {
      // Claude Code (2.1.334) reads this key from policy, then --settings, then user settings. A project or local
      // `false` still wins over the launch's `true`.
      const remoteControlAtStartup = choice.remoteControl;
      args = withSettings(args, settings => ({ ...settings, remoteControlAtStartup }));
    }
    const { block } = claudeAutoModeForLaunch(choice.claudeAutoMode);
    if (block !== undefined) {
      const autoMode = validateClaudeAutoMode(block);
      args = withSettings(args, settings => ({ ...settings, autoMode }));
    }
    const { names } = claudeDeniedMcpServersForLaunch(choice.claudeDeniedMcpServers);
    if (names !== undefined) {
      const deniedMcpServers = validateClaudeDeniedMcpServers(names).map(serverName => ({ serverName }));
      args = withSettings(args, settings => ({ ...settings, deniedMcpServers }));
    }
    return args;
  }
  return choice.kernelAuthority ? [] : nonInterruptiveArgs(runtime, choice);
}

/** The team default's one write outside the project: the team's roster, `<workspace.root>/rosters/<rig>.json`, which a starter
 *  or factory lead writes on its first move. JSON files directly in that folder only, as an Edit rule (Claude's rule for every
 *  file-writing tool), at the root as configured and where it resolves. Only a seat on the team default gets it; none
 *  without an absolute workspace root. */
export function teamRosterEditRules(choice: Pick<LaunchChoice, "teamPermissionDefault" | "kernelAuthority" | "permissionMode" | "launchPosture">,
  workspaceRoot: string | null | undefined): string[] {
  if (choice.kernelAuthority || !choice.teamPermissionDefault || choice.permissionMode
    || (choice.launchPosture && choice.launchPosture !== "floor")) return [];
  // `//` anchors a Claude path rule at the filesystem root. The directory is literal; only the JSON suffix is a glob.
  return rosterDirectories(workspaceRoot).map(dir => `Edit(/${literalPath(path.join(dir, "rosters"))}/*.json)`);
}

function rosterDirectories(root: string | null | undefined): string[] {
  if (!root || !path.isAbsolute(root)) return [];
  let real = root;
  try { real = realpathSync(root); } catch { /* not there yet: the configured spelling only */ }
  return [...new Set([root, real])];
}

/** Exact automatic rules a captured launch may carry for this workspace. Reconcile them before applying the current
 *  selection, including the earlier unescaped, trimmed spelling; unrelated authored rules are left alone. */
export function replacedTeamRosterEditRules(workspaceRoot: string | null | undefined): string[] {
  return [...new Set([
    ...rosterDirectories(workspaceRoot).map(dir => `Edit(/${literalPath(path.join(dir, "rosters"))}/*.json)`),
    ...rosterDirectories(workspaceRoot?.trim()).map(dir => `Edit(/${path.join(dir, "rosters")}/*.json)`),
  ])];
}

/** Adds allow rules to the launch's one --settings value, beside any already there. Native deny and ask rules still win. */
export function withAllowRules(args: string[], rules: readonly string[] | undefined): string[] {
  if (!rules?.length) return args;
  return withSettings(args, settings => {
    const permissions = (settings.permissions ?? {}) as { allow?: string[] };
    return { ...settings, permissions: { ...permissions, allow: [...new Set([...(permissions.allow ?? []), ...rules])] } };
  });
}

/** Rewrites the launch's one --settings value, or adds it. */
function withSettings(args: string[], change: (settings: Record<string, unknown>) => Record<string, unknown>): string[] {
  const at = args.indexOf("--settings");
  const value = JSON.stringify(change(at < 0 ? {} : JSON.parse(args[at + 1]!) as Record<string, unknown>));
  return at < 0 ? [...args, "--settings", value] : [...args.slice(0, at + 1), value, ...args.slice(at + 2)];
}

/** Applies kernel or eligible team defaults before falling back to the explicit launch posture. */
function claudeOperationalArgs(choice: LaunchChoice): string[] {
  if (choice.kernelAuthority) return claudeCommandSettings("kernel");
  if (choice.teamPermissionDefault && !choice.permissionMode && (!choice.launchPosture || choice.launchPosture === "floor")) {
    return claudeCommandSettings("team");
  }
  return nonInterruptiveArgs("claude-code", choice);
}

export function operationalLaunchArg(runtime: string, choice: LaunchChoice): string {
  return operationalLaunchArgs(runtime, choice).map(arg => ` ${shellQuote(arg)}`).join("");
}
