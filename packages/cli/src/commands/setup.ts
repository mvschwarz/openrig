import { Command } from "commander";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, realpathSync, truncateSync, unlinkSync, lstatSync, statSync } from "node:fs";
import path from "node:path";
import { homedir, userInfo } from "node:os";
import { shellQuote } from "../cross-host-executor.js";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { openrigCliPackage, runDoctorChecks, type DoctorDeps } from "./doctor.js";
import { resolveBindIntent, resolveDaemonPath } from "../daemon-lifecycle.js";
import { ConfigStore } from "../config-store.js";
import { buildTmuxCaptureFailure, buildTmuxControlFailure, buildTmuxVersionCheckFailure, probeTmuxCapture, probeTmuxControl, tmuxInstallGuidance } from "../tmux-health.js";
import { checkClaudeAuth, checkCodexAuth } from "../provider-auth.js";
import { describeSkillRouterFootprint } from "@openrig/daemon/router-line";
import { detectTailscaleInterface, resolveBindPlan } from "@openrig/daemon/bind-plan";
import { readPlatformEnv } from "@openrig/daemon/windows-launch";

export interface SetupStep {
  id: string;
  status: "pass" | "applied" | "warn" | "fail" | "skipped";
  message: string;
  reason?: string;
  fixHint?: string;
}

export interface VerificationCheck {
  name: string;
  status: "pass" | "warn" | "fail" | "skipped";
  message: string;
  reason?: string;
  fix?: string;
}

export interface RuntimeConfigDisclosure {
  scope: "global" | "project";
  runtime: "claude-code" | "codex" | "cmux";
  path: string;
  purpose: string;
}

export interface SetupResult {
  profile: "core" | "full";
  platform: string;
  ready: boolean;
  steps: SetupStep[];
  runtimeConfig: RuntimeConfigDisclosure[];
  /** The one line OpenRig can add to shared guidance files, with its markers, and the person's answer (slice 20). */
  routerLine: RouterLinePreview;
  /** Present when the daemon's default bind will add this machine's Tailscale address: why, and how to keep it local. */
  daemonBind?: DaemonBindNote;
  verification?: {
    checks: VerificationCheck[];
  };
}

/** `rig setup --router-line yes|no` on its own: that one answer, saved and reported; no other setup step runs. */
export interface RouterLineAnswerResult {
  scope: "router-line";
  /** True when the answer was written; false for a dry run or a save that failed. */
  saved: boolean;
  steps: SetupStep[];
  routerLine: RouterLinePreview;
  note: string;
}

export interface DaemonBindNote {
  /** The addresses the default bind listens on: loopback, and this machine's Tailscale address. */
  hosts: string[];
  why: string;
  change: string;
}

export interface RouterLinePreview {
  /** No answer is never a yes. `unreadable` reads as unanswered. */
  answer: "unasked" | "yes" | "no" | "unreadable";
  by?: "saved" | "environment";
  line: string;
  /** The exact text written: the line between OpenRig's markers. */
  written: string;
  /** Where that text goes in the file. */
  placement: string;
  files: string;
  ifNo: string;
  limit: string;
  answerWith: string;
  scope: string;
}

export interface SetupDeps {
  /** Whether this run's output is a terminal a person reads (default process.stdout.isTTY). */
  isTTY?: boolean;
  exec: (cmd: string, opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; forceKill?: boolean }) => string;
  readFile: (path: string) => string | null;
  writeFile: (path: string, content: string) => void;
  exists: (path: string) => boolean;
  mkdirp?: (path: string) => void;
  platform?: NodeJS.Platform;
  /** Environment for CODEX_HOME and provider credential checks (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Source of terminal.history_limit for the managed tmux block (default: the OpenRig config). */
  configStore?: Pick<ConfigStore, "resolve">;
  /** Where the router-line answer is read and saved (default: the OpenRig config). */
  routerLineStore?: Pick<ConfigStore, "resolveWithSource" | "set">;
  /** Saves the --providers choice as provider.selected (default: the OpenRig config). */
  recordProviders?: (value: string) => void;
  /** Whether a daemon bind is chosen, and this machine's Tailscale address, read as `rig daemon start` reads them
   *  (default: the OpenRig config, OPENRIG_BIND_HOST and this machine's network interfaces). */
  daemonBind?: () => { explicit: boolean; tailscaleIp: string | null };
}

const ROUTER_LINE_KEY = "skills.router_line.enabled";
/** The unanswered router line's ask, for the installing agent (forPerson says it to a person). */
const ROUTER_LINE_ASK = "Show the person the line and files below, then save their answer.";
/** Where Ghostty.app is on macOS: the system and the person's own Applications. A dry run reads it too (reading changes nothing). */
function ghosttyLocations(deps: Pick<SetupDeps, "env">): string[] {
  const home = (deps.env ?? process.env)["HOME"] ?? homedir();
  return ["/Applications/Ghostty.app", path.join(home, "Applications/Ghostty.app")];
}
/** The dry run's Ghostty line on macOS with no --ghostty or --no-ghostty (forPerson says it to a person). */
const GHOSTTY_DRY_RUN_OFFER = "Dry run: the installing agent offers Ghostty once; only Yes installs it.";

function readRouterLineAnswer(store: Pick<ConfigStore, "resolveWithSource">): Pick<RouterLinePreview, "answer" | "by"> {
  try {
    // The mapping footprint-choice.ts uses on the daemon side: the default is unasked, the file is the person's saved
    // answer (an explicit false is kept), the environment's is never the person's.
    const { value, source } = store.resolveWithSource(ROUTER_LINE_KEY);
    if (source === "default") return { answer: "unasked" };
    return { answer: value === true ? "yes" : "no", by: source === "env" ? "environment" : "saved" };
  } catch {
    return { answer: "unreadable" };
  }
}

/** The router-line question: the exact preview, the saved answer, and the step that reports or saves it. `saved` is
 *  true only when this call wrote the person's answer. */
function routerLineStep(deps: SetupDeps, choice: "yes" | "no" | undefined, dryRun: boolean): { step: SetupStep; preview: RouterLinePreview; saved?: boolean } {
  const store = deps.routerLineStore ?? new ConfigStore();
  const { line, written, placement, ifNo } = describeSkillRouterFootprint([]);
  const preview = (answer: Pick<RouterLinePreview, "answer" | "by">): RouterLinePreview => ({
    ...answer,
    line,
    written,
    placement,
    files: "Each Claude seat's CLAUDE.md (or CLAUDE.local.md when its rig chooses that file) and each Codex seat's AGENTS.md, in the seat's working folder, at its next start. A file that is a link isn't written through; the start reports it as linked.",
    ifNo,
    limit: "Switching to no later stops new writes but doesn't remove a line already written; rig down removes OpenRig's blocks from these files, unless a seat of another active rig, or a still-running seat of this one, uses the file. A line someone edited is kept: a start leaves it as it is, and rig down names it.",
    answerWith: "rig setup --router-line yes, or rig setup --router-line no (saved as skills.router_line.enabled; change it any time with either)",
    scope: "This choice covers only this line. OpenRig's other writes, listed under \"OpenRig may modify\", don't depend on it.",
  });
  if (choice && dryRun) {
    return { step: { id: "router_line", status: "skipped", message: `Dry run: would save your router-line answer: ${choice}.` }, preview: preview(readRouterLineAnswer(store)) };
  }
  if (choice) {
    try {
      store.set(ROUTER_LINE_KEY, choice === "yes" ? "true" : "false");
    } catch (error) {
      return { step: { id: "router_line", status: "warn", message: `Couldn't save the router-line answer: ${(error as Error).message}`, fixHint: `rig config set ${ROUTER_LINE_KEY} ${choice === "yes" ? "true" : "false"}` }, preview: preview(readRouterLineAnswer(store)) };
    }
    const after = readRouterLineAnswer(store);
    if (after.by === "environment") {
      return { step: { id: "router_line", status: "warn", message: `Saved your answer (${choice}), but OPENRIG_SKILLS_ROUTER_LINE_ENABLED in this environment overrides it (${after.answer}).`, fixHint: "Unset OPENRIG_SKILLS_ROUTER_LINE_ENABLED where the daemon runs." }, preview: preview(after), saved: true };
    }
    return { step: { id: "router_line", status: "applied", message: choice === "yes" ? "Saved: yes. Seats add the line to their guidance file at their next start." : "Saved: no. Seats don't add the line." }, preview: preview(after), saved: true };
  }
  const answer = readRouterLineAnswer(store);
  const step: SetupStep = answer.answer === "unasked" || answer.answer === "unreadable"
    ? { id: "router_line", status: "skipped",
        message: `${answer.answer === "unreadable" ? "The saved answer couldn't be read, so" : "Not answered, so"} it isn't a yes: OpenRig doesn't add the line. ${ROUTER_LINE_ASK}`,
        fixHint: "rig setup --router-line yes, or rig setup --router-line no" }
    : { id: "router_line", status: dryRun ? "skipped" : "pass",
        message: `${dryRun ? "Dry run: " : ""}${answer.by === "environment" ? "From the environment (OPENRIG_SKILLS_ROUTER_LINE_ENABLED), not a saved answer" : "Saved answer"}: ${answer.answer}.` };
  return { step, preview: preview(answer) };
}

/** `rig setup --router-line yes|no` with no other setup option: save that one answer and report it. The rest of setup
 *  (installs, checks, the tmux block, the doctor checks) doesn't run again for it. */
export function runRouterLineAnswer(deps: SetupDeps, choice: "yes" | "no", dryRun: boolean): RouterLineAnswerResult {
  const { step, preview, saved = false } = routerLineStep(deps, choice, dryRun);
  const note = dryRun ? "Dry run: nothing was saved, and no other setup step ran."
    : saved ? "Only your router-line answer was saved; no other setup step ran. Run rig setup on its own for the rest."
    : "The answer wasn't saved, and no other setup step ran.";
  return { scope: "router-line", saved, steps: [step], routerLine: preview, note };
}

/** What setup says about the daemon's address before it starts: only when no bind is chosen and Tailscale is active,
 *  so the default adds this machine's Tailscale address. The intent rule and bind plan are the ones `rig daemon start`
 *  and the daemon apply; the default itself is unchanged. */
export function daemonBindNote(facts: { explicit: boolean; tailscaleIp: string | null }): DaemonBindNote | undefined {
  if (facts.explicit) return undefined;
  const plan = resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: facts.tailscaleIp });
  const tailnet = plan.hosts.filter((host) => host !== "127.0.0.1");
  if (!plan.tailscaleDetected || tailnet.length === 0) return undefined;
  return {
    hosts: plan.hosts,
    why: `Tailscale is active on this machine, so by default \`rig daemon start\` listens on 127.0.0.1 and on its Tailscale address, ${tailnet.join(", ")}: your other OpenRig machines can then reach it over your tailnet.`,
    change: "To keep it on this machine only: rig config set daemon.host 127.0.0.1 (it applies from the daemon's next start).",
  };
}

function readDaemonBindFacts(): { explicit: boolean; tailscaleIp: string | null } {
  const store = new ConfigStore();
  const intent = resolveBindIntent({
    flagHost: undefined,
    envBindHost: process.env["OPENRIG_BIND_HOST"],
    fileConfigHost: store.resolveFileValue("daemon.host") as string | undefined,
  });
  return { explicit: intent.explicit, tailscaleIp: intent.explicit ? null : detectTailscaleInterface() };
}

/** The address note, or none when the facts can't be read: it informs, and never changes whether setup is ready. */
function setupDaemonBind(deps: SetupDeps): DaemonBindNote | undefined {
  try {
    return daemonBindNote((deps.daemonBind ?? readDaemonBindFacts)());
  } catch {
    return undefined;
  }
}

/** One step as setup prints it. */
function setupStepLines(step: SetupStep): string[] {
  const icon = step.status === "pass" ? "OK" : step.status === "applied" ? "APPLIED" : step.status === "warn" ? "WARN" : step.status === "skipped" ? "SKIP" : "FAIL";
  return [
    `  [${icon}] ${step.id}: ${step.message}`,
    ...(step.reason ? [`       Why: ${step.reason}`] : []),
    ...(step.fixHint ? [`       Fix: ${step.fixHint}`] : []),
  ];
}

// Preserve the setup module's existing selector export.
export { selectCodexProviderAuth, type CodexProviderAuth } from "../provider-auth.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const INSTALL_COMMAND_TIMEOUT_MS = 5 * 60_000;
const HERDR_INSTALL_COMMAND = "curl -fsSL https://herdr.dev/install.sh | sh";
/** What setup says before it runs Herdr's installer, and in a dry run: it's a third-party script, from where, and how to skip it. */
const HERDR_INSTALLER_WORDS = `Herdr's own installer, a third-party script from herdr.dev that isn't pinned to a version (${HERDR_INSTALL_COMMAND})`;
const HERDR_DRY_RUN = `Dry run: would install Herdr with its own installer, a third-party script from herdr.dev that isn't pinned to a version (${HERDR_INSTALL_COMMAND}), unless herdr is already installed. Skip it with --no-herdr.`;

const CORE_STEP_IDS = [
  "brew",
  "tmux_install",
  "herdr_install",
  "ghostty_install",
  "claude_install",
  "claude_auth",
  "codex_install",
  "codex_auth",
  "tmux_config",
  "verify",
];
const FULL_EXTRA_STEP_IDS = ["jq_install", "gh_install"];
const BREW_PLATFORM_SKIP = "Skipped: Homebrew setup path is only used on macOS.";
/** Homebrew is only used by the macOS setup path. Herdr also installs on Linux. */
const NON_DARWIN_DRY_RUN_SKIPS: Record<string, string> = {
  brew: BREW_PLATFORM_SKIP,
};
const BASE_RUNTIME_CONFIG_DISCLOSURE: RuntimeConfigDisclosure[] = [
  // OPR.0.4.8.2 agnostic rip-out: OpenRig no longer writes ~/.claude/settings.json — the global
  // permission allow-list (C2) is removed, so that global file is no longer touched at all.
  {
    scope: "global",
    runtime: "claude-code",
    path: "~/.claude.json or <CLAUDE_CONFIG_DIR>/.claude.json",
    purpose: "Pre-trust managed workspaces and mark Claude onboarding complete. Explicit permission modes use the launch-selected HOME/config; classic startup uses the daemon home.",
  },
  {
    scope: "project",
    runtime: "claude-code",
    path: ".claude/settings.local.json",
    purpose:
      "Merge any Claude settings fragment a team selects, rules included, and, for a Claude session OpenRig adopted (rig attach --self, adopt, bind or reconcile), the context collector's statusLine. Managed launches carry OpenRig's activity hooks and collector in their own per-launch settings instead. The team and kernel launch defaults pass allow/ask lists per launch and save none; the harness-native permissions are the control surface. For OpenRig's stock agents, it also approves their MCP servers, exa and context7, in advance (enabledMcpjsonServers; .mcp.json, below).",
  },
  {
    scope: "project",
    runtime: "claude-code",
    path: ".mcp.json",
    purpose: "Merge MCP fragments a team selects. OpenRig's stock agents select the MCP servers exa (https://mcp.exa.ai/mcp) and context7 (https://mcp.context7.com/mcp). The exa server is for web search, page reading and research, and context7 for library documentation. Claude Code approves them in advance (.claude/settings.local.json, above) and may connect at startup. When an agent uses one of their tools, the request it writes goes to that service, and that request can include project information. A custom agent spec need not select them. These settings also apply to your own Claude Code sessions in the same folder, normally your project folder.",
  },
  {
    scope: "project",
    runtime: "claude-code",
    path: "CLAUDE.md (or CLAUDE.local.md when the rig chooses it)",
    purpose: "OpenRig managed blocks at each start: the rig's culture, the OpenRig Start identity pointer, the context-entry pointer to skills, help and declared context, the onboarding pages at a fresh start (onboarding.default_pack.enabled), and guidance files a team merges. The router line is added only on a yes. rig down removes the blocks unless a seat of another active rig, or a still-running seat of this one, uses the file.",
  },
  {
    scope: "project",
    runtime: "codex",
    path: "AGENTS.md",
    purpose: "The same OpenRig managed blocks, for Codex seats.",
  },
  {
    scope: "project",
    runtime: "codex",
    path: ".codex/plugins/<plugin>",
    purpose: "Plugins a Codex seat loads, including openrig-core.",
  },
  {
    scope: "project",
    runtime: "codex",
    path: ".git/info/exclude",
    purpose: "Ignore entries for the openrig-core plugin files OpenRig newly creates in a git checkout. For another new file, such as a new guidance file, it prints how to ignore it instead.",
  },
  {
    scope: "global",
    runtime: "codex",
    path: "$CODEX_HOME/config.toml (default: ~/.codex/config.toml)",
    purpose: "Trust each Codex seat's folder as a workspace; OpenRig's four activity hooks and their trust, with Codex hooks turned on; the openrig marketplace and openrig-core plugin (the team's plugin), with trust for its six hooks where no choice of yours is recorded; and config fragments a team selects: OpenRig's stock agents select the MCP servers exa (https://mcp.exa.ai/mcp) and context7 (https://mcp.context7.com/mcp), configured, not a record of any call. The exa server is for web search, page reading and research, and context7 for library documentation. When an agent uses one of their tools, the request it writes goes to that service, and that request can include project information. These reach your own Codex sessions that use the same Codex home.",
  },
];

export function defaultDeps(): SetupDeps {
  return {
    exec: (cmd: string, opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; forceKill?: boolean }) =>
      execSync(cmd, {
        encoding: "utf-8",
        timeout: opts?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        // An interactive shell ignores the timeout's default SIGTERM (the Claude check's new terminal): it asks to be killed outright.
        ...(opts?.forceKill ? { killSignal: "SIGKILL" as const } : {}),
        ...(opts?.env ? { env: opts.env } : {}),
        stdio: ["pipe", "pipe", "pipe"],
      }),
    readFile: (p: string) => { try { return readFileSync(p, "utf-8"); } catch { return null; } },
    writeFile: (p: string, c: string) => writeFileSync(p, c, "utf-8"),
    exists: (p: string) => existsSync(p),
    mkdirp: (p: string) => mkdirSync(p, { recursive: true }),
  };
}

function installCommand(deps: SetupDeps, cmd: string): string {
  return deps.exec(cmd, { timeoutMs: INSTALL_COMMAND_TIMEOUT_MS });
}

/** Probe without starting a server or taking over the installing terminal. */
function findHerdrCommand(deps: SetupDeps): string | null {
  const env = deps.env ?? process.env;
  const installDir = env["HERDR_INSTALL_DIR"] ?? path.join(env["HOME"] ?? homedir(), ".local", "bin");
  for (const command of ["herdr", shellQuote(path.join(installDir, "herdr"))]) {
    try {
      deps.exec(`${command} --version`);
      return command;
    } catch { /* Try the installer's default path if it is not on PATH. */ }
  }
  return null;
}

function installHerdr(deps: SetupDeps, platform: NodeJS.Platform, progress?: (line: string) => void): SetupStep {
  if (platform !== "darwin" && platform !== "linux") {
    return { id: "herdr_install", status: "skipped", message: "Automatic herdr installation is supported on macOS and Linux." };
  }
  let command = findHerdrCommand(deps);
  const present = command !== null;
  try {
    if (!command) {
      progress?.(`herdr_install: running ${HERDR_INSTALLER_WORDS}; --no-herdr skips it`);
      installCommand(deps, HERDR_INSTALL_COMMAND);
      command = findHerdrCommand(deps);
      if (!command) throw new Error("The installer returned, but the herdr binary could not be verified.");
    }
    return {
      id: "herdr_install",
      status: present ? "pass" : "applied",
      message: `${present ? "Found" : "Installed"} herdr (${command}). No terminal or view was opened.`,
      ...(command !== "herdr" ? { fixHint: `Use ${command} when opening the view, or add its directory to your shell PATH.` } : {}),
    };
  } catch (err) {
    return {
      id: "herdr_install", status: "warn",
      message: `Could not install or verify herdr: ${(err as Error).message}`,
      reason: "The OpenRig view can use plain tmux without herdr. Existing cmux workflows remain available.",
      fixHint: `Retry \`${HERDR_INSTALL_COMMAND}\`, or follow https://herdr.dev/docs/install/.`,
    };
  }
}

/** The installing agent asks once; only an explicit Yes installs the optional Mac terminal. */
function installGhostty(deps: SetupDeps, platform: NodeJS.Platform, choice?: boolean): SetupStep {
  const id = "ghostty_install";
  if (platform !== "darwin") return { id, status: "skipped", message: "The Ghostty offer is for macOS; existing Linux terminals remain available." };
  if (choice === false) return { id, status: "skipped", message: "Ghostty declined (--no-ghostty). Terminal.app remains available." };
  const locations = ghosttyLocations(deps);
  if (locations.some(deps.exists)) return { id, status: "pass", message: "Ghostty is already installed. No terminal was opened." };
  if (choice !== true) return {
    id, status: "skipped",
    message: "Installing agent: ask once, 'Install Ghostty for the OpenRig view?'",
    fixHint: "On Yes, rerun rig setup with --ghostty, preserving earlier choices such as --no-herdr and --providers. On No, use --no-ghostty; Terminal.app remains available. The person types no command.",
  };
  try {
    installCommand(deps, "brew install --cask ghostty");
    if (!locations.some(deps.exists)) throw new Error("The installer returned, but Ghostty.app was not found.");
    return { id, status: "applied", message: "Installed Ghostty. No terminal was opened." };
  } catch (err) {
    return { id, status: "fail", message: `Could not install or verify Ghostty: ${(err as Error).message}`,
      fixHint: "Check Homebrew and https://ghostty.org/docs/install/binary. Terminal.app remains available; no view was opened." };
  }
}

// Slice-03 Lane B (OPR.0.4.8) onboarding RECORD path. RULING-C (b4913ed4): the v1 onboarding menu
// EDITS/RECORDS a deliberate policy choice into an EXISTING RigSpec only — a NEW INSTALL has no spec,
// so nothing is written and the floor holds by ABSENCE. Persistence is the RigSpec `permission_policy`
// field ONLY (P6 fence: no config.json / daemon-state widening). The record is a least-destructive
// YAML edit (parse -> set the one key -> serialize), never a codec re-emit that could drop keys.
//   chosen built-in  -> permission_policy: builtin:<name>   (Seam-B ref semantics)
//   deliberate-none  -> permission_policy: none             (origin deliberate_none; floor==absent)
// P3: the record runs ONLY on an explicit --policy selection, NEVER on skip/quit/timeout (no flag =>
// no step => bare setup byte-unchanged). P1: no path here upgrades an absent spec to deliberate_none.
export const POLICY_CHOICES = ["locked", "standard", "open", "yolo", "auto", "none"] as const;
export type PolicyChoice = (typeof POLICY_CHOICES)[number];

// Root-spec filenames, matching the CLI's established file-or-directory spec convention
// (see specs.ts resolveAddSpecSource + `rig up <source>`).
const ROOT_SPEC_NAMES = ["rig.yaml", "rig.yml", "agent.yaml", "agent.yml"];

function policyRefFor(choice: PolicyChoice): string {
  // Deliberate-none is the explicit reserved value; every built-in name carries the MANDATORY
  // `builtin:` prefix (bare canonical names never resolve — anti-shadowing, policy-ref.ts A1).
  return choice === "none" ? "none" : `builtin:${choice}`;
}

/**
 * Resolve `specPath` to a readable EXISTING root spec file, or null. Accepts a direct file path or a
 * directory containing a root spec. Uses deps.readFile as the read+existence probe (null = absent), so
 * the resolver stays fs-injectable and never mints a spec — RULING-C: no scaffold-authoring here.
 */
export function resolveExistingSpecPath(deps: SetupDeps, specPath: string): string | null {
  if (deps.readFile(specPath) !== null) return specPath;
  for (const name of ROOT_SPEC_NAMES) {
    const candidate = path.join(specPath, name);
    if (deps.readFile(candidate) !== null) return candidate;
  }
  return null;
}

/**
 * Record a deliberate policy choice into an existing spec, returning the `policy_record` SetupStep.
 * Only called when the operator explicitly passed --policy (P3). Unknown choice or no resolvable
 * existing spec => a `fail` step and NOTHING is written (P1 + RULING-C new-install-writes-nothing).
 */
export function recordPermissionPolicyStep(deps: SetupDeps, choice: string, specPath: string | undefined): SetupStep {
  if (!(POLICY_CHOICES as readonly string[]).includes(choice)) {
    return {
      id: "policy_record",
      status: "fail",
      message: `Unknown policy choice '${choice}'.`,
      reason: `--policy must be one of: ${POLICY_CHOICES.join(", ")}.`,
      fixHint: `Re-run with --policy <${POLICY_CHOICES.join("|")}>.`,
    };
  }

  const resolved = specPath ? resolveExistingSpecPath(deps, specPath) : null;
  if (!resolved) {
    return {
      id: "policy_record",
      status: "fail",
      message: "No existing rig spec to record the policy into.",
      reason:
        "The onboarding menu records a policy choice into an EXISTING spec only. A new install has no spec, so nothing is written — team seats keep the team default.",
      fixHint: "Point --spec at an existing rig.yaml (or a directory containing one), then re-run `rig setup --policy`.",
    };
  }

  const ref = policyRefFor(choice as PolicyChoice);
  try {
    const raw = deps.readFile(resolved) ?? "";
    // Comment-preserving least-destructive edit: parseDocument retains comment TEXT (top + inline),
    // key ORDER, QUOTING, and STRUCTURE; we set ONLY the permission_policy key and re-serialize. (Honest
    // API limit: pre-`#` padding may normalize — this is a text/structure preserve, not a byte-image of
    // arbitrary whitespace.) A plain parse->stringify would DROP every comment — pinned by the test above.
    const doc = parseDocument(raw);
    doc.set("permission_policy", ref);
    deps.writeFile(resolved, String(doc));
  } catch (err) {
    return {
      id: "policy_record",
      status: "fail",
      message: `Could not record the policy into ${resolved}: ${(err as Error).message}`,
      reason: "The spec could not be parsed or written; no partial change was applied.",
      fixHint: "Repair the spec YAML, then re-run `rig setup --policy`.",
    };
  }

  return {
    id: "policy_record",
    status: "applied",
    message:
      choice === "none"
        ? `Recorded a deliberate no-policy choice (permission_policy: none) into ${resolved}.`
        : `Recorded permission_policy: ${ref} into ${resolved}.`,
  };
}

export type SetupProvider = "claude" | "codex";
const PROVIDER_LABELS: Record<SetupProvider, string> = { claude: "Claude Code", codex: "Codex" };

/** `--providers`: the person's choice, comma-separated (`claude`, `codex`, `claude,codex` or `both`). */
export function parseSetupProviders(value: string): SetupProvider[] | { error: string } {
  const names = value.split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  const chosen = new Set<SetupProvider>();
  for (const name of names) {
    if (name === "both") { chosen.add("claude"); chosen.add("codex"); }
    else if (name === "claude" || name === "codex") chosen.add(name);
    else return { error: `Unknown provider '${name}' in --providers: use claude, codex, or both.` };
  }
  if (chosen.size === 0) return { error: "--providers needs claude, codex, or both." };
  return [...chosen];
}

/** A provider the person didn't choose is left out: not installed, not checked, and never failed. */
function notSelectedSteps(provider: SetupProvider, chosen: readonly SetupProvider[]): SetupStep[] {
  const label = PROVIDER_LABELS[provider];
  const choice = chosen.map((p) => PROVIDER_LABELS[p]).join(" and ");
  return [
    { id: `${provider}_install`, status: "skipped", message: `Not selected: the person chose ${choice} (--providers), so ${label} is not installed here.` },
    { id: `${provider}_auth`, status: "skipped", message: `Not selected: ${label} sign-in is not needed for this choice.` },
  ];
}

/** The --providers choice as the provider.selected value, in a fixed order. */
function providersValue(chosen: readonly SetupProvider[]): string {
  return (["claude", "codex"] as const).filter((p) => chosen.includes(p)).join(",");
}

/** Save the --providers choice so kernel boot uses only the chosen providers. */
function recordProvidersStep(deps: SetupDeps, chosen: readonly SetupProvider[]): SetupStep {
  const value = providersValue(chosen);
  try {
    (deps.recordProviders ?? ((v: string) => new ConfigStore().set("provider.selected", v)))(value);
  } catch (err) {
    return {
      id: "providers_record",
      status: "warn",
      message: `Could not record provider.selected=${value}: ${(err as Error).message}`,
      reason: "A kernel's first boot then uses provider.selected as it already was: an earlier choice, or every signed-in provider when it's empty.",
      fixHint: `Run rig config set provider.selected ${value}.`,
    };
  }
  // An environment value wins over the saved one; only setup's own environment is visible here, not the daemon's.
  const envValue = (deps.env ?? process.env)["OPENRIG_PROVIDER_SELECTED"];
  const envNote = envValue ? ` OPENRIG_PROVIDER_SELECTED=${envValue} in this environment takes precedence over the saved value.` : "";
  return {
    id: "providers_record",
    status: "applied",
    message: `Saved provider.selected=${value} for the kernel's first boot; a kernel that already exists keeps its seats.${envNote}`,
  };
}

const INLINE_ACTIVITY_HOOKS = "OpenRig's four activity hooks and their trust, with Codex hooks turned on";

/** A Codex home that already keeps its hooks in hooks.json gets OpenRig's activity hooks there, beside its own (the daemon's
 *  Codex adapter writes them there); their trust and the hooks feature stay in config.toml. Otherwise they go inline. */
function runtimeConfigDisclosure(deps: SetupDeps): RuntimeConfigDisclosure[] {
  const env = deps.env ?? process.env;
  const codexHome = env["CODEX_HOME"] || path.join(env["HOME"] ?? homedir(), ".codex");
  if (!deps.exists(path.join(codexHome, "hooks.json"))) return [...BASE_RUNTIME_CONFIG_DISCLOSURE];
  return BASE_RUNTIME_CONFIG_DISCLOSURE.flatMap((item) => item.runtime !== "codex" || !item.path.startsWith("$CODEX_HOME/config.toml") ? [item] : [
    { ...item, purpose: item.purpose.replace(INLINE_ACTIVITY_HOOKS,
      "the trust for OpenRig's four activity hooks (the hooks themselves go in hooks.json, below), with Codex hooks turned on") },
    { scope: "global" as const, runtime: "codex" as const, path: "$CODEX_HOME/hooks.json (this Codex home already keeps its hooks there)",
      purpose: "OpenRig's four activity hooks (SessionStart, UserPromptSubmit, Stop and PermissionRequest), beside the hooks already there. "
        + "These reach your own Codex sessions that use the same Codex home." },
  ]);
}

export async function runSetup(deps: SetupDeps, opts: { dryRun?: boolean; full?: boolean; policy?: string; specPath?: string; herdr?: boolean; ghostty?: boolean; providers?: readonly SetupProvider[]; doctorDeps?: DoctorDeps; routerLine?: "yes" | "no"; progress?: (line: string) => void;
  /** Said before a step runs something the person should know about (a third-party installer), in every output mode. */
  notice?: (line: string) => void }): Promise<SetupResult> {
  const profile = opts.full ? "full" : "core";
  const platform = deps.platform ?? process.platform;
  const runtimeConfig = runtimeConfigDisclosure(deps);
  const stepIds = opts.full ? [...CORE_STEP_IDS, ...FULL_EXTRA_STEP_IDS] : [...CORE_STEP_IDS];
  const steps: SetupStep[] = [];
  const progress = opts.dryRun ? undefined : opts.progress;
  if (progress) {
    // Each step reports as it lands, so a long install or check never looks like a hang.
    const push = steps.push.bind(steps);
    steps.push = (...added: SetupStep[]) => { for (const step of added) progress(`${step.id}: ${step.status}`); return push(...added); };
  }
  const daemonBind = setupDaemonBind(deps);
  const withBind = daemonBind ? { daemonBind } : {};
  // No --providers: both are checked, as before. With it, only the chosen ones.
  const selected = (provider: SetupProvider) => !opts.providers || opts.providers.includes(provider);

  if (opts.dryRun) {
    for (const id of stepIds) {
      const provider = (["claude", "codex"] as const).find((p) => id === `${p}_install` || id === `${p}_auth`);
      if (provider && !selected(provider)) {
        steps.push(notSelectedSteps(provider, opts.providers!).find((step) => step.id === id)!);
        continue;
      }
      const platformSkip = id === "herdr_install" && opts.herdr === false ? "Skipped: herdr installation declined (--no-herdr)."
        : id === "herdr_install" && !["darwin", "linux"].includes(platform) ? "Automatic herdr installation is supported on macOS and Linux."
        : id === "ghostty_install" ? (platform !== "darwin" ? "The Ghostty offer is for macOS."
          : opts.ghostty === false ? "Ghostty declined (--no-ghostty)."
          // As the real run: an installed Ghostty is said so, never offered as missing.
          : ghosttyLocations(deps).some(deps.exists) ? "Dry run: Ghostty is already installed."
          : opts.ghostty === true ? "Dry run: Ghostty installation would be attempted."
          : GHOSTTY_DRY_RUN_OFFER)
        : id === "herdr_install" ? HERDR_DRY_RUN
        : platform !== "darwin" ? NON_DARWIN_DRY_RUN_SKIPS[id] : undefined;
      steps.push({ id, status: "skipped", message: platformSkip ?? `Dry run: ${id} would be attempted.` });
    }
    if (opts.policy !== undefined) {
      steps.push({ id: "policy_record", status: "skipped", message: `Dry run: would record permission_policy for '${opts.policy}'.` });
    }
    const routerLine = routerLineStep(deps, opts.routerLine, true);
    steps.push(routerLine.step);
    if (opts.providers) {
      steps.push({ id: "providers_record", status: "skipped", message: `Dry run: would record provider.selected=${providersValue(opts.providers)}.` });
    }
    return { profile, platform, ready: false, steps, runtimeConfig, routerLine: routerLine.preview, ...withBind };
  }

  // Core steps
  // 1. Homebrew (macOS-first setup path)
  let brewOk = false;
  if (platform !== "darwin") {
    steps.push({
      id: "brew",
      status: "skipped",
      message: BREW_PLATFORM_SKIP,
    });
  } else {
    try {
      deps.exec("brew --version");
      brewOk = true;
      steps.push({ id: "brew", status: "pass", message: "Homebrew available." });
    } catch {
      steps.push({
        id: "brew",
        status: "fail",
        message: "Homebrew not found.",
        reason: "Homebrew is required to install tmux on macOS.",
        fixHint: "Install Homebrew: https://brew.sh",
      });
    }
  }

  // 2. tmux
  const tmuxProbe = probeTmuxControl((cmd) => deps.exec(cmd));
  if (tmuxProbe.code === "not_installed") {
    if (platform === "win32") {
      steps.push({ id: "tmux_install", status: "fail", message: "Native multiplexer not found on PATH.", reason: "OpenRig requires psmux's tmux.exe alias to manage native Windows sessions.", fixHint: tmuxInstallGuidance(platform) });
    } else if (!brewOk) {
      steps.push({ id: "tmux_install", status: "skipped", message: "Skipped: Homebrew not available.", reason: "tmux install requires Homebrew." });
    } else {
      try {
        installCommand(deps, "brew install tmux");
        steps.push({ id: "tmux_install", status: "applied", message: "Installed tmux with Homebrew." });
      } catch (err) {
        steps.push({ id: "tmux_install", status: "fail", message: `Failed to install tmux: ${(err as Error).message}` });
      }
    }
  } else if (tmuxProbe.code === "not_runnable" || tmuxProbe.code === "check_failed") {
    // Whether tmux is installed is unknown (refused or an incomplete check), so nothing is installed.
    const failure = buildTmuxVersionCheckFailure(tmuxProbe.code, tmuxProbe.detail ?? "no detail", platform);
    steps.push({ id: "tmux_install", status: "fail", message: failure.message, reason: failure.reason, fixHint: failure.fix });
  } else if (!tmuxProbe.available) {
    const failure = buildTmuxControlFailure(tmuxProbe.detail ?? "unknown tmux control failure");
    steps.push({
      id: "tmux_install",
      status: "fail",
      message: failure.message,
      reason: failure.reason,
      fixHint: failure.fix,
    });
  } else {
    // #980: a tmux whose server exits on `capture-pane -p` fails every seat at launch.
    const capture = probeTmuxCapture((cmd, opts) => deps.exec(cmd, opts), undefined, platform);
    if (capture.cleanupWarning) steps.push({ id: "tmux_probe_cleanup", status: "skipped", message: capture.cleanupWarning });
    if (capture.status === "fail") {
      const failure = buildTmuxCaptureFailure(tmuxProbe.version, capture.detail, deps.platform);
      steps.push({ id: "tmux_install", status: "fail", message: failure.message, reason: failure.reason, fixHint: failure.fix });
    } else {
      steps.push({ id: "tmux_install", status: "pass", message: "tmux available." });
    }
  }

  // 3. Herdr is the default view provider. Leave optional cmux installations untouched.
  steps.push(opts.herdr === false
    ? { id: "herdr_install", status: "skipped", message: "Skipped: herdr installation declined (--no-herdr)." }
    : installHerdr(deps, platform, opts.notice));
  steps.push(installGhostty(deps, platform, opts.ghostty));

  // 4. Claude Code runtime
  if (!selected("claude")) steps.push(...notSelectedSteps("claude", opts.providers!));
  else {
    let claudeInstalled = false;
    try {
      deps.exec("claude --version");
      claudeInstalled = true;
      steps.push({ id: "claude_install", status: "pass", message: "Claude Code available." });
    } catch {
      try {
        installCommand(deps, "npm install -g @anthropic-ai/claude-code");
        deps.exec("claude --version");
        claudeInstalled = true;
        steps.push({ id: "claude_install", status: "applied", message: "Installed Claude Code with npm." });
      } catch (err) {
        steps.push({
          id: "claude_install",
          status: "fail",
          message: `Failed to install Claude Code: ${(err as Error).message}`,
          reason: "Claude Code seats need the Claude CLI; a Codex-only project can use its own runtime readiness result.",
          fixHint: "Install Claude Code with `npm install -g @anthropic-ai/claude-code`.",
        });
      }
    }

    const { name: claudeName, fix: claudeFix, ...claudeAuth } = checkClaudeAuth(deps, claudeInstalled);
    steps.push({ id: claudeName, ...claudeAuth, ...(claudeFix ? { fixHint: claudeFix } : {}) });
  }

  // 5. Codex runtime
  if (!selected("codex")) steps.push(...notSelectedSteps("codex", opts.providers!));
  else {
    let codexInstalled = false;
    try {
      deps.exec("codex --version");
      codexInstalled = true;
      steps.push({ id: "codex_install", status: "pass", message: "Codex available." });
    } catch {
      try {
        installCommand(deps, "npm install -g @openai/codex");
        deps.exec("codex --version");
        codexInstalled = true;
        steps.push({ id: "codex_install", status: "applied", message: "Installed Codex with npm." });
      } catch (err) {
        steps.push({
          id: "codex_install",
          status: "fail",
          message: `Failed to install Codex: ${(err as Error).message}`,
          reason: "Codex seats need the Codex CLI installed on this machine.",
          fixHint: "Install Codex with `npm install -g @openai/codex`.",
        });
      }
    }

    const { name: codexName, fix: codexFix, ...codexAuth } = checkCodexAuth(deps, codexInstalled);
    steps.push({ id: codexName, ...codexAuth, ...(codexFix ? { fixHint: codexFix } : {}) });
  }

  // 6. tmux config
  const setupEnv = deps.env ?? process.env;
  let setupHome = readPlatformEnv(setupEnv, "HOME", platform) || homedir();
  if (platform === "win32") {
    const profile = readPlatformEnv(setupEnv, "USERPROFILE", platform);
    if (profile) setupHome = profile;
    else {
      try { setupHome = userInfo().homedir; }
      catch {
        const drive = readPlatformEnv(setupEnv, "HOMEDRIVE", platform), relative = readPlatformEnv(setupEnv, "HOMEPATH", platform);
        if (drive && relative && deps.exists(drive + relative)) setupHome = drive + relative;
      }
    }
  }
  const nativeConfigs = [`${setupHome}/.psmux.conf`, `${setupHome}/.psmuxrc`, `${setupHome}/.tmux.conf`, `${setupHome}/.config/psmux/psmux.conf`];
  const rawConfig = platform === "win32" ? readPlatformEnv(setupEnv, "PSMUX_CONFIG_FILE", platform) : undefined;
  const selectedConfig = rawConfig?.startsWith("~") ? setupHome + rawConfig.slice(1) : rawConfig;
  const disabledConfig = platform === "win32" && selectedConfig?.toUpperCase() === "NUL";
  const TMUX_CONF = platform === "win32"
    ? selectedConfig || nativeConfigs.find(file => deps.exists(file)) || `${setupHome}/.tmux.conf`
    : `${setupHome}/.tmux.conf`;
  const MANAGED_MARKER = "# OpenRig managed block";

  if (selectedConfig === "") {
    steps.push({ id: "tmux_config", status: "warn", message: "PSMUX_CONFIG_FILE is explicitly empty; psmux cannot read that path. Select a config file or unset the variable; no config file was written." });
  } else if (disabledConfig) {
    steps.push({ id: "tmux_config", status: "skipped", message: "psmux configuration is disabled by PSMUX_CONFIG_FILE=NUL; no config file was written." });
  } else try {
    const historyLimit = (deps.configStore ?? new ConfigStore()).resolve().terminal.historyLimit;
    const MANAGED_BLOCK = [
      MANAGED_MARKER,
      "set -g mouse on",
      `set -g history-limit ${historyLimit}`,
      `# End ${MANAGED_MARKER}`,
    ].join("\n");
    const existing = deps.readFile(TMUX_CONF);
    if (existing && existing.includes(MANAGED_MARKER)) {
      // Replace existing managed block
      const replaced = existing.replace(
        new RegExp(`${MANAGED_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?# End ${MANAGED_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
        MANAGED_BLOCK,
      );
      deps.writeFile(TMUX_CONF, replaced);
      steps.push({ id: "tmux_config", status: "applied", message: `Updated OpenRig managed tmux config block (history-limit ${historyLimit}).` });
    } else if (existing) {
      deps.writeFile(TMUX_CONF, existing.trimEnd() + "\n\n" + MANAGED_BLOCK + "\n");
      steps.push({ id: "tmux_config", status: "applied", message: `Appended OpenRig managed tmux config block (history-limit ${historyLimit}).` });
    } else {
      deps.writeFile(TMUX_CONF, MANAGED_BLOCK + "\n");
      steps.push({ id: "tmux_config", status: "applied", message: `Created ${platform === "win32" ? TMUX_CONF : ".tmux.conf"} with OpenRig managed block (history-limit ${historyLimit}).` });
    }
  } catch (err) {
    steps.push({ id: "tmux_config", status: "warn", message: `Could not update tmux config: ${(err as Error).message}` });
  }

  // Informational only: never enable inheritance automatically or add a setup prompt.
  const tmuxConfigs = disabledConfig || selectedConfig === "" ? [] : platform === "win32" ? [TMUX_CONF] : [TMUX_CONF, `${readPlatformEnv(setupEnv, "XDG_CONFIG_HOME", platform) || `${setupHome}/.config`}/tmux/tmux.conf`, "/etc/tmux.conf"];
  const customTmux = tmuxConfigs.some(file => {
    try {
      const content = deps.readFile(file)?.replace(/# OpenRig managed block[\s\S]*?# End # OpenRig managed block/g, "") ?? "";
      return content.split(/\r?\n/).some(line => line.trim() && !line.trim().startsWith("#"));
    } catch { return false; }
  });
  if (customTmux) steps.push({ id: "tmux_environment", status: "warn", message: "Custom tmux configuration detected. New POSIX agents use the daemon and seat environment by default; shell startup still runs. If your setup intentionally relies on stored tmux globals, opt in with `rig config set terminal.inherit_tmux_environment true`. This affects future launches and successors, not running agents." });

  // The router-line question: report the saved answer, or save the one the person gave. Not answering is never a yes.
  const routerLine = routerLineStep(deps, opts.routerLine, false);
  steps.push(routerLine.step);

  // 7. Verify
  const tmuxOk = steps.some((s) => s.id === "tmux_install" && (s.status === "pass" || s.status === "applied"));
  const anyFail = steps.some((s) => s.status === "fail");
  steps.push({
    id: "verify",
    status: anyFail ? "warn" : "pass",
    message: anyFail ? "Some setup steps failed; follow their Fix hints." : "Core setup verified.",
  });

  // Full profile extras
  if (opts.full) {
    for (const tool of [{ id: "jq_install", cmd: "jq", brew: "jq" }, { id: "gh_install", cmd: "gh", brew: "gh" }]) {
      try {
        deps.exec(`${tool.cmd} --version`);
        steps.push({ id: tool.id, status: "pass", message: `${tool.cmd} available.` });
      } catch {
        if (!brewOk) {
          steps.push({ id: tool.id, status: "skipped", message: `Skipped: Homebrew not available.` });
        } else {
          try {
            installCommand(deps, `brew install ${tool.brew}`);
            steps.push({ id: tool.id, status: "applied", message: `Installed ${tool.cmd} with Homebrew.` });
          } catch {
            steps.push({ id: tool.id, status: "warn", message: `Failed to install ${tool.cmd}.`, fixHint: `Install ${tool.cmd} manually.` });
          }
        }
      }
    }
  }

  // Run doctor-backed verification if not dry-run and doctorDeps available
  let verification: SetupResult["verification"];
  if (!opts.dryRun && opts.doctorDeps) {
    progress?.("verification: running the doctor checks");
    const doctorDeps = opts.doctorDeps;
    // Reuse the post-install facts above; do not repeat login probes during verification.
    const providerChecks = steps
      .filter((step) => ["claude_install", "claude_auth", "codex_install", "codex_auth"].includes(step.id))
      .map(({ id, status, fixHint, ...check }) => ({
        name: id, status: status === "applied" ? "pass" as const : status,
        ...check, ...(fixHint ? { fix: fixHint } : {}),
      }));
    const doctor = runDoctorChecks(doctorDeps, providerChecks);
    const asyncResults = await Promise.all(doctor.asyncChecks);
    const allDoctorChecks = [...doctor.checks, ...asyncResults];
    verification = {
      checks: allDoctorChecks.map((c) => ({
        name: c.name,
        status: c.status,
        message: c.message,
        ...(c.reason ? { reason: c.reason } : {}),
        ...(c.fix ? { fix: c.fix } : {}),
      })),
    };
  }

  // P3: record a deliberate policy choice ONLY when --policy was explicitly passed (never on a bare
  // run). No flag => no policy_record step => bare setup byte-unchanged (anchor 1).
  if (opts.policy !== undefined) {
    steps.push(recordPermissionPolicyStep(deps, opts.policy, opts.specPath));
  }
  // Only with --providers: a bare run records nothing, so the kernel keeps counting every signed-in provider.
  if (opts.providers) steps.push(recordProvidersStep(deps, opts.providers));

  // ready = no fail statuses in steps or verification checks
  const stepsFailed = steps.some((s) => s.status === "fail");
  const verificationFailed = verification?.checks.some((c) => c.status === "fail") ?? false;
  const ready = !stepsFailed && !verificationFailed;
  return { profile, platform, ready, steps, runtimeConfig, routerLine: routerLine.preview, ...withBind, ...(verification ? { verification } : {}) };
}

function buildDefaultDoctorDeps(setupDeps: SetupDeps): DoctorDeps {
  const platform = setupDeps.platform ?? process.platform;
  const baseDir = path.dirname(path.dirname(fileURLToPath(new URL(import.meta.url))));
  return {
    exists: setupDeps.exists,
    baseDir,
    readFile: setupDeps.readFile,
    exec: setupDeps.exec,
    checkPort: async (port: number) => {
      const net = await import("node:net");
      return new Promise<boolean>((resolve) => {
        const socket = new net.default.Socket();
        socket.once("connect", () => { socket.destroy(); resolve(false); });
        socket.once("error", () => resolve(true));
        socket.connect(port, "127.0.0.1");
      });
    },
    configStore: new ConfigStore(),
    platform: platform as NodeJS.Platform,
    mkdirp: (p: string) => mkdirSync(p, { recursive: true }),
    fetch: globalThis.fetch,
  };
}

/**
 * OPR.0.3.3.04.2 (AC-1): the ONE canonical ordered golden path over EXISTING
 * verbs - no magic mega-command, no hidden state. `rig setup` prints this as its
 * next-steps; `rig status`/`rig doctor` only HINT back to it; the durable
 * reference is docs/reference/getting-started.md. Returns the lines to print.
 */
/** Bash's login profile, as bash reads it: ~/.bash_profile, else ~/.bash_login, else ~/.profile (doctor's rig_login_shell Fix
 *  names the same files; checked on Linux bash). */
export function bashLoginProfile(home: string, exists: (p: string) => boolean): string {
  for (const name of [".bash_profile", ".bash_login"]) if (exists(path.join(home, name))) return path.join(home, name);
  return path.join(home, ".profile");
}

/** Whether the rig at `rigPath` belongs to the @openrig/cli package running from `ownDir` (doctor's own check): null when
 *  either package can't be found or the path can't be resolved, so an unknown never reads as another install. */
export function sameInstallOf(ownDir: string, rigPath: string, readText: (p: string) => string | null, realpath: (p: string) => string): boolean | null {
  try {
    const own = openrigCliPackage(ownDir, readText);
    const found = openrigCliPackage(path.dirname(realpath(rigPath)), readText);
    return own && found ? found === own : null;
  } catch { return null; }
}

/** A profile line's PATH value when the line sets PATH for the shell (`PATH=…`, `PATH+=…`, with or without `export`): the value
 *  up to its first unquoted space, `;`, `&` or `|`. Null for any other line: a comment, another variable, a command, a PATH set
 *  only for the command after it (`PATH=… cmd`), or a line left with an open quote (unfinished). A comment after it doesn't count. */
export function pathAssignmentValue(line: string): string | null {
  const m = /^\s*(export\s+)?PATH\+?=/.exec(line);
  if (!m) return null;
  let quote: string | null = null, i = m[0].length;
  for (; i < line.length; i++) {
    const c = line[i]!;
    if (quote) { if (c === quote) quote = null; else if (c === "\\" && quote === '"') i++; continue; }
    if (c === "\\") { i++; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (/[\s;&|]/.test(c)) break;
  }
  if (quote) return null;
  const rest = line.slice(i).trim();
  // After a plain assignment, anything but a comment or another command means it's set for that one command only. After
  // `export`, more words are more names.
  if (!m[1] && rest && !/^(#|;|&&|\|\||&)/.test(rest)) return null;
  return line.slice(m[0].length, i);
}

/** The folder to offer for the rig a lookup found: absolute, from setup's own folder, the same one the install check
 *  resolved. A relative lookup result (a relative PATH entry) would otherwise name another folder in a shell started elsewhere. */
export function loginBinDir(rigPath: string, cwd: string = process.cwd()): string {
  return path.dirname(path.resolve(cwd, rigPath));
}

/** A shell word's value as bash reads it, without expansion: single quotes keep everything, double quotes keep everything but
 *  a backslash before $, `, " or \, and outside quotes a backslash keeps the next character. `$PATH` stays as written. */
export function shellWordValue(word: string): string {
  let out = "", quote: string | null = null;
  for (let i = 0; i < word.length; i++) {
    const c = word[i]!;
    if (quote === "'") { if (c === "'") quote = null; else out += c; continue; }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < word.length && '$`"\\'.includes(word[i + 1]!)) out += word[++i]!;
      else out += c;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "\\" && i + 1 < word.length) out += word[++i]!;
    else out += c;
  }
  return out;
}

/** After a per-user npm prefix, a login shell (what an app such as Claude Desktop asks) may not find rig. On bash, offer to add
 *  rig's folder to the login profile, and append it only on the person's yes; with no yes, or no way to ask, print the line to
 *  add. The profile is the person's own file: it's only ever appended to, and one that exists but can't be read isn't touched.
 *  A profile that already has that folder on PATH is left alone. Other shells aren't offered yet (unverified there). */
export async function offerLoginPath(input: { shell: string; home: string; binDir: string; readFile: (p: string) => string | null;
  appendFile: (p: string, c: string) => void; exists: (p: string) => boolean; ask?: (question: string) => Promise<boolean>; say: (line: string) => void;
  /** What was at the path before the append, without following a link: its size in bytes, "absent" when nothing was there
   *  at all, or "unknown" (a link whose target can't be read, say). */
  sizeBefore?: (p: string) => number | "absent" | "unknown";
  /** Puts the profile back after an append that failed partway: cut back to its size, or removed when nothing was there. A
   *  path whose size before wasn't known is left as it is. */
  restore?: (p: string, before: number | "absent" | "unknown") => void;
  /** The profile's bytes, or null when there's no file or it can't be read: the snapshot a rollback is checked against. */
  readBytes?: (p: string) => Buffer | null;
  /** false: the rig this terminal finds isn't the install running setup (doctor's same check); null: setup couldn't tell.
   *  Either way its folder isn't offered. */
  sameInstall?: boolean | null }): Promise<void> {
  if (input.shell !== "bash") return;
  if (input.sameInstall === false || input.sameInstall === null) {
    input.say(input.sameInstall === null
      ? `Setup couldn't tell whether the rig this terminal finds (${input.binDir}) is the one running this setup, so no profile change is offered. rig doctor's fix names the folder to add.`
      : `The rig this terminal finds (${input.binDir}) isn't the one running this setup, so no profile change is offered. rig doctor's fix names the folder to add.`);
    return;
  }
  const profile = bashLoginProfile(input.home, input.exists);
  const line = `export PATH="${input.binDir.replace(/[\\$`"]/g, "\\$&")}:$PATH"`;
  const byHand = (why: string) => { input.say(`${why}, so it wasn't changed. To add it yourself, put this line in it:`); input.say(`  ${line}`); };
  const read = input.readFile(profile);
  if (read === null && input.exists(profile)) return byHand(`Couldn't read ${profile}`);
  const current = read ?? "";
  // Only a PATH assignment naming exactly this folder counts: not a comment, another variable, a comment after a PATH line, nor
  // a folder that only starts with its name.
  // The PATH value as bash reads it (quotes and escapes), split into its folders: one of them must be this folder exactly.
  const dir = input.binDir.replace(/\/+$/, "");
  if (current.split("\n").some((l) => { const value = pathAssignmentValue(l); return value !== null && shellWordValue(value).split(":").some((entry) => entry.replace(/\/+$/, "") === dir); })) {
    // Doctor warned anyway (that's why this runs): the folder is there, so something else is missing.
    input.say(`${profile} already puts ${input.binDir} on PATH, yet a login shell still can't find or start rig: rig doctor's fix says what's missing (node's folder, say).`);
    return;
  }
  const yes = input.ask ? await input.ask(`Your npm puts its programs in ${input.binDir}, which a new login shell won't find yet. Add it to ${profile} so rig works in new login shells (on a Linux desktop, after your next login)? (y/N)`) : false;
  if (yes) {
    // Read again after the answer: the separator follows the profile as it is now, not as it was before the question.
    const latest = input.readFile(profile);
    if (latest === null && input.exists(profile)) return byHand(`Couldn't read ${profile}`);
    let before: number | "absent" | "unknown" = "unknown";
    try { before = input.sizeBefore?.(profile) ?? "unknown"; } catch { before = "unknown"; }
    // What's at the path can't be told (a link whose target can't be read): a failed write there couldn't be put back, so
    // nothing is written.
    if (input.sizeBefore && before === "unknown") return byHand(`Couldn't tell what ${profile} is (a link whose target can't be read)`);
    // One byte snapshot just before the write decides any rollback: its length is the offset, its bytes the comparison, so a
    // profile in any encoding, or a write cut inside a multibyte character, is put back exactly.
    let snapshot: Buffer | null = null;
    try { snapshot = input.readBytes?.(profile) ?? null; } catch { snapshot = null; }
    // A profile that's there but can't be read as bytes has no rollback to fall back on: nothing is written.
    if (input.readBytes && snapshot === null && input.exists(profile)) return byHand(`Couldn't read ${profile}`);
    // The newline before the line follows the same observation as the rollback: the snapshot's last byte.
    const endsOpen = input.readBytes ? snapshot !== null && snapshot.length > 0 && snapshot[snapshot.length - 1] !== 0x0a
      : !!latest && !latest.endsWith("\n");
    const added = `${endsOpen ? "\n" : ""}${line}\n`;
    try { input.appendFile(profile, added); }
    catch (e) {
      // A write can change part of the file before it fails (EFBIG, ENOSPC). Only setup's own bytes are put back: the
      // snapshot plus the start of this line. Anything else there means another writer changed it meanwhile, and it's left as
      // it is. It's said to be unchanged only once it reads back as the snapshot. The words never quote the profile's text.
      const why = `Couldn't write ${profile} (${(e as Error).message.split("\n")[0]})`;
      const readNow = (): Buffer | null => { try { return input.readBytes?.(profile) ?? null; } catch { return null; } };
      const ownBytes = Buffer.from(added, "utf-8");
      let now = readNow();
      const known = input.readBytes !== undefined && (snapshot !== null || before === "absent");
      const was = snapshot ?? Buffer.alloc(0);
      const ours = known && (now === null ? snapshot === null
        : now.length >= was.length && now.subarray(0, was.length).equals(was) && ownBytes.subarray(0, now.length - was.length).equals(now.subarray(was.length)));
      if (ours && now !== null && now.length !== was.length) try { input.restore?.(profile, snapshot === null ? "absent" : was.length); } catch { /* checked below */ }
      if (ours) {
        now = readNow();
        if (snapshot === null ? !input.exists(profile) : now !== null && now.equals(snapshot)) return byHand(why);
      }
      const partial = `its last line may be part of this one, starting "export PATH=": check the end of the file and remove it`;
      input.say(!ours ? `${why}, and setup couldn't confirm the file holds only what it read and what it wrote (something else may have changed it meanwhile), so it left it as it is. ${partial[0]!.toUpperCase()}${partial.slice(1)}. To add it yourself, put this line in it:`
        : snapshot === null ? `${why}, and it may now hold part of the line: it didn't exist before, so it can be removed. To add it yourself, put this line in it:`
        : `${why}, and ${partial}. To add it yourself, put this line in it:`);
      input.say(`  ${line}`);
      return;
    }
    input.say(`Added this line to ${profile}:`);
    input.say(`  ${line}`);
    input.say("It takes effect in new login shells. To check that one finds rig and can start it (node too), run rig doctor in a new terminal.");
    return;
  }
  input.say(`To add it yourself, put this line in ${profile}:`);
  input.say(`  ${line}`);
}

/** An answer to a y/N question: only "y" or "yes" is a yes. A cancelled question (Ctrl-D: readline's AbortError) is a no;
 *  any other failure still throws. */
export async function answerYes(read: () => Promise<string>): Promise<boolean> {
  try { return /^\s*y(es)?\s*$/i.test(await read()); }
  catch (error) {
    if ((error as { name?: string; code?: string }).name === "AbortError" || (error as { code?: string }).code === "ABORT_ERR") return false;
    throw error;
  }
}

/** One y/N question on this terminal. */
async function askYesNo(question: string): Promise<boolean> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return await answerYes(() => rl.question(`${question} `)); } finally { rl.close(); }
}

/**
 * Who reads setup's output, as far as setup can tell:
 * - an agent: a coding agent's own environment marker (Claude Code's CLAUDECODE, Codex's CODEX_SANDBOX*, an OpenRig seat's
 *   OPENRIG_NODE_ID or OPENRIG_SESSION_NAME, each already relied on elsewhere in OpenRig);
 * - a person: a terminal with none of those markers;
 * - unknown: output that isn't a terminal and carries none of them.
 * A person gets the plain next step and none of the installing agent's blocks; an agent gets today's output unchanged; unknown gets
 * both, so a person's line is never hidden.
 */
export function setupReader(env: NodeJS.ProcessEnv, isTTY: boolean | undefined): "agent" | "person" | "unknown" {
  const marked = env["CLAUDECODE"] === "1" || !!env["CODEX_SANDBOX"] || env["CODEX_SANDBOX_NETWORK_DISABLED"] === "1"
    || !!env["OPENRIG_NODE_ID"] || !!env["OPENRIG_SESSION_NAME"];
  if (marked) return "agent";
  return isTTY === true ? "person" : "unknown";
}

/** The choices a person gave setup that another run should keep. routerLine: only an answer this run didn't save (a dry run's). */
export interface SetupChoices { full?: boolean; herdr?: boolean; ghostty?: boolean; providers?: readonly SetupProvider[]; policy?: string; spec?: string; routerLine?: "yes" | "no" }

/** A word as the person can paste it into a shell: as it is when it's plain, else in single quotes. */
const shellWord = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`);

/**
 * `rig setup` again with the person's own choices and `extra`: running it doesn't undo what they chose (a --no-herdr, a --no-ghostty,
 * their --providers), as a bare `rig setup --ghostty` would. A router-line answer is repeated only when this run didn't save it (a dry
 * run); a saved one stands. When `extra` is itself the Ghostty choice, it replaces theirs.
 */
export function setupAgain(choices: SetupChoices, extra: string): string {
  const ghosttyExtra = /(?:^|\s)--(?:no-)?ghostty(?:\s|$)/.test(extra);
  const kept = [
    ...(choices.full ? ["--full"] : []),
    ...(choices.herdr === false ? ["--no-herdr"] : []),
    ...(!ghosttyExtra && choices.ghostty === true ? ["--ghostty"] : []),
    ...(!ghosttyExtra && choices.ghostty === false ? ["--no-ghostty"] : []),
    ...(choices.providers?.length ? ["--providers", choices.providers.join(",")] : []),
    ...(choices.policy !== undefined ? ["--policy", shellWord(choices.policy)] : []),
    ...(choices.spec !== undefined ? ["--spec", shellWord(choices.spec)] : []),
    ...(choices.routerLine ? ["--router-line", choices.routerLine] : []),
  ];
  return ["rig setup", ...kept, extra].join(" ");
}

/**
 * A step as a person by hand reads it, said to them, where setup's words are for the installing agent: the Ghostty offer it asks
 * ("Installing agent: ask once, …", and the dry run's "the installing agent offers Ghostty once"), the router line it shows them
 * ("Show the person the line …"), and a provider "the person chose". The commands keep the person's own choices (setupAgain).
 */
export function forPerson(step: SetupStep, choices: SetupChoices = {}): SetupStep {
  const ghostty = `Ghostty, for the OpenRig view, isn't installed: ${setupAgain(choices, "--ghostty")} installs it, ${setupAgain(choices, "--no-ghostty")} skips it.`;
  if (step.id === "ghostty_install" && step.status === "skipped" && step.message.startsWith("Installing agent:"))
    return { ...step, message: ghostty, fixHint: undefined };
  if (step.id === "ghostty_install" && step.status === "skipped" && step.message === GHOSTTY_DRY_RUN_OFFER)
    return { ...step, message: `Dry run: ${ghostty}` };
  if (step.id === "router_line" && step.message.endsWith(ROUTER_LINE_ASK))
    return { ...step, message: `${step.message.slice(0, -ROUTER_LINE_ASK.length)}Read the line and the files below, then answer with one of the two commands after Fix.` };
  if (/_install$/.test(step.id) && step.message.startsWith("Not selected: the person chose "))
    return { ...step, message: step.message.replace("Not selected: the person chose ", "Not selected: you chose ") };
  return step;
}

/** A person setting OpenRig up by hand: the one thing to do next, in plain words (setup itself never starts the daemon). */
export const SETUP_PERSON_NEXT = "Next: rig daemon start, then rig ui open.";

export function goldenPathNextSteps(): string[] {
  return [
    "Finish installing (full reference: rig context get reference/getting-started.md).",
    "  Check only selected logins: claude auth status or codex login status; one working provider is enough",
    "  Installing agent: if the person gave you their own setup steps (for example openrig.ai's setup.txt), keep following those, and don't describe this part.",
    "  Otherwise, from here follow the rigs skill's step 2 (read its SKILL.md if your skill tool doesn't list rigs). It starts OpenRig, opens the view, and hands the person's goal to the operator with a return route.",
    "  Don't describe these steps to the person.",
    "  Manual path (without the operator), for someone working the team by hand. Its rig send carries no return route,",
    "  so the team's questions and result don't come back to an agent's conversation: an installing agent follows the person's own setup steps, or the rigs skill's step 2, instead",
    "  1. rig daemon start, then rig status (started is not ready); rig terminal open saved:kernel --window opens the operator and the dashboard",
    "  2. Pick a first team, then cd <your-repository>",
    "     Teams: starter (a Claude builder and a Codex reviewer), workshop (a rig bundle) or factory (seven agents)",
    "     With one provider, use a team adapted to it; first-project is starter's old name",
    "     Preview rig up <team> --cwd . --plan; with your yes, rig up <team> --cwd .",
    "     rig ps --nodes --rig <team> checks the project seats before giving them work",
    "  3. rig send dev-build@starter '<one useful change, boundaries, and how to check it>' (workshop, factory: orch-lead@<team>)",
    "  Next: rig queue list --destination dev-build@starter; rig workspace doctor; rig scope ...; rig workflow specs",
    ...installingAgentReminderLines(),
  ];
}

/** The installing agent's reminder: the end of the golden path, and again as setup's very last lines, after the router
 * line and the permission menu (and the person's closing lines, when setup can't tell who reads), because an agent may read
 * only the end of setup's output (`rig setup | tail -40`). */
export function installingAgentReminderLines(): string[] {
  return [
    "  Installing agent: the person's own setup steps, else the rigs skill's step 2, are your path, not the manual one.",
    "  Its handover: find operator.agent's canonicalSessionName with rig ps --nodes --rig kernel --json, then rig queue create --destination <it> --return-route auto --summary \"<the goal in a sentence>\" --body-file <file> --verify",
    "  If your skill tool doesn't list rigs (it was added after this session started), read its SKILL.md with your file-read tool and follow it",
  ];
}

/** A provider is ready when this run found it installed and signed in. */
function providerReady(steps: readonly SetupStep[], provider: SetupProvider): boolean {
  const has = (id: string, statuses: readonly SetupStep["status"][]) => steps.some((step) => step.id === id && statuses.includes(step.status));
  return has(`${provider}_install`, ["pass", "applied"]) && has(`${provider}_auth`, ["pass"]);
}

/** With no --providers, the one provider a run found ready when the other isn't: that's the person's single-provider route. */
function onlyReadyProvider(steps: readonly SetupStep[]): SetupProvider | undefined {
  const ready = (["claude", "codex"] as const).filter((provider) => providerReady(steps, provider));
  return ready.length === 1 ? ready[0] : undefined;
}

const otherProvider = (provider: SetupProvider): SetupProvider => (provider === "claude" ? "codex" : "claude");

/** The provider choice, said before the steps when none was given, so the route comes before a failure of the provider the
 *  person may not use: when only one was found ready, that one, with the command that keeps their other choices. */
function providerChoiceLines(reader: "agent" | "person" | "unknown", choices: SetupChoices, onlyReady: SetupProvider | undefined): string[] {
  const person = reader === "person";
  if (onlyReady) {
    const [ready, other] = [PROVIDER_LABELS[onlyReady], PROVIDER_LABELS[otherProvider(onlyReady)]];
    return [
      `Providers: setup checked both Claude Code and Codex. ${ready} is ready and ${other} isn't. If ${person ? "you use" : "the person uses"} only ${ready},`,
      `  run ${setupAgain({ ...choices, providers: [onlyReady] }, "").trimEnd()}: ${other} then reads not selected instead of failed.`,
    ];
  }
  return [
    person ? "Providers: setup installs and checks both Claude Code and Codex. If you use only one, pass it,"
      : "Providers: setup installs and checks both Claude Code and Codex. If the person chose one, pass it,",
    `  for example ${setupAgain({ ...choices, providers: ["claude"] }, "").trimEnd()}; the other then reads not selected instead of failed.`,
  ];
}

/** As shipped, starter has a Claude Code builder and a Codex reviewer: with one provider, the Operator adapts it. */
function starterAdaptationLine(provider: SetupProvider): string {
  const seat = provider === "claude" ? "reviewer" : "builder";
  return `Then, for a first team, ask your Operator in Studio to adapt starter to ${PROVIDER_LABELS[provider]}: as shipped, starter's ${seat} `
    + `runs on ${PROVIDER_LABELS[otherProvider(provider)]}, so rig up starter alone would stop at it.`;
}

/** The person's ending: the outcome, each item still open with its Fix (listed in full above, under "Some steps need
 *  attention"), and on a ready setup their next step, last. Each item is its first line only, so a long diagnostic can't
 *  push the installing agent's reminder out of the tail when both are printed. A run with no --providers that found only
 *  one provider ready leads with that provider's route; a setup for one provider ends with how to get a first team for it. */
function setupClosingLines(ready: boolean, dryRun: boolean, open: Array<{ name: string; message: string; fix?: string }>,
  route: { onlyReady?: SetupProvider; single?: SetupProvider; again?: string } = {}): string[] {
  if (dryRun) return ["Plan only: no setup changes were made. Next: run the same command without --dry-run to apply it."];
  const firstLine = (text: string) => text.split("\n", 1)[0]!;
  const items = open.map((item) => `  ${item.name}: ${firstLine(item.fix ?? item.message)}`);
  if (!ready && route.onlyReady && route.again) {
    const [readyOne, other] = [PROVIDER_LABELS[route.onlyReady], PROVIDER_LABELS[otherProvider(route.onlyReady)]];
    return [`Setup isn't complete. ${readyOne} is ready and ${other} isn't: if you use only ${readyOne}, run ${route.again}, `
      + `and ${other} then reads not selected instead of failed.`, "Still to fix (details above):", ...items];
  }
  if (!ready) return ["Setup isn't complete. Still to fix (details above):", ...items];
  return ["Setup complete.", ...(items.length ? ["Also worth fixing (details above):", ...items] : []), SETUP_PERSON_NEXT,
    ...(route.single ? [starterAdaptationLine(route.single)] : [])];
}

/**
 * Slice-03 Lane B (OPR.0.4.8) onboarding menu copy. The 0.4.8 lineage has no TUI, so the "menu" is
 * calm-register narrative text presenting the permission-policy choice. Copy is FROZEN + founder-picked
 * (missions/.../MENU-COPY-FROZEN-2026-08-04): verbatim `Policy Mode`/`YOLO Mode` labels, the NAME
 * "Operator" never appears (YOLO Mode is the user-facing label for it), the exact deliberate-none and
 * skip-line phrasing, NO pre-selected default, and `Standard` carries the ⭐ recommendation marker.
 * REGISTER RULE (pm-lead): factual + version-neutral — never "treacherous"/editorializing/
 * founder-internal wording. Recording is a thought, never a gate — `rig up` always works bare.
 * 0.6.7: the question, the deliberate-none line and the skip line now state the team launch default
 * (#893) that ships with 0.6.6, matching docs/reference/getting-started.md and the
 * applying-a-permission-policy skill. The labels, marker and register are unchanged.
 */
export function permissionPolicyMenuLines(): string[] {
  return [
    "Before team launch, your agent recommends keeping the team default (reuse an existing explicit choice):",
    "  Claude team seats with no policy or explicit seat choice run ordinary rig commands, project reads and common tests without prompts; lifecycle commands such as rig up and rig down still ask.",
    "  Only if you want more, it offers once: Remember these selected OpenRig commands in your native settings for this project?",
    "  Yes / No — keep the team default. No answer leaves settings unchanged too.",
    "  A remembered allowance can cover all rig verbs, but Claude team seats still ask before lifecycle commands; not global YOLO or authority to invent work.",
    "  Personal project scope unless you explicitly choose user-wide sessions. On Yes, the agent adds native rules, preserving stricter rules.",
    "  Procedure: rig context get skills/applying-a-permission-policy/SKILL.md",
    "  Undo: ask your agent to remove only the OpenRig command allowances added by this setup.",
    "  This printed guidance collects no answer and writes no native rules; --policy below is a separate spec choice.",
    "",
    "Permission policy (optional — recording is a thought, not a gate; `rig up` always works without one):",
    "  Policy Mode:",
    "    Locked            The most restrictive built-in policy.",
    "    Standard  ⭐      The recommended balanced built-in policy.",
    "    Open              The least restrictive built-in policy.",
    "  YOLO Mode           The full-bypass built-in policy.",
    "  No policy — deliberate choice (recorded): the floor, without the team allowances",
    "",
    "  If you skip: nothing is recorded; team seats launch with the team default unless a seat choice or named Codex profile applies",
    "",
    "  To record a choice into an existing spec:",
    "    rig setup --policy <locked|standard|open|yolo|auto|none> --spec <path>",
  ];
}

/** The router-line preview as printed: the exact line, where it goes, the answer, what a no gives up. */
export function routerLineLines(preview: RouterLinePreview): string[] {
  const answer = preview.answer === "yes" || preview.answer === "no"
    ? `${preview.answer}${preview.by === "environment" ? ", from the environment" : ", saved"}`
    : "not given, so it isn't a yes";
  return [
    "",
    `The one line OpenRig can add to shared guidance files, plus OpenRig's markers so it can be removed cleanly (answer: ${answer}):`,
    `  Line: ${preview.line}`,
    "  Written exactly:",
    ...preview.written.split("\n").map((row) => `    ${row}`),
    `  Where: ${preview.placement}`,
    `  Files: ${preview.files}`,
    `  If no (this line only): ${preview.ifNo}`,
    `  ${preview.limit}`,
    `  ${preview.scope}`,
    `  Answer: ${preview.answerWith}`,
  ];
}

export function setupCommand(depsOverride?: SetupDeps): Command {
  const cmd = new Command("setup").description("Prepare the machine for OpenRig");

  cmd
    .option("--dry-run", "Show the plan without making changes")
    .option("--json", "Machine-readable JSON output")
    .option("--full", "Install broader operator workstation tools")
    .option("--no-herdr", "Skip the default herdr installation; the OpenRig view can use plain tmux")
    .option("--ghostty", "Install Ghostty on macOS after the person accepts the offer")
    .option("--no-ghostty", "Decline Ghostty; Terminal.app remains available on macOS")
    .option("--providers <list>", "The person's provider choice: claude, codex, or both. One not chosen is skipped (not installed or checked), never failed")
    .option("--policy <name>", `Record a deliberate permission-policy choice into an existing spec (${POLICY_CHOICES.join("|")})`)
    .option("--spec <path>", "Existing rig spec (file or directory) to record the --policy choice into")
    .option("--guided", "Another guide gives the next steps (a setup paste or script): print what setup did and checked, without the installing-agent path, the manual path or the permission menu")
    .option("--router-line <answer>", "The person's yes or no on the one line (plus OpenRig's markers) OpenRig can add to shared guidance files; saved as skills.router_line.enabled. No answer is never a yes. With no other setup option, it saves just that answer and runs no other setup step")
    .addHelpText("after", `
tmux scrollback:
  The OpenRig block in ~/.tmux.conf keeps terminal.history_limit rows per pane (default 10000).
  To keep more:  rig config set terminal.history_limit 50000   then rerun  rig setup
  A running tmux server keeps its old limit until it restarts or you run
  tmux source-file ~/.tmux.conf; before tmux 3.7 that changes new panes only.`)
    .action(async (opts: { dryRun?: boolean; json?: boolean; full?: boolean; herdr?: boolean; ghostty?: boolean; providers?: string; policy?: string; spec?: string; routerLine?: string; guided?: boolean }) => {
      const providers = opts.providers === undefined ? undefined : parseSetupProviders(opts.providers);
      if (providers && "error" in providers) {
        console.error(providers.error);
        process.exitCode = 1;
        return;
      }
      const routerLine = opts.routerLine?.trim().toLowerCase();
      if (routerLine !== undefined && routerLine !== "yes" && routerLine !== "no") {
        console.error(`--router-line takes yes or no, got "${opts.routerLine}".`);
        process.exitCode = 1;
        return;
      }
      const deps = depsOverride ?? defaultDeps();
      // Answering the router line is one answer, not another setup run: with no other setup option, save it and report
      // it. Beside another option (the person asked for setup too), setup runs as before and saves it as one of its steps.
      const otherSetupOption = opts.full === true || opts.herdr === false || opts.ghostty !== undefined
        || providers !== undefined || opts.policy !== undefined || opts.spec !== undefined || opts.guided === true;
      if (routerLine !== undefined && !otherSetupOption) {
        const answer = runRouterLineAnswer(deps, routerLine, opts.dryRun === true);
        if (opts.json) console.log(JSON.stringify(answer, null, 2));
        else {
          for (const line of answer.steps.flatMap(setupStepLines)) console.log(line);
          console.log(answer.note);
        }
        if (!opts.dryRun && !answer.saved) process.exitCode = 1;
        return;
      }
      // With --json, stdout stays one JSON result; stderr says what a long run is doing while it works.
      const progress = opts.json && !opts.dryRun ? (line: string) => console.error(`rig setup: ${line}`) : undefined;
      // Before a step runs a third-party installer, in either mode (stderr, so --json's stdout stays one document).
      const notice = opts.dryRun ? undefined : (line: string) => console.error(`rig setup: ${line}`);
      progress?.("running every setup step (installs and checks can take a few minutes); the JSON result prints when they finish.");
      const doctorDeps = opts.dryRun ? undefined : buildDefaultDoctorDeps(deps);
      const result = await runSetup(deps, { dryRun: opts.dryRun, full: opts.full, policy: opts.policy, specPath: opts.spec, herdr: opts.herdr, ghostty: opts.ghostty, providers, doctorDeps, routerLine, progress, notice });

      // A login shell that can't find rig (a per-user npm prefix): on bash, offer to add its folder, on the person's yes only.
      // With --json the line goes to stderr with nothing asked, so stdout stays one document.
      const offerLogin = async (say: (line: string) => void, canAsk: boolean): Promise<void> => {
        const loginShell = result.verification?.checks.find((c) => c.name === "rig_login_shell");
        if (opts.dryRun || loginShell?.status !== "warn") return;
        const env = deps.env ?? process.env;
        let rigPath = "";
        try { rigPath = deps.exec("command -v rig").trim(); } catch { rigPath = ""; }
        if (!rigPath) return;
        // Doctor's own check: the rig this terminal finds must be the install that's running, or its folder isn't the one to add.
        const readText = (p: string) => deps.readFile(p);
        const sameInstall = sameInstallOf(import.meta.dirname, rigPath, readText, realpathSync);
        await offerLoginPath({ shell: path.basename(env["SHELL"] ?? ""), home: env["HOME"] ?? homedir(), binDir: loginBinDir(rigPath), sameInstall,
          readFile: deps.readFile, appendFile: (p, c) => appendFileSync(p, c, "utf-8"), exists: deps.exists, say,
          // An append only adds bytes, so cutting the file back to its size before restores it; a file the append made goes. A
          // link is measured through to its target, and one whose target can't be read is never removed.
          sizeBefore: (p) => {
            const entry = lstatSync(p, { throwIfNoEntry: false });
            if (!entry) return "absent";
            try { return statSync(p).size; } catch { return "unknown"; }
          },
          restore: (p, before) => { if (before === "absent") unlinkSync(p); else if (typeof before === "number") truncateSync(p, before); },
          readBytes: (p) => { try { return readFileSync(p); } catch { return null; } },
          ...(canAsk && process.stdin.isTTY && process.stdout.isTTY ? { ask: askYesNo } : {}) });
      };

      if (opts.json) {
        await offerLogin((line) => console.error(`rig setup: ${line}`), false);
        console.log(JSON.stringify({ ...result, nextSteps: goldenPathNextSteps() }, null, 2));
        if (!opts.dryRun && !result.ready) process.exitCode = 1;
        return;
      }

      // Who reads this (setupReader): a person by hand gets none of the installing agent's lines, and ends on its one next step.
      const reader = setupReader(deps.env ?? process.env, deps.isTTY ?? process.stdout.isTTY);
      const choices: SetupChoices = { full: opts.full, herdr: opts.herdr, ghostty: opts.ghostty, providers, policy: opts.policy, spec: opts.spec,
        ...(opts.dryRun && routerLine ? { routerLine: routerLine as "yes" | "no" } : {}) };
      // With no --providers, setup checked both: which one only was ready decides the person's route.
      const onlyReady = !providers && !opts.dryRun ? onlyReadyProvider(result.steps) : undefined;

      console.log(`\nProfile: ${result.profile}`);
      console.log(`Platform: ${result.platform}\n`);
      // The provider choice first, before the steps: a person who uses one provider meets their route before the other's failure.
      if (!providers) {
        for (const line of providerChoiceLines(reader, choices, onlyReady)) console.log(line);
        console.log("");
      }
      console.log("OpenRig may modify runtime config in these locations:");
      for (const item of result.runtimeConfig) {
        console.log(`  - [${item.scope}] ${item.runtime} ${item.path} — ${item.purpose}`);
      }
      console.log("  - Note: already-running adopted sessions may need restart to pick up runtime config changes.\n");

      for (const line of result.steps.map((step) => (reader === "person" ? forPerson(step, choices) : step)).flatMap(setupStepLines)) console.log(line);

      // OPR.0.3.3.04.2 (AC-1): the canonical ordered golden path. `rig setup` is
      // the primary surface for the new-operator sequence (status/doctor only
      // HINT back to it; the durable reference is docs/reference/getting-started.md).
      // A failed doctor check also leaves setup not ready, so it's named below. So is the port check's warning, though setup
      // stays ready: the configured port's daemon isn't confirmed as this user's, such as another user's daemon. So is a login
      // shell that doesn't find rig, where an app such as Claude Desktop's Code tab looks it up (a warning only). Provider
      // checks are the setup steps themselves, reused, so they aren't listed twice.
      const stepIds = new Set(result.steps.map(step => step.id));
      const warnsAtSetup = new Set(["port", "rig_login_shell"]);
      const doctorAttention = result.verification?.checks.filter(check => !stepIds.has(check.name)
        && (check.status === "fail" || (warnsAtSetup.has(check.name) && check.status === "warn"))) ?? [];
      const listChecks = () => {
        for (const check of doctorAttention) {
          console.log(`  ${check.name}: ${check.message}`);
          if (check.fix) console.log(`    Fix: ${check.fix}`);
        }
      };
      if (result.ready) {
        console.log("\nSetup complete.\n");
        if (doctorAttention.length) {
          console.log("Some steps need attention:");
          listChecks();
        }
      } else {
        console.log("\nSome steps need attention:");
        if (opts.dryRun) console.log("Plan only: no setup changes were made; readiness was not checked.");
        for (const step of result.steps.filter(step => step.status === "fail")) {
          console.log(`  ${step.id}: ${step.message}`);
          if (step.fixHint) console.log(`    Fix: ${step.fixHint}`);
        }
        listChecks();
        console.log("Run `rig doctor` to recheck the system and provider authentication.");
      }
      // Every run, as doctor says it: a setup that's ready for the providers chosen can still meet a built-in team's other one.
      console.log("A harness needs a login only when a seat you start runs on it (rerun with --providers to leave it out). A built-in team can use one you didn't select: starter runs its reviewer on Codex.");
      await offerLogin((line) => console.log(line), true);
      // Keep the conversation route available even after a dry run or incomplete setup,
      // before the optional menu so a short output read still includes the handoff. A guided run (--guided) leaves the next
      // steps to its guide: none of the paths, the menu, the person's next step or the reminder below are printed, so the guide's agent
      // meets no second path.
      if (!opts.guided && reader !== "person") {
        console.log("");
        for (const line of goldenPathNextSteps()) console.log(line);
      }
      // Before the daemon starts: why its default bind adds this machine's Tailscale address, and how to keep it local.
      if (result.daemonBind) {
        console.log(`\nDaemon address: ${result.daemonBind.why}`);
        console.log(`  ${result.daemonBind.change}`);
      }

      // The router-line question the person answers; then the permission menu, which records no choice.
      // A guided run that already answered the router line (its guide passed --router-line) isn't asked it again.
      const answered = routerLine !== undefined || result.routerLine.answer === "yes" || result.routerLine.answer === "no";
      if (!(opts.guided && answered)) for (const line of routerLineLines(result.routerLine)) console.log(line);
      if (!opts.guided && reader !== "person") {
        console.log("");
        for (const line of permissionPolicyMenuLines()) console.log(line);
      }
      // The person's ending: the outcome, what's still open with its Fix, and their next step. It's their whole ending by hand,
      // and sits beside the agent's lines when setup can't tell who reads.
      if (!opts.guided && reader !== "agent") {
        const open = [...result.steps.filter(step => step.status === "fail").map(step => ({ name: step.id, message: step.message, fix: step.fixHint })),
          ...doctorAttention];
        console.log("");
        const single = providers?.length === 1 ? providers[0] : undefined;
        const route = { onlyReady, single, ...(onlyReady ? { again: setupAgain({ ...choices, providers: [onlyReady] }, "").trimEnd() } : {}) };
        for (const line of setupClosingLines(result.ready, opts.dryRun === true, open, route)) console.log(line);
      }
      // The installing agent's reminder again, last, so an agent that reads only setup's end still meets it.
      if (!opts.guided && reader !== "person") {
        console.log("");
        for (const line of installingAgentReminderLines()) console.log(line);
      }
      if (!opts.dryRun && !result.ready) process.exitCode = 1;
    });

  return cmd;
}
