// V0.3.1 slice 05 kernel-rig-as-default — kernel auto-boot path.
//
// Composes into rig daemon start per IMPL-PRD §6.1: probes runtime
// auth state, selects a variant (dual / claude-only / codex-only),
// and fires the in-process bootstrap pipeline IN THE BACKGROUND.
// Short-circuits cleanly when:
//   - OPENRIG_NO_KERNEL=1 is set (operator opt-out / test fixture)
//   - A managed rig named `kernel` already exists in the DB (restored instead when a reboot or
//     crash left it down; see classifyManagedKernel)
//   - Both runtimes are unauthenticated (auth_blocked terminal state)
//   - The selected variant's spec file is missing
//
// Forward-fix #3 architectural amendment (IMPL-PRD §16 amended):
// The bootstrap promise is NOT awaited. KernelBootTracker is returned
// immediately so createDaemon can finish + server.ts can bind healthz.
// A broken kernel agent therefore can no longer keep the daemon's HTTP
// surface from starting — operators see "daemon ready; kernel <state>"
// rather than "daemon failed to start".

import nodePath from "node:path";
import os from "node:os";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import type { RigRepository } from "./rig-repository.js";
import type { BootstrapOrchestrator } from "./bootstrap-orchestrator.js";
import type { EventBus } from "./event-bus.js";
import type { SessionRegistry } from "./session-registry.js";
import { KernelBootTracker } from "./kernel-boot-tracker.js";
import { probeInterruptedKernelRestore, restorableSeats, type InterruptedKernelRestore } from "./kernel-restore-recovery.js";
import type { SessionProbe } from "../adapters/tmux.js";
import { RigSpecCodec } from "./rigspec-codec.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { readPlatformEnv } from "./platform-env.js";
import { resolveWindowsProviderCommand } from "./windows-provider-command.js";
import { prepareWindowsJobProcess } from "./windows-job-process.js";
import { startedFromClaudeCode } from "./parent-session-env.js";

/** "unconfirmed": the sign-in check couldn't decide, so the runtime still starts and its sign-in is reported as not
 *  confirmed. Only "unavailable" (not installed, or a signed-out answer that can be trusted) keeps it out. */
export type RuntimeAuthStatus = "ok" | "unconfirmed" | "unavailable";

export interface RuntimeProbeResult {
  claudeCode: RuntimeAuthStatus;
  codex: RuntimeAuthStatus;
  /** Why Claude's sign-in is unconfirmed, when it is. */
  claudeCodeNote?: string;
}

export interface KernelBootDeps {
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  bootstrapOrchestrator: BootstrapOrchestrator;
  /** Absolute path to the daemon's specs dir (passed in so tests can
   *  inject a fixture root). Production callsite resolves to the
   *  packaged `packages/daemon/specs/` location. */
  specsDir: string;
  /** The workspace root (the resolved workspace.root setting; tests inject a fixture path). A new kernel's members run
   *  in its `kernel` folder, or here when that can't be prepared (`prepareNewKernelCwd`), and that's passed to
   *  BootstrapOrchestrator.bootstrap as its cwdOverride. Kernel members run against the operator's environment, not the
   *  daemon installation tree: without an override, the bootstrap path refuses with `cwd is inside the OpenRig
   *  installation`. */
  cwdOverride: string;
  /** Runtime auth probe — defaults to live shellouts; tests inject. */
  probeRuntimes?: () => Promise<RuntimeProbeResult>;
  /** The providers the person chose at `rig setup --providers` (`provider.selected`); defaults to the setting. */
  selectedProviders?: () => string;
  /** Logger sink; defaults to console.log/warn so daemon stdout/stderr
   *  carry the boot trace. */
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /** Degraded-timer override (ms). Forward-fix #3 default 90s; tests
   *  pass short values to exercise the timer path quickly. */
  degradedTimeoutMs?: number;
  /** Restore the existing kernel rig the way `rig up kernel --existing` does. Called only for a
   *  kernel a reboot or crash left down (see `classifyManagedKernel`); resolves to the errors that
   *  kept it from restoring, if any. Without it, an existing kernel is skipped as before. */
  restoreLostKernel?: (rigId: string, interrupted?: InterruptedKernelRestore) => Promise<{ errors: string[] }>;
  probeKernelSession?: (name: string) => Promise<SessionProbe>;
  /** The sessions this start's reconcile marked detached. Only a kernel it found down is restored; one already detached
   *  before this start stays down. */
  detachedAtStart?: ReadonlySet<string>;
  /** What's to say about this home's tmux server (the selection's note, and seats the startup reconcile found aren't on
   *  it), shown with the kernel's status. */
  tmuxServerNote?: string;
  /** The daemon's one tracker, which the boot reports on. A new one when absent; the retry passes the daemon's. */
  tracker?: KernelBootTracker;
}

/** Why the kernel's automatic boot is skipped by the daemon's environment, or null when it isn't: the operator's opt-out,
 *  or a test run (unless the caller injected its own runtime probe, as kernel-boot's own tests do). */
export function kernelBootSkipReason(probeInjected: boolean, env: NodeJS.ProcessEnv = process.env): "OPENRIG_NO_KERNEL=1" | "VITEST=true" | null {
  if (env["OPENRIG_NO_KERNEL"] === "1") return "OPENRIG_NO_KERNEL=1";
  return env["VITEST"] === "true" && !probeInjected ? "VITEST=true" : null;
}

/** Runs the daemon's boot again, only while its tracker reads auth_blocked with no bootstrap running.
 *  `started` says whether this call ran it; the tracker's status says where it got to. `signInUnconfirmed`: the TUI's kernel
 *  setup prepared a Claude kernel on a sign-in check that couldn't decide, so a status that follows that kernel says so, as
 *  one does for a boot that starts Claude that way. */
export type KernelBootRetry = (opts?: { signInUnconfirmed?: string | null }) => Promise<{ started: boolean }>;

/** The retry for one daemon: `bootKernelIfNeeded` again with the deps the daemon booted with and its tracker, so the probe
 *  re-reads provider.selected and a kernel made since is found, as at daemon start. Any state other than auth_blocked
 *  (spec_missing included) is left as it is. Its callers hold the routes' "kernel" lock (routes/operation-lock.ts), and a
 *  bootstrap it starts keeps the tracker's bootstrapRunning() until it returns: those two are the one coordination point. */
export function kernelBootRetry(deps: KernelBootDeps & { tracker: KernelBootTracker }): KernelBootRetry {
  return async (opts = {}) => {
    if (!deps.tracker.waitingOnSignIn()) return { started: false };
    (deps.log ?? defaultLog)("info", "kernel-boot: the boot was blocked on sign-in; running it again");
    await bootKernelIfNeeded(deps);
    // A kernel the retry finds was made after this daemon started (no kernel existed then, or the boot wouldn't have
    // stopped at auth_blocked), most often by the TUI's kernel setup, before any of its seats ran: the status follows its
    // seats as they start, as it does for a kernel the daemon start found.
    if (!deps.tracker.followsManagedKernel() && deps.tracker.getStatus().kernelState === "skipped" && kernelAlreadyManaged(deps.rigRepo)) {
      deps.tracker.observeManagedKernel("kernel rig already managed", undefined, opts.signInUnconfirmed ?? null);
    }
    return { started: true };
  };
}

/** Entry point. Idempotent: safe to call on every daemon startup.
 *  Returns the tracker immediately; bootstrap (if fired) runs in the
 *  background. Callers should NOT await the tracker's internal
 *  bootstrap promise — that's the whole point of the architectural
 *  decoupling. Tracker state is observable via getStatus() and the
 *  /api/kernel/status route. */
export async function bootKernelIfNeeded(deps: KernelBootDeps): Promise<KernelBootTracker> {
  const log = deps.log ?? defaultLog;
  const tracker = deps.tracker ?? new KernelBootTracker({
    eventBus: deps.eventBus,
    sessionRegistry: deps.sessionRegistry,
    rigRepo: deps.rigRepo,
    degradedTimeoutMs: deps.degradedTimeoutMs,
    log,
    tmuxServerNote: deps.tmuxServerNote,
  });

  const kernels = deps.rigRepo.findUnarchivedRigsByName("kernel");
  const recordedVariant = kernels.length === 1
    ? deps.rigRepo.getKernelVariantFromBootstrap(kernels[0]!.id, deps.specsDir) : null;

  // 1. --no-kernel opt-out (CLI flag projected via OPENRIG_NO_KERNEL).
  // VITEST env additionally short-circuits the live runtime probe
  // path so daemon-composition tests don't block 5s+ on shelled-out
  // claude/codex CLI calls — real production probes complete in
  // ~100ms; this is an explicit test-fast escape hatch so individual
  // test files don't each have to remember to set OPENRIG_NO_KERNEL=1.
  // The auto-skip is suppressed when deps.probeRuntimes is injected:
  // kernel-boot's own unit tests inject a fast deterministic probe
  // and explicitly want to exercise the full logic.
  const reason = kernelBootSkipReason(typeof deps.probeRuntimes === "function");
  if (reason) {
    log("info", `kernel-boot: ${reason} — skipping kernel auto-boot`);
    tracker.setSkipped(reason, recordedVariant);
    return tracker;
  }

  // 2. Already-managed short-circuit. If a rig named `kernel` exists
  // (e.g., from a prior boot or operator-migrated substrate kernel),
  // the builtin path stays out of the way.
  if (kernelAlreadyManaged(deps.rigRepo)) {
    const managed = classifyManagedKernel(deps.rigRepo, deps.sessionRegistry, deps.detachedAtStart);
    let interruptedDetail: string | undefined;
    if (managed.kind === "lost" && deps.restoreLostKernel) {
      // Startup reconcile found none of its seats running and marked them detached: a reboot or
      // crash took it down, not `rig down` (which marks them exited). Bring it back as it was.
      log("info", "kernel-boot: kernel rig was lost (all seats detached); restoring it");
      const signInUnconfirmed = await restoredClaudeSignIn(deps, managed.rigId, log);
      tracker.startBooting(recordedVariant, deps.restoreLostKernel(managed.rigId), managed.seats, { existingRestore: true, signInUnconfirmed });
      return tracker;
    }
    if ((managed.kind === "unknown" || managed.kind === "stale" || managed.kind === "live") && kernels.length === 1
      && deps.restoreLostKernel && deps.probeKernelSession) {
      const rigId = kernels[0]!.id;
      const interrupted = await probeInterruptedKernelRestore(deps.eventBus.db, deps.rigRepo, deps.sessionRegistry,
        rigId, deps.probeKernelSession);
      if (interrupted.kind === "ready" && managed.kind !== "live") {
        const seats = deps.rigRepo.getRig(rigId)?.nodes.map(node => node.logicalId) ?? [];
        log("info", `kernel-boot: continuing interrupted automatic restore ${interrupted.attempt.attemptId}`);
        const signInUnconfirmed = await restoredClaudeSignIn(deps, rigId, log);
        tracker.startBooting(recordedVariant, deps.restoreLostKernel(rigId, interrupted.attempt), seats,
          { existingRestore: true, signInUnconfirmed });
        return tracker;
      }
      if (interrupted.kind !== "none") {
        const reason = interrupted.kind === "ready" ? "startup found a kernel seat still running" : {
          progress_changed: "the recorded restore progress changed",
          seats_changed: "the recorded seats or occupants changed",
          terminal_present: "a recorded tmux session still exists",
          terminal_unconfirmed: "tmux could not confirm session absence",
        }[interrupted.reason];
        const next = managed.kind === "live" || (interrupted.kind === "blocked" && interrupted.reason === "terminal_present")
          ? "To recover one stopped seat while others run, start with: rig launch kernel <logical id> --plan"
          : "Check the current seats with: rig ps --nodes -A";
        const attemptId = interrupted.kind === "ready" ? interrupted.attempt.attemptId : interrupted.attemptId;
        interruptedDetail = `Interrupted kernel restore ${attemptId} could not continue because ${reason}. ${next}`;
      }
    }
    log("info", `kernel-boot: ${interruptedDetail ?? `kernel rig already managed (${managed.kind}); skipping builtin boot`}`);
    // A stale kernel stays down on purpose; say why and how to bring it back (`rig start` prints it).
    tracker.setSkipped(interruptedDetail ?? (managed.kind === "stale"
      ? "kernel rig already managed; it was already down before this daemon start, so it was not restored. Bring it back with: rig up kernel --existing"
      : "kernel rig already managed"), recordedVariant);
    // A kernel whose seats are known (running, stopped with `rig down`, or already down before this start)
    // is reported from those seats once they are up, including after `rig up kernel --existing`. One this
    // start can't classify (`unknown`, such as a restore already launching) keeps the skip as before.
    if (managed.kind === "live" || managed.kind === "stopped" || managed.kind === "stale") {
      tracker.observeManagedKernel("kernel rig already managed", managed.kind === "live" ? interruptedDetail : undefined);
    }
    return tracker;
  }

  // 3. Probe runtime auth state to pick a variant. A provider the person didn't choose at setup counts as unavailable.
  const selected = (deps.selectedProviders ?? readSelectedProviders)();
  const probed = await (deps.probeRuntimes ?? defaultProbeRuntimes)();
  const probe = chosenRuntimes(probed, selected);

  if (probe.claudeCode === "unavailable" && probe.codex === "unavailable") {
    const msg = authBlockMessage(selected);
    log("error", msg);
    tracker.setAuthBlocked(msg);
    return tracker;
  }

  const variant = selectVariant(probe);
  const specPath = nodePath.join(deps.specsDir, "rigs/launch/kernel", variant);

  if (!existsSync(specPath)) {
    log("warn", `kernel-boot: spec missing at ${specPath} — skipping`);
    tracker.setSpecMissing(specPath);
    return tracker;
  }

  // 4. Cold boot via the in-process bootstrap pipeline — FIRED, not awaited.
  log("info", `kernel-boot: booting kernel rig from ${variant}`);
  // A check that couldn't decide doesn't keep Claude out: its seats start and show their own sign-in state.
  const signInUnconfirmed = signInNote(probe, probed);
  if (signInUnconfirmed) log("warn", `kernel-boot: ${signInUnconfirmed}`);
  const bootstrapPromise = deps.bootstrapOrchestrator.bootstrap({
    mode: "apply",
    sourceRef: specPath,
    sourceKind: "rig_spec",
    autoApprove: true,
    cwdOverride: prepareNewKernelCwd(deps.cwdOverride, log),
  });
  tracker.startBooting(variant, bootstrapPromise, expectedKernelSeats(specPath), { signInUnconfirmed });
  return tracker;
}

/** Why the kernel's Claude sign-in wasn't confirmed, from the check (`probed`) and the providers chosen at setup (`probe`); null when
 *  it was confirmed or Claude isn't used. */
function signInNote(probe: RuntimeProbeResult, probed: RuntimeProbeResult): string | null {
  return probe.claudeCode === "unconfirmed" ? (probed.claudeCodeNote ?? "Claude's sign-in wasn't confirmed.") : null;
}

/** #5275: a restored kernel's Claude sign-in, checked as the first boot checks it. Its seats resume in new terminals, so one that
 *  can't sign in there is offered the first boot's recovery. Only a kernel with a Claude seat is checked. The restore goes ahead
 *  whatever the answer, and a check that fails leaves the sign-in unconfirmed. */
async function restoredClaudeSignIn(deps: KernelBootDeps, rigId: string, log: typeof defaultLog): Promise<string | null> {
  if (!deps.rigRepo.getRig(rigId)?.nodes.some((node) => node.runtime === "claude-code")) return null;
  const probed = await (deps.probeRuntimes ?? defaultProbeRuntimes)()
    .catch((): RuntimeProbeResult => ({ claudeCode: "unconfirmed", codex: "unconfirmed" }));
  const note = signInNote(chosenRuntimes(probed, (deps.selectedProviders ?? readSelectedProviders)()), probed);
  if (note) log("warn", `kernel-boot: ${note}`);
  return note;
}

/** The seats the selected kernel spec declares, as `pod.member` logical IDs, so a boot failure is treated as
 *  recovered only when every one of them is ready. null when the spec can't be read as pods with members: the
 *  tracker then keeps a failure current, because an unknown roster must never read as ready. */
export function expectedKernelSeats(specPath: string): string[] | null {
  try {
    const raw = RigSpecCodec.parse(readFileSync(specPath, "utf-8")) as { pods?: unknown } | null;
    if (!raw || !Array.isArray(raw.pods)) return null;
    const seats: string[] = [];
    for (const pod of raw.pods as Array<{ id?: unknown; members?: unknown } | null>) {
      if (typeof pod?.id !== "string" || !Array.isArray(pod.members)) return null;
      for (const member of pod.members as Array<{ id?: unknown } | null>) {
        if (typeof member?.id !== "string") return null;
        seats.push(`${pod.id}.${member.id}`);
      }
    }
    return seats.length > 0 ? seats : null;
  } catch {
    return null;
  }
}

export type ManagedKernel =
  | { kind: "live" | "lost"; rigId: string; seats: string[] }
  | { kind: "stopped" | "stale" | "unknown" };

/** What startup reconcile left of the existing kernel rig, from each seat's newest session:
 *  - live: some seat is still running;
 *  - lost: every seat is detached, which reconcile does to a seat whose tmux session is gone, and
 *    still bound to that session (an unclaimed seat is detached too, but its binding is cleared),
 *    and this start's reconcile detached at least one of them (`detachedAtStart`);
 *  - stale: the same, but no seat was detached by this start: the kernel was already down before it;
 *  - stopped: some seat was stopped on purpose (`rig down kernel` or a seat stop marks it exited);
 *  - unknown: anything else, including more than one current kernel rig or a seat with no session.
 *  Only `lost` is restored, so a deliberate stop survives daemon restarts and a long-gone kernel
 *  doesn't come back with its old conversations. Two kinds of seat are left out: one attached as an external
 *  CLI, whose process OpenRig neither runs nor checks, so its session still reads running after a reboot; and
 *  an unclaimed one, which the restore leaves alone. A kernel with only such seats is read from them. */
export function classifyManagedKernel(rigRepo: RigRepository, sessionRegistry: SessionRegistry,
  detachedAtStart: ReadonlySet<string> = new Set()): ManagedKernel {
  try {
    const rigs = rigRepo.findUnarchivedRigsByName("kernel");
    if (rigs.length !== 1) return { kind: "unknown" };
    const rigId = rigs[0]!.id;
    const nodes = rigRepo.getRig(rigId)?.nodes ?? [];
    if (nodes.length === 0) return { kind: "unknown" };
    const latest = new Map<string, { status: string; createdAt: string; id: string; sessionName: string }>();
    for (const session of sessionRegistry.getSessionsForRig(rigId)) {
      const prior = latest.get(session.nodeId);
      if (!prior || session.createdAt > prior.createdAt || (session.createdAt === prior.createdAt && session.id > prior.id)) {
        latest.set(session.nodeId, session);
      }
    }
    const seats = nodes.map((node) => node.logicalId);
    const restorable = restorableSeats(rigRepo.db, sessionRegistry, nodes);
    const read = restorable.length > 0 ? restorable : nodes;
    const statuses = read.map((node) => latest.get(node.id)?.status ?? null);
    if (statuses.some((status) => status === "running")) return { kind: "live", rigId, seats };
    // Reconcile leaves a lost seat's binding in place; unclaiming a seat (which also marks it
    // detached) clears it and releases ownership. Only seats still bound to their newest session are
    // the daemon's to bring back.
    const stillBound = read.every((node) => {
      const session = latest.get(node.id);
      return !!session && sessionRegistry.getBindingForNode(node.id)?.tmuxSession === session.sessionName;
    });
    if (statuses.every((status) => status === "detached") && stillBound) {
      return read.some((node) => detachedAtStart.has(latest.get(node.id)!.id)) ? { kind: "lost", rigId, seats } : { kind: "stale" };
    }
    if (statuses.some((status) => status === "exited")) return { kind: "stopped" };
    return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}

/** The folder a newly created kernel works in: `<workspace.root>/kernel`, beside the projects (`<workspace.root>/projects`
 *  by default) rather than above them, so the guidance a kernel seat writes in its folder (a Claude seat's CLAUDE.md)
 *  isn't read by the project seats below. It's made here, inside an existing workspace root. When it can't be (a file is
 *  in the way, or there's no workspace root), the kernel works in the workspace root as before, and nothing is refused.
 *  An existing kernel keeps the folders it was created with. */
export function prepareNewKernelCwd(workspaceRoot: string, log: (level: "warn", message: string) => void = defaultLog): string {
  const cwd = nodePath.join(workspaceRoot, "kernel");
  try { mkdirSync(cwd); } catch { /* it's already there, or the workspace root isn't */ }
  try { if (statSync(cwd).isDirectory()) return cwd; } catch { /* nothing there */ }
  log("warn", `kernel-boot: couldn't prepare ${cwd} for the new kernel; it works in ${workspaceRoot}`);
  return workspaceRoot;
}

/** True when a rig named `kernel` already exists in the DB. */
export function kernelAlreadyManaged(rigRepo: RigRepository): boolean {
  const rigs = rigRepo.listRigs();
  return rigs.some((r) => r.name === "kernel");
}

/** The setting `rig setup --providers` records; "" when no choice was recorded, so both providers count. */
function readSelectedProviders(): string {
  try {
    const value = new SettingsStore().resolveOne("provider.selected").value;
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

/** The probe with any provider the person didn't choose marked unavailable. */
export function chosenRuntimes(probe: RuntimeProbeResult, selected: string): RuntimeProbeResult {
  if (!selected) return probe;
  const chosen = selected.split(",");
  return {
    claudeCode: chosen.includes("claude") ? probe.claudeCode : "unavailable",
    codex: chosen.includes("codex") ? probe.codex : "unavailable",
  };
}

/** Choose a rig variant from the auth probe. An unconfirmed sign-in counts: that runtime's seats start and show it. */
export function selectVariant(probe: RuntimeProbeResult): string {
  const claude = probe.claudeCode !== "unavailable", codex = probe.codex !== "unavailable";
  if (claude && codex) return "rig.yaml";
  if (claude) return "rig-claude-only.yaml";
  if (codex) return "rig-codex-only.yaml";
  // Caller is expected to short-circuit before reaching here on the
  // both-unavailable path; defensive default keeps the type narrow.
  return "rig.yaml";
}

/** How one probe command ended: its exit code (null when it didn't exit by itself), output, and whether it ran out of
 *  time or wasn't found. */
export interface ProbeOutcome {
  exitCode: number | null;
  signal?: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  notFound: boolean;
}

const LOGGED_OUT_PHRASES = ["not logged", "not authenticated", "login required"];

/** What `claude auth status` says about Claude for the kernel. On Claude Code 2.1.330 it answers in JSON: exit 0 with
 *  `loggedIn: true` when signed in (a stored login, or `CLAUDE_CODE_OAUTH_TOKEN`), exit 1 with `loggedIn: false` when not.
 *  - Signed in: ok.
 *  - Signed out: unavailable, except when this daemon was started by a command Claude Code ran. Claude Code doesn't pass
 *    `CLAUDE_CODE_OAUTH_TOKEN` to the commands it runs (nor its other credentials under
 *    `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`), so a signed-out answer there doesn't show what the person's terminals, where
 *    the kernel's seats run, are signed in with. That answer is unconfirmed.
 *  - No `claude` on the daemon's PATH: unavailable.
 *  - Anything else (no answer in time, another exit or signal): unconfirmed.
 *  An unconfirmed Claude still starts, and a seat that isn't signed in shows it. */
export function claudeAuthProbeStatus(outcome: ProbeOutcome, startedFromClaudeCode: boolean): { status: RuntimeAuthStatus; note?: string } {
  if (outcome.notFound) return { status: "unavailable" };
  let loggedIn: unknown;
  try { loggedIn = (JSON.parse(outcome.stdout) as { loggedIn?: unknown } | null)?.loggedIn; } catch { /* a text answer */ }
  const text = `${outcome.stdout}\n${outcome.stderr}`.toLowerCase();
  const signedOut = (outcome.exitCode === 0 || outcome.exitCode === 1)
    && (loggedIn === false || LOGGED_OUT_PHRASES.some((phrase) => text.includes(phrase)));
  const unconfirmed = (why: string) => ({ status: "unconfirmed" as const,
    note: `Claude's sign-in wasn't confirmed: ${why}. The kernel starts Claude anyway. Its seats open in new terminals, which need a Claude login of their own: a stored login, or CLAUDE_CODE_OAUTH_TOKEN exported in your shell's startup files. \`rig status\` shows, for each seat, a sign-in failure, a finished turn, or that OpenRig can't tell yet, as a seat still on its first turn reads, and gives the way to recover a seat whose sign-in failed.` });
  if (signedOut) {
    return startedFromClaudeCode
      ? unconfirmed("this daemon was started by a command Claude Code ran, and Claude Code doesn't pass CLAUDE_CODE_OAUTH_TOKEN to those, so `claude auth status` here can't see a token login")
      : { status: "unavailable" };
  }
  if (outcome.exitCode === 0) return { status: "ok" };
  return unconfirmed(outcome.timedOut ? "`claude auth status` didn't answer within 5 s"
    : `\`claude auth status\` ended with ${outcome.signal ? `signal ${outcome.signal}` : `exit ${outcome.exitCode ?? "?"}`}`);
}

/** Default auth probe — shells out to the runtime CLIs. */
export async function defaultProbeRuntimes(opts: { startedFromClaudeCode?: boolean } = {}): Promise<RuntimeProbeResult> {
  const { exec, execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execAsync = promisify(exec);
  const execFileAsync = promisify(execFile);

  async function runProbe(cmd: string): Promise<ProbeOutcome> {
    try {
      const run = async () => {
        if (process.platform !== "win32") return execAsync(cmd, { timeout: 5000 });
        // These are the three fixed probe commands below. Native npm entries
        // run without cmd, inside the same owned Job as other temporary probes.
        const [name, ...args] = cmd.split(" ");
        const selected = resolveWindowsProviderCommand(name as "claude" | "codex", process.env);
        const launch = prepareWindowsJobProcess(selected.command, [...selected.prefix, ...args], { env: process.env });
        try {
          return await execFileAsync(launch.file, launch.args, { ...launch.options,
            timeout: 5000, killSignal: "SIGKILL", encoding: "utf8" });
        } finally { launch.dispose(); }
      };
      const { stdout, stderr } = await run();
      return { exitCode: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false, notFound: false };
    } catch (error) {
      const e = error as { code?: number | string; killed?: boolean; signal?: string | null; stdout?: unknown; stderr?: unknown };
      // exec reports the exit code as a number; a spawn that failed reports an errno string. 127 is the shell's "not found".
      const exitCode = typeof e.code === "number" ? e.code : null;
      return { exitCode, signal: e.signal ?? null, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? ""),
        timedOut: e.killed === true, notFound: e.code === "ENOENT" || exitCode === 127 };
    }
  }

  // Codex's reading is unchanged: any logged-out phrase, failure or timeout keeps it out.
  async function tryProbe(cmd: string): Promise<RuntimeAuthStatus> {
    const outcome = await runProbe(cmd);
    if (outcome.exitCode !== 0) return "unavailable";
    const out = `${outcome.stdout}\n${outcome.stderr}`.toLowerCase();
    return LOGGED_OUT_PHRASES.some((phrase) => out.includes(phrase)) ? "unavailable" : "ok";
  }

  const codexHome = process.env.CODEX_HOME || nodePath.join(os.homedir(), ".codex");
  const [claude, codex] = await Promise.all([
    runProbe("claude auth status").then((outcome) => claudeAuthProbeStatus(outcome, opts.startedFromClaudeCode ?? startedFromClaudeCode())),
    probeCodexReadiness({
      run: tryProbe,
      readConfig: () => {
        try { return readFileSync(nodePath.join(codexHome, "config.toml"), "utf-8"); } catch { return null; }
      },
      env: process.env,
    }),
  ]);

  return { claudeCode: claude.status, codex, ...(claude.note ? { claudeCodeNote: claude.note } : {}) };
}

/** Issue #194 — how the Codex provider selected in `$CODEX_HOME/config.toml`
 *  authenticates. Only an explicit provider entry with
 *  `requires_openai_auth = false` and an `env_key` uses its credential
 *  variable. Everything else (no file, a parse error, a legacy top-level
 *  `profile`, a built-in or undeclared provider) keeps the OpenAI login check,
 *  so an unresolved config does not take the env-key shortcut; readiness still follows the login result. Other Codex config layers
 *  (project, system or managed config, requirements, `-c`, `--profile`) are not
 *  resolved here. The CLI's `rig setup` carries the same rule. */
export type CodexProviderAuth =
  | { kind: "openai-login"; unresolved?: string }
  | { kind: "env-key"; providerId: string; envKey: string };

export function selectCodexProviderAuth(configToml: string | null): CodexProviderAuth {
  if (configToml === null) return { kind: "openai-login" };
  let config: Record<string, unknown>;
  try {
    config = parseToml(configToml) as Record<string, unknown>;
  } catch {
    return { kind: "openai-login", unresolved: "config.toml could not be parsed" };
  }
  if (Object.hasOwn(config, "profile")) {
    return { kind: "openai-login", unresolved: "config.toml selects a legacy profile, which is not resolved here" };
  }
  const providerId = config["model_provider"];
  const providers = config["model_providers"];
  if (typeof providerId !== "string" || !providers || typeof providers !== "object" || !Object.hasOwn(providers, providerId)) {
    return { kind: "openai-login" };
  }
  const entry = (providers as Record<string, unknown>)[providerId];
  if (!entry || typeof entry !== "object") return { kind: "openai-login" };
  const { requires_openai_auth: requiresOpenAiAuth, env_key: envKey } = entry as Record<string, unknown>;
  if (requiresOpenAiAuth !== false || typeof envKey !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) {
    return { kind: "openai-login" };
  }
  return { kind: "env-key", providerId, envKey };
}

/** Codex half of the kernel runtime probe. An env-key provider is ready when
 *  its variable is nonblank and the executable answers; this is local
 *  credential availability, not a remote authentication or inference check. */
export async function probeCodexReadiness(deps: {
  run: (cmd: string) => Promise<RuntimeAuthStatus>;
  readConfig: () => string | null;
  env: Record<string, string | undefined>;
}): Promise<RuntimeAuthStatus> {
  const auth = selectCodexProviderAuth(deps.readConfig());
  if (auth.kind === "openai-login") return deps.run("codex login status");
  if (!readPlatformEnv(deps.env, auth.envKey)?.trim()) return "unavailable";
  return deps.run("codex --version");
}

/** Honest 3-part-error message for the auth-block path. Per IMPL-PRD
 *  §6.3 + the building-agent-software skill discipline. */
export function authBlockMessage(selected = ""): string {
  if (selected) {
    const login = selected.split(",").map((p) => p === "claude" ? "`claude auth login`" : "`codex login`").join(" or ");
    return [
      `Error: Kernel rig cannot boot — no provider chosen at setup (${selected}) is authenticated.`,
      `Reason: provider.selected is ${selected} (saved by rig setup --providers or rig config set, or OPENRIG_PROVIDER_SELECTED in the daemon's environment), and the kernel uses only chosen providers.`,
      `Fix: Run ${login}, or change the choice with rig setup --providers or rig config set provider.selected (a daemon environment value overrides both). Then run \`rig daemon start\`. If OpenRig is already running, that starts the team without stopping it.`,
    ].join("\n");
  }
  return [
    "Error: Kernel rig cannot boot — no AI runtime is authenticated.",
    "Reason: Kernel rig requires at least one of Claude Code or Codex authenticated. Both are unavailable.",
    "Fix: Run `claude auth login` to sign in to Claude Code, or `codex login` to sign in to Codex. Then run `rig daemon start`. If OpenRig is already running, that starts the team without stopping it.",
  ].join("\n");
}

function defaultLog(level: "info" | "warn" | "error", message: string): void {
  if (level === "error") console.error(message);
  else if (level === "warn") console.warn(message);
  else console.log(message);
}
