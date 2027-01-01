// OPR.0.3.4.1 — rig start: one-command recovery orchestrator.
// Sequences existing primitives: daemon-start -> kernel auto-boot observe ->
// candidate listing (restore-usable snapshots) -> picker/flags ->
// per-rig restore (slice-02 /api/up) + reconcile (slice-03). Re-codes nothing.

import { Command } from "commander";
import { DaemonClient, DaemonConnectionError } from "../client.js";
import {
  getDaemonStatus,
  getDaemonUrl,
  startDaemon,
  waitForKernelReady,
  skippedKernelMessage,
  kernelStartupFailed,
  kernelEntranceMessage,
  type LifecycleDeps, daemonStatusGuard } from "../daemon-lifecycle.js";
import { shouldAutoStartDaemon } from "../daemon-reachability.js";
import { freshSeatCommand, launchFreshSeat } from "../fresh-seat-command.js";
import { attentionLines, checkKernelAttention, kernelSignInConfirmed, withoutContinueAdvice, type AttentionCheck } from "../seat-attention.js";
import { realDeps } from "./daemon.js";
import { DAEMON_RESTART_HINT } from "../daemon-restart-hint.js";
import type { StatusDeps } from "./status.js";

const LONG_RUNNING_UP_TIMEOUT_MS = 120_000;
const KERNEL_WAIT_MS = 60_000;

interface RigSummary {
  id: string;
  name: string;
  nodeCount?: number;
  lifecycleState?: string;
  // Includes intentional stops for restore selection; absent on older daemons.
  restoreLifecycleState?: string;
}

interface PlanPreviewNode {
  logicalId: string;
  intendedAction: string;
  reason?: string;
  restoreCommand?: string;
  // OPR.0.4.3.20 FR-6 — per-seat token truth on the wire (rig start's picker
  // only aggregates intendedAction; `rig up --plan` renders these per seat).
  tokenState?: "present" | "missing" | "stale" | "unverified";
  provenance?: string | null;
  lastVerified?: string | null;
  freshRequired?: boolean;
  runtimePrompt?: string;
}

interface PlanPreviewResponse {
  status: string;
  mode: string;
  rigId: string;
  rigName: string;
  snapshot: { id: string; kind: string; createdAt: string } | null;
  wouldCaptureCurrentState: boolean;
  nodes: PlanPreviewNode[];
  mutated: boolean;
}

export interface StartCandidate {
  rigId: string;
  rigName: string;
  lifecycleState: string;
  nodeCount: number;
  lastActivity: string | null;
  preview: PlanPreviewResponse | null;
  /** What the seats say about the last stop; read only under `--last`, where `down` is kept down. */
  lastStop: LastStopState | null;
}

/**
 * `down`: at least one seat was launched and every launched seat carries the recorded stop
 * intent (`intentionallyStopped`, set by `rig down` and `rig seat stop`).
 * `was_running`: anything else, including a plain `exited` without the intent, a seat the boot
 * reconciler marked `detached` when tmux was lost, and a daemon that does not report the intent.
 * `unknown`: the seat statuses could not be read.
 */
export type LastStopState = "was_running" | "down" | "unknown";

/**
 * A rig the candidate preview answered 404 for: the daemon has nothing it will restore the rig from
 * (`no_snapshot`, with `blockers` saying why current state can't stand in), or the rig is gone. Not a
 * failed preview (those are `previewErrors`), and never silent.
 * `neverLaunched`: none of its seats has ever had a session, so there is nothing to restore.
 */
export interface LeftOutRig {
  rigId: string;
  rigName: string;
  code: string;
  message: string;
  blockers?: string[];
  neverLaunched?: true;
}

export function lastStopState(nodes: unknown): LastStopState {
  if (!Array.isArray(nodes)) return "unknown";
  let launched = 0;
  let allStoppedOnPurpose = true;
  for (const node of nodes) {
    if (!node || typeof node !== "object" || !("sessionStatus" in node)) return "unknown";
    const { sessionStatus, intentionallyStopped } = node as { sessionStatus: unknown; intentionallyStopped?: unknown };
    if (sessionStatus !== null && typeof sessionStatus !== "string") return "unknown";
    if (intentionallyStopped !== undefined && typeof intentionallyStopped !== "boolean") return "unknown";
    if (sessionStatus === null) continue; // never launched: neutral
    launched++;
    if (intentionallyStopped !== true) allStoppedOnPurpose = false;
  }
  return launched > 0 && allStoppedOnPurpose ? "down" : "was_running";
}

/** True only when the seats were read and none has ever had a session; an unreadable answer is false. */
async function seatsNeverLaunched(client: DaemonClient, rigId: string): Promise<boolean> {
  try {
    const res = await client.get<unknown>(`/api/rigs/${encodeURIComponent(rigId)}/nodes`);
    return res.status === 200 && Array.isArray(res.data)
      && res.data.every((node) => !!node && typeof node === "object" && "sessionStatus" in node && (node as { sessionStatus: unknown }).sessionStatus === null);
  } catch {
    return false;
  }
}

/** Default interactive [y/N] prompt (same shape as up.ts, reused for the TTY path). */
async function defaultPromptYesNo(question: string): Promise<boolean> {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<boolean>((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

/** Minimal spacebar multi-select picker for TTY (NET-NEW, lightweight). */
async function multiSelectPicker(items: Array<{ label: string; value: string; checked: boolean }>): Promise<string[]> {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.close();

  const { createInterface } = readline;
  return new Promise<string[]>((resolve) => {
    const state = items.map((item) => ({ ...item }));
    let cursor = 0;

    const render = () => {
      process.stdout.write("\x1b[?25l");
      for (let i = 0; i < state.length; i++) {
        const prefix = i === cursor ? ">" : " ";
        const check = state[i]!.checked ? "[x]" : "[ ]";
        process.stdout.write(`\r${prefix} ${check} ${state[i]!.label}\n`);
      }
      process.stdout.write(`\r  (space=toggle, enter=confirm, a=all, n=none)\n`);
      process.stdout.write(`\x1b[${state.length + 1}A`);
    };

    render();

    if (!process.stdin.isTTY) {
      resolve(state.filter((s) => s.checked).map((s) => s.value));
      return;
    }

    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener("data", onData);
      process.stdout.write(`\x1b[${state.length + 1}B\r`);
      process.stdout.write("\x1b[?25h");
    };

    const onData = (buf: Buffer) => {
      const key = buf.toString();
      if (key === " ") {
        state[cursor]!.checked = !state[cursor]!.checked;
        render();
      } else if (key === "\r" || key === "\n") {
        cleanup();
        resolve(state.filter((s) => s.checked).map((s) => s.value));
      } else if (key === "\x1b[A" || key === "k") {
        cursor = Math.max(0, cursor - 1);
        render();
      } else if (key === "\x1b[B" || key === "j") {
        cursor = Math.min(state.length - 1, cursor + 1);
        render();
      } else if (key === "a") {
        state.forEach((s) => { s.checked = true; });
        render();
      } else if (key === "n") {
        state.forEach((s) => { s.checked = false; });
        render();
      } else if (key === "\x03") {
        cleanup();
        process.exitCode = 130;
        resolve([]);
      }
    };
    process.stdin.on("data", onData);
  });
}

export interface StartDeps extends StatusDeps {
  promptYesNo?: (question: string) => Promise<boolean>;
  /** Test seam (mirrors upCommand's): inject the preflight exec so auto-start tests
   *  never run real system commands. */
  preflightExec?: (cmd: string) => Promise<string>;
}

export function startCommand(depsOverride?: StartDeps): Command {
  const cmd = new Command("start")
    .description("Start the daemon, verify kernel, and restore rigs that were last running")
    .addHelpText("after", `
Examples:
  rig start                         Interactive: daemon + kernel + pick-and-restore
  rig start --last                  Headless: restore everything that was running, except rigs stopped on purpose
  rig start --all                   Headless: restore all rigs with restore-usable snapshots
  rig start --rigs prod-rig dev-rig Headless: restore only the named rigs
  rig start --last --concurrency 2  Keep up to two restore requests outstanding
  rig start --last --fresh dev.impl@prod-rig  Restore this seat with a fresh conversation

When the daemon is restoring a kernel a reboot left down, rig start goes on to
your other rigs. Exit 0 then does not mean the kernel is ready (check rig
status); a restore that returned without a ready kernel exits 1.

Concurrency limits requests outstanding in this command. A timed-out request
may keep running in the daemon; check rig ps before retrying.

--last restores a rig unless every seat it launched was stopped on purpose. A
rig taken down with rig down before OpenRig 0.6.12, or whose seats exited or
were lost without rig down, counts as last running: run rig down <rig> once
(its id when names are shared) and --last keeps it down. --last never selects
the kernel; under --no-kernel its automatic restore is skipped too, so bring it
back with rig up kernel --existing.

A rig the daemon has nothing to restore from is left out and named, with the
daemon's reason (leftOut in --json; neverLaunched when none of its seats has
ever run). Left-out rigs don't change the exit code.
`);
  const getDepsF = (): StartDeps =>
    depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .option("--last", "Headless: restore all rigs that were last running; a rig stopped on purpose (with rig down or rig seat stop) stays down (zero prompts)")
    .option("--all", "Headless: restore all rigs with restore-usable snapshots (zero prompts)")
    .option("--rigs <names...>", "Headless: restore only the named rigs (zero prompts)")
    .option("--concurrency <n>", "Maximum outstanding restore requests (default: 1)", "1")
    .option("--fresh <seats...>", "Fresh-prime only named logical-id@rig seats instead of resuming them")
    .option("--json", "JSON output for agents")
    .action(async (opts: { last?: boolean; all?: boolean; rigs?: string[]; fresh?: string[]; concurrency: string; json?: boolean }) => {
      if (!/^[1-9]\d*$/.test(opts.concurrency) || !Number.isSafeInteger(Number(opts.concurrency))) {
        console.error("--concurrency must be a positive integer.");
        process.exitCode = 1;
        return;
      }
      const concurrency = Number(opts.concurrency);
      const deps = getDepsF();

      // ---- PHASE 1: ensure daemon is running ----
      let status = await getDaemonStatus(deps.lifecycleDeps);
      // A busy daemon of this home gets the request instead of a start attempt (shouldAutoStartDaemon).
      if (shouldAutoStartDaemon(status)) {
        if (!opts.json) console.log("Starting daemon...");
        try {
          const { ConfigStore } = await import("../config-store.js");
          const configStore = new ConfigStore();
          const resolvedConfig = configStore.resolve();
          const { SystemPreflight } = await import("../system-preflight.js");
          const { execSync } = await import("node:child_process");
          const { OPENRIG_DIR, resolveBindIntent } = await import("../daemon-lifecycle.js");
          // S20 (r2 repair): the SHARED dedicated-intent seam reads daemon.host from
          // the FILE layer so injected OPENRIG_HOST cannot hide it (#5009). Env-only
          // routing never creates bind intent; flag-less auto-start honors only the
          // file declaration or OPENRIG_BIND_HOST.
          const hostForDaemon = resolveBindIntent({
            flagHost: undefined,
            envBindHost: process.env["OPENRIG_BIND_HOST"],
            fileConfigHost: configStore.resolveFileValue("daemon.host") as string | undefined,
          }).host;
          const preflight = new SystemPreflight({
            exec: depsOverride?.preflightExec ?? (async (cmd: string) =>
              execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] })),
            configStore,
            getDaemonStatus: () => getDaemonStatus(deps.lifecycleDeps),
            openrigHome: OPENRIG_DIR,
          });
          const preflightResult = await preflight.run({ host: hostForDaemon });
          if (!preflightResult.ready) {
            for (const check of preflightResult.checks.filter((c) => !c.ok)) {
              console.error(`  ${check.name}: ${check.error}`);
              if (check.fix) console.error(`    Fix: ${check.fix}`);
            }
            process.exitCode = 1;
            return;
          }
          await startDaemon({
            port: resolvedConfig.daemon.port,
            host: hostForDaemon,
            db: resolvedConfig.db.path,
            transcriptsEnabled: resolvedConfig.transcripts.enabled,
            transcriptsPath: resolvedConfig.transcripts.path,
            workspaceRoot: resolvedConfig.workspace.root,
            contextRoot: resolvedConfig.context.root,
            skillsRoot: resolvedConfig.skills.root,
            topologyRoot: resolvedConfig.topology.root,
            readinessWaitSeconds: resolvedConfig.daemon.startReadinessWaitSeconds,
          }, deps.lifecycleDeps);
          status = await getDaemonStatus(deps.lifecycleDeps);
        } catch (err) {
          console.error(`Daemon start failed: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 2;
          return;
        }
      }

      if (!daemonStatusGuard(status)) return;

      const baseUrl = getDaemonUrl(status);
      const client = deps.clientFactory(baseUrl);

      // ---- PHASE 2: kernel invariant — verify/await kernel readiness ----
      if (!opts.json) console.log("Waiting for kernel...");
      const kernelResult = await waitForKernelReady(baseUrl, KERNEL_WAIT_MS);
      // Restoring an existing kernel a reboot left down: before that restore existed the kernel read
      // `skipped` here and start went on to the other rigs, so it still does, saying what it saw.
      let kernelRestore: { state: "restoring" | "failed"; kernelState: string | null; detail: string | null } | undefined;
      // #5275: a kernel that failed with its Claude sign-in unconfirmed has each Claude seat checked. Its detail drops the advice to
      // continue a seat whose sign-in failed, and the seat lines printed after it give that seat's one recovery, the fresh launch.
      const failedSignIn = async (): Promise<{ detail: string; lines: string[] }> => {
        const check = kernelResult.signInUnconfirmed ? await checkKernelAttention(client) : null;
        const detail = kernelResult.detail ? withoutContinueAdvice(kernelResult.detail, check?.signIn?.signedOut ?? []) : "";
        return { detail: detail || "none",
          lines: check ? [`  ${kernelResult.signInUnconfirmed}`, ...attentionLines(check, "pane").map(line => `  ${line}`)] : [] };
      };
      if (!kernelResult.ok && kernelResult.entrance) {
        // OPENRIG_URL's entrance (a sign-in door) stopped the wait, so this says nothing about the kernel: name the entrance. It comes
        // first, since a restore an earlier poll read is no longer known.
        console.error(kernelEntranceMessage(kernelResult.entrance));
        process.exitCode = 1;
        return;
      } else if (!kernelResult.ok && kernelResult.existingRestore) {
        // The restore returned without a ready kernel (errors, or seats that did not come up).
        const failed = kernelResult.existingRestore === "finished" || kernelResult.kernelState === "bootstrap_failed";
        kernelRestore = { state: failed ? "failed" : "restoring", kernelState: kernelResult.kernelState, detail: kernelResult.detail };
        if (failed) {
          const { detail, lines } = await failedSignIn();
          kernelRestore.detail = detail === "none" ? null : detail;
          console.error(`Kernel restore did not bring the kernel up: state=${kernelResult.kernelState ?? "unknown"}, detail=${detail}`);
          for (const line of lines) console.error(line);
          console.error("Recover it with: rig up kernel --existing");
          process.exitCode = 1;
        } else if (!opts.json) {
          // Not a failure: --json carries it as kernelRestore.
          console.error(`Kernel is still restoring and not ready yet (state=${kernelResult.kernelState ?? "unknown"}). Check it with: rig status`);
        }
        if (!opts.json) console.log("Continuing with your other rigs.");
      } else if (!kernelResult.ok) {
        if (kernelResult.kernelState === "skipped") {
          // This command does not restore a kernel the daemon skipped; say why, and the way back.
          if (!opts.json) console.log(skippedKernelMessage(kernelResult.detail));
        } else {
          const terminalFailure = kernelStartupFailed(kernelResult.kernelState);
          const { detail, lines } = await failedSignIn();
          console.error(`${terminalFailure ? "Kernel failed to start" : "Kernel did not report ready before the deadline"}: state=${kernelResult.kernelState ?? "unknown"}, detail=${detail}`);
          for (const line of lines) console.error(line);
          console.error("Cannot proceed to rig restore without a working kernel.");
          // A running daemon boots its kernel only when it starts, so after a failed boot a rerun alone meets the same failure.
          // A boot that started some seats keeps the kernel rig, and a daemon start doesn't boot a kernel that already exists,
          // so those seats come back with `rig up kernel --existing`, which leaves a seat that already runs as it is and restores the
          // rest. A rig list that can't be read doesn't say whether the kernel rig is still there, so both ways are given, never a guess.
          const kernelRigKept: boolean | "unknown" = !terminalFailure ? false : await client.get<RigSummary[]>("/api/rigs/summary")
            .then((res) => res.status === 200 && Array.isArray(res.data) ? res.data.some((rig) => rig?.name === "kernel") : "unknown" as const)
            .catch(() => "unknown" as const);
          console.error(!terminalFailure ? "Fix: resolve the kernel issue, then rerun: rig start"
            : kernelRigKept === true
              ? "Fix: deal with the kernel's reason above, then bring its seats back with `rig up kernel --existing` (its rig is still there, and a "
                + "kernel that already exists comes back that way, not with a daemon restart). A seat that already runs is left as it is and named. "
                + "Check the seats with `rig ps --nodes --rig kernel`. Then rerun: rig start"
              : kernelRigKept === "unknown"
                ? "Fix: deal with the kernel's reason above. Whether the kernel rig is still there couldn't be read: check with "
                  + "`rig ps --nodes --rig kernel`. If it's listed, bring its seats back with `rig up kernel --existing` (a seat that already "
                  + "runs is left as it is and named). If it isn't "
                  + `listed, restart the daemon to boot the kernel again (${DAEMON_RESTART_HINT}). Then rerun: rig start`
                : `Fix: deal with the kernel's reason above, then restart the daemon to boot the kernel again (${DAEMON_RESTART_HINT}), and rerun: rig start`);
          process.exitCode = 1;
          return;
        }
      }
      // The kernel started Claude while its sign-in check couldn't decide: its seats having started doesn't show they can work. Each
      // Claude seat is checked; the kernel reads as ready only once every one has answered a turn (--json: kernelSignIn).
      let kernelSignIn: { claudeSignIn: "confirmed" | "unconfirmed"; note: string; attention: AttentionCheck } | undefined;
      if (kernelResult.ok && kernelResult.signInUnconfirmed) {
        const attention = await checkKernelAttention(client);
        kernelSignIn = { claudeSignIn: kernelSignInConfirmed(attention.signIn) ? "confirmed" : "unconfirmed", note: kernelResult.signInUnconfirmed, attention };
      }
      if (kernelResult.ok && !opts.json) {
        if (kernelSignIn?.claudeSignIn === "unconfirmed") {
          console.log("Kernel started, but its Claude seats' sign-in isn't confirmed.");
          console.log(`  ${kernelSignIn.note}`);
        } else {
          console.log("Kernel ready.");
        }
        for (const line of kernelSignIn ? attentionLines(kernelSignIn.attention, "pane") : []) console.log(`  ${line}`);
      }

      // Verify UI is actually serving before announcing the URL.
      let uiUrl: string | null = null;
      try {
        // Bounded like any request: a daemon that never answers must not hold the start here.
        const healthRes = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(5_000) });
        if (healthRes.ok) {
          uiUrl = baseUrl;
        }
      } catch { /* UI not serving yet — degrade gracefully */ }
      if (uiUrl && !opts.json) {
        console.log(`UI: ${uiUrl}`);
      }

      // ---- PHASE 3: list last-running candidates ----
      let allSummaries: RigSummary[];
      try {
        const res = await client.get<RigSummary[]>("/api/rigs/summary");
        if (res.status !== 200) throw new Error(`Daemon returned HTTP ${res.status}`);
        allSummaries = res.data ?? [];
      } catch (err) {
        console.error(`Failed to list rigs: ${err instanceof Error ? err.message : String(err)}. Daemon may not be ready.`);
        process.exitCode = 1;
        return;
      }

      // Guard BLOCKING f359e3a3: use the id-based Explorer route for candidate
      // preview (POST /api/rigs/:id/up with plan:true) instead of the name-based
      // POST /api/up which 409s on same-name rigs and silently drops them.
      const candidates: StartCandidate[] = [];
      // Guard BLOCKING bfed4ce3: track preview errors so they are not collapsed
      // into a clean empty-candidate result.
      const previewErrors: Array<{ rigId: string; rigName: string; code: string; message: string }> = [];
      // Not errors: the run still succeeds. Only --last adds them (seat_status_unreadable).
      const warnings: Array<{ rigId: string; rigName: string; code: string; message: string }> = [];
      // Rigs the daemon will not restore (a 404 preview), each with the daemon's reason.
      const leftOut: LeftOutRig[] = [];
      // --all wins over --last; only --last reads the seats.
      const lastOnly = Boolean(opts.last && !opts.all);
      const rigLabelOf = (rigId: string, rigName: string) =>
        allSummaries.filter(r => r.name === rigName).length > 1 ? `${rigName} (${rigId})` : rigName;
      for (const rig of allSummaries) {
        if (rig.name === "kernel") continue;
        const lifecycleState = rig.restoreLifecycleState ?? rig.lifecycleState;
        if (lifecycleState === "running") continue;

        try {
          const planRes = await client.post<Record<string, unknown>>(
            `/api/rigs/${encodeURIComponent(rig.id)}/up`,
            { plan: true },
          );
          if (planRes.status === 200 && planRes.data["status"] === "plan") {
            const preview = planRes.data as unknown as PlanPreviewResponse;

            let lastActivity: string | null = null;
            try {
              const rigDetail = await client.get<{ sessions?: Array<{ lastSeenAt?: string | null }> }>(`/api/rigs/${rig.id}`);
              const sessions = rigDetail.data?.sessions ?? [];
              const dates = sessions.map((s) => s.lastSeenAt).filter((d): d is string => !!d).sort();
              lastActivity = dates.length > 0 ? dates[dates.length - 1]! : null;
            } catch { /* degrade: lastActivity stays null */ }

            let lastStop: LastStopState | null = null;
            if (lastOnly) {
              lastStop = "unknown";
              try {
                const nodesRes = await client.get<unknown>(`/api/rigs/${encodeURIComponent(rig.id)}/nodes`);
                if (nodesRes.status === 200) lastStop = lastStopState(nodesRes.data);
              } catch { /* lastStop stays unknown; --last restores the rig with a warning */ }
            }

            candidates.push({
              rigId: rig.id,
              rigName: rig.name,
              lifecycleState: lifecycleState ?? "unknown",
              nodeCount: rig.nodeCount ?? 0,
              lastActivity,
              preview,
              lastStop,
            });
          } else if (planRes.status === 404) {
            // Not a candidate, but named with the daemon's reason: a rig that was running and can't be restored
            // must not read the same as no rig at all.
            const data = (planRes.data ?? {}) as Record<string, unknown>;
            const entry: LeftOutRig = { rigId: rig.id, rigName: rig.name, code: String(data["code"] ?? "http_404"), message: String(data["error"] ?? "not found") };
            const blockers = (Array.isArray(data["blockers"]) ? data["blockers"] : [])
              .map((b: unknown) => typeof b === "string" ? b : (b as { message?: unknown } | null)?.message)
              .filter((b): b is string => typeof b === "string" && b.length > 0);
            if (blockers.length > 0) entry.blockers = blockers;
            if (await seatsNeverLaunched(client, rig.id)) entry.neverLaunched = true;
            leftOut.push(entry);
            if (!opts.json) {
              const label = rigLabelOf(rig.id, rig.name);
              if (entry.neverLaunched) console.error(`  ${label}: nothing to restore (none of its seats has ever run), left out.`);
              else {
                console.error(`  ${label}: left out, not restored -- ${entry.message} (${entry.code})`);
                for (const blocker of entry.blockers ?? []) console.error(`    ${blocker}`);
              }
            }
          } else {
            const code = String(planRes.data["code"] ?? `http_${planRes.status}`);
            const errorText = String(planRes.data["error"] ?? "preview failed");
            previewErrors.push({ rigId: rig.id, rigName: rig.name, code, message: errorText });
            if (!opts.json) console.error(`  ${rig.name}: candidate preview failed -- ${errorText} (${code})`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          previewErrors.push({ rigId: rig.id, rigName: rig.name, code: "transport_error", message: msg });
          if (!opts.json) console.error(`  ${rig.name}: candidate preview unavailable (transport error)`);
        }
      }

      if (candidates.length === 0 && !opts.fresh?.length) {
        if (opts.json) {
          console.log(JSON.stringify({
            status: previewErrors.length > 0 ? "started_with_errors" : "started",
            candidates: [],
            keptDown: lastOnly ? [] : undefined,
            restoredRigs: [],
            previewErrors: previewErrors.length > 0 ? previewErrors : undefined,
            leftOut: leftOut.length > 0 ? leftOut : undefined,
            kernelRestore, kernelSignIn,
          }));
        } else {
          const notRestored = leftOut.filter((entry) => !entry.neverLaunched).length;
          if (previewErrors.length > 0) {
            console.error(`${previewErrors.length} rig(s) failed preview (see errors above). Some candidates may be missing.`);
          } else if (notRestored > 0) {
            console.log(`${kernelRestore ? "Daemon is up. No other rig" : "Daemon and kernel are up. No rig"} restored: ${notRestored} rig(s) left out (see above).`);
          } else {
            console.log(kernelRestore ? "Daemon is up. No other rigs to restore." : "Daemon and kernel are up. No rigs to restore.");
          }
        }
        if (previewErrors.length > 0) process.exitCode = 1;
        return;
      }

      // ---- PHASE 4: selection (id-grounded, rev1 BLOCKING b4c6ada4) ----
      let selectedCandidates: StartCandidate[];
      // --last keeps down a rig whose every launched seat carries the recorded stop intent, and
      // names the command that brings it back. Any other rig, including one whose seats could not
      // be read (a warning, not an error), is restored as --all would. --all and --rigs restore all.
      const keptDown = lastOnly ? candidates.filter((c) => c.lastStop === "down") : [];
      if (opts.all) {
        selectedCandidates = [...candidates];
      } else if (opts.last) {
        selectedCandidates = candidates.filter((c) => c.lastStop !== "down");
        for (const c of candidates.filter((x) => x.lastStop === "unknown")) {
          const message = "selected for restore because its seat statuses could not be read";
          warnings.push({ rigId: c.rigId, rigName: c.rigName, code: "seat_status_unreadable", message });
          if (!opts.json) console.error(`  ${c.rigName}: ${message}`);
        }
        if (!opts.json) {
          for (const c of keptDown) console.log(`  ${c.rigName}: stopped on purpose (with rig down or rig seat stop), so --last leaves it down. Bring it back: ${restoreCommand(c)}`);
        }
      } else if (opts.rigs) {
        selectedCandidates = candidates.filter((c) => opts.rigs!.includes(c.rigName));
        const missing = opts.rigs.filter((n) => !candidates.some((c) => c.rigName === n));
        if (missing.length > 0) {
          console.error(`Rig(s) not found in candidate set: ${missing.join(", ")}`);
          console.error(`Available candidates: ${candidates.map((c) => c.rigName).join(", ")}`);
          process.exitCode = 1;
          return;
        }
      } else {
        // TTY interactive: offer fast default + picker
        const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
        if (!interactive) {
          console.error("No TTY available. Use --last, --all, or --rigs <names> for headless mode.");
          if (opts.json) {
            console.log(JSON.stringify({ status: "started", candidates: candidates.map((c) => ({ rigName: c.rigName, lifecycleState: c.lifecycleState })), restoredRigs: [],
              leftOut: leftOut.length > 0 ? leftOut : undefined, kernelRestore, kernelSignIn }));
          }
          process.exitCode = 1;
          return;
        }

        console.log(`\n${candidates.length} rig(s) were last running:\n`);
        for (const c of candidates) {
          const readiness = summarizeReadiness(c);
          const activity = c.lastActivity ? `last active ${c.lastActivity}` : "";
          console.log(`  ${c.rigName}  (${c.nodeCount} seats, ${c.lifecycleState}${activity ? ", " + activity : ""})  ${readiness}`);
        }
        console.log("");

        const ask = depsOverride?.promptYesNo ?? defaultPromptYesNo;
        const restoreAll = await ask(`Restore all ${candidates.length} rig(s)? [Y/pick] `);

        if (restoreAll) {
          selectedCandidates = [...candidates];
        } else {
          const pickedIds = await multiSelectPicker(
            candidates.map((c) => ({
              label: `${c.rigName}  (${c.nodeCount} seats, ${c.lifecycleState})  ${summarizeReadiness(c)}`,
              value: c.rigId,
              checked: true,
            })),
          );
          selectedCandidates = candidates.filter((c) => pickedIds.includes(c.rigId));
        }
      }

      if (selectedCandidates.length === 0 && !opts.fresh?.length) {
        if (!opts.json) console.log("No rigs selected for restore.");
        else if (lastOnly) {
          console.log(JSON.stringify({
            status: previewErrors.length > 0 ? "started_with_errors" : "started",
            uiUrl,
            candidates: candidates.map((c) => ({ rigName: c.rigName, lifecycleState: c.lifecycleState })),
            keptDown: keptDown.map(keptDownEntry),
            restoredRigs: [],
            previewErrors: previewErrors.length > 0 ? previewErrors : undefined,
            leftOut: leftOut.length > 0 ? leftOut : undefined,
            kernelRestore, kernelSignIn,
          }));
        }
        if (lastOnly && previewErrors.length > 0) process.exitCode = 1;
        return;
      }

      // Resolve every explicit seat before the first restore. A logical ID may repeat across rigs,
      // and duplicate rig names must not silently fresh-prime more than the person selected.
      const freshByRig = new Map<string, string[]>();
      const skippedFresh: Array<{ rigId: string; rigName: string; logicalId: string; reason: string }> = [];
      const refuseFresh = (message: string) => {
        const error = `${message} No selected rigs were restored.`;
        console.error(error);
        if (opts.json) console.log(JSON.stringify({ status: "started_with_errors", error, restoredRigs: [], previewErrors,
          leftOut: leftOut.length > 0 ? leftOut : undefined, kernelRestore, kernelSignIn,
          // A failed kernel restore's detail is the one failedSignIn already took the sign-in failure's continue advice out of.
          kernelStatus: { state: kernelResult.kernelState, detail: kernelRestore ? kernelRestore.detail : kernelResult.detail } }));
        process.exitCode = 1;
      };
      for (const ref of opts.fresh ?? []) {
        const separator = ref.lastIndexOf("@");
        const logicalId = ref.slice(0, separator), rigName = ref.slice(separator + 1);
        if (separator <= 0 || !rigName || logicalId.includes("@")) { refuseFresh(`Invalid --fresh seat '${ref}'; use logical-id@rig.`); return; }
        const scope = lastOnly ? allSummaries.filter(rig => rig.name !== "kernel")
          : allSummaries.filter(rig => selectedCandidates.some(candidate => candidate.rigId === rig.id) || previewErrors.some(error => error.rigId === rig.id));
        const byId = scope.filter(rig => rig.id === rigName);
        const matches = byId.length ? byId : scope.filter(rig => rig.name === rigName);
        if (matches.length !== 1) {
          refuseFresh(matches.length ? `--fresh rig '${rigName}' is ambiguous: ${matches.map(r => `${r.name} (${r.id})`).join(", ")}. Use a rig id.`
            : `--fresh seat '${ref}' does not name a known selected rig.`);
          return;
        }
        const rig = matches[0]!;
        const previewError = previewErrors.find(error => error.rigId === rig.id);
        if (previewError) { refuseFresh(`--fresh preview for ${rig.name} (${rig.id}) failed: ${previewError.message} (${previewError.code}).`); return; }
        const candidate = candidates.find(c => c.rigId === rig.id);
        if (!candidate && lastOnly && (rig.restoreLifecycleState ?? rig.lifecycleState) === "running") {
          try {
            const nodes = await client.get<Array<{ logicalId: string }>>(`/api/rigs/${encodeURIComponent(rig.id)}/nodes`);
            if (nodes.status !== 200 || !Array.isArray(nodes.data)) throw new Error(`HTTP ${nodes.status}`);
            if (nodes.data.filter(node => node.logicalId === logicalId).length !== 1) { refuseFresh(`--fresh seat '${ref}' is not a unique seat in ${rig.name}.`); return; }
          } catch (err) {
            const reason = `rig already running; seat unverified because lookup failed: ${err instanceof Error ? err.message : String(err)}`;
            if (!skippedFresh.some(s => s.rigId === rig.id && s.logicalId === logicalId)) skippedFresh.push({ rigId: rig.id, rigName: rig.name, logicalId, reason });
            continue;
          }
          if (!skippedFresh.some(s => s.rigId === rig.id && s.logicalId === logicalId)) skippedFresh.push({ rigId: rig.id, rigName: rig.name, logicalId, reason: "rig already running" });
          continue;
        }
        if (!candidate) { refuseFresh(`--fresh preview for ${rig.name} (${rig.id}) was unavailable.`); return; }
        const nodes = candidate.preview?.nodes.filter(node => node.logicalId === logicalId) ?? [];
        if (nodes.length !== 1) { refuseFresh(`--fresh seat '${ref}' is not a unique seat in the selected rig.`); return; }
        if (lastOnly && candidate.lastStop === "down") {
          if (!skippedFresh.some(s => s.rigId === rig.id && s.logicalId === logicalId)) skippedFresh.push({ rigId: rig.id, rigName: rig.name, logicalId, reason: "rig stopped on purpose" });
          continue;
        }
        if (!selectedCandidates.some(c => c.rigId === rig.id)) { refuseFresh(`--fresh seat '${ref}' does not name a selected rig.`); return; }
        const seats = freshByRig.get(candidate.rigId) ?? [];
        if (!seats.includes(logicalId)) seats.push(logicalId);
        freshByRig.set(candidate.rigId, seats);
      }
      if (!opts.json) for (const item of skippedFresh) {
        const label = rigLabelOf(item.rigId, item.rigName);
        console.log(`  ${item.logicalId}@${label}: fresh requested, not applied (${item.reason}).`);
      }

      // ---- PHASE 5: restore each selected rig via id-based route (compose slice-02 path) ----
      if (!opts.json) console.log(`\nRestoring ${selectedCandidates.length} rig(s)...\n`);

      const results: Array<{ rigId: string; rigName: string; status: string; nodes: Array<{ logicalId: string; status: string; error?: string }>; keptDown?: unknown; leftInPlace?: unknown; notStarted?: unknown; error?: string; warnings?: string[]; freshRequestedNotApplied?: string[]; freshOutcomeUnknown?: string[]; followUpFailures?: Array<{ logicalId: string; error: string }> }> = new Array(selectedCandidates.length);
      // Prompts may not overlap even when restores do. Release the next prompt on every exit path.
      let promptTail = Promise.resolve();
      const serializePrompt = async <T>(fn: () => Promise<T>): Promise<T> => {
        const previous = promptTail;
        let release!: () => void;
        promptTail = new Promise<void>(resolve => { release = resolve; });
        await previous;
        try { return await fn(); } finally { release(); }
      };

      const restore = async (candidate: StartCandidate, index: number): Promise<void> => {
        const rigName = candidate.rigName;
        const rigId = candidate.rigId;
        const rigLabel = rigLabelOf(rigId, rigName);

        // Check if the rig is already running (idempotent rerun: reconcile, don't relaunch).
        try {
          const freshSummary = await client.get<RigSummary[]>("/api/rigs/summary");
          const current = (freshSummary.data ?? []).find((r) => r.id === rigId);
          if ((current?.restoreLifecycleState ?? current?.lifecycleState) === "running") {
            const notApplied = freshByRig.get(rigId) ?? [];
            if (!opts.json) await serializePrompt(async () => {
              console.log(`  ${rigLabel}: already running (skipping)`);
              for (const id of notApplied) console.log(`    ${id}: fresh requested, not applied (rig already running).`);
            });
            results[index] = { rigId, rigName, status: "already_running", nodes: [], ...(notApplied.length ? { freshRequestedNotApplied: notApplied } : {}) };
            return;
          }
        } catch { /* proceed with restore attempt */ }

        try {
          // Rev1 BLOCKING b4c6ada4: use id-based route for restore too (not
          // name-based /api/up which 409s on same-name rigs).
          const res = await client.post<Record<string, unknown>>(
            `/api/rigs/${encodeURIComponent(rigId)}/up`,
            { plan: false, ...(freshByRig.has(rigId) ? { freshLogicalIds: freshByRig.get(rigId) } : {}) },
            { timeoutMs: LONG_RUNNING_UP_TIMEOUT_MS },
          );

          // Guard BLOCKING 25661f72: check HTTP status before treating the response
          // as a success. The daemon returns non-2xx JSON payloads (rig_not_stopped,
          // pre_restore_validation_failed, ambiguous_name) without throwing.
          if (res.status >= 400) {
            const code = res.data["code"] as string | undefined;
            const errorText = String(res.data["error"] ?? "restore failed");
            const requested = freshByRig.get(rigId) ?? [];
            const preLaunchRefusal = code === "pre_restore_validation_failed" || code === "rig_not_stopped";
            const restoreWarnings = (res.data["warnings"] as string[] | undefined) ?? [];
            const keptDownSeats = res.data["keptDown"];
            await serializePrompt(async () => { if (code === "pre_restore_validation_failed") {
              console.error(`  ${rigLabel}: restore blocked (pre-validation failed)`);
              const blockers = (res.data["blockers"] as Array<{ message: string; remediation: string }>) ?? [];
              for (const b of blockers) {
                console.error(`    ${b.message}`);
                console.error(`      fix: ${b.remediation}`);
              }
            } else {
              console.error(`  ${rigLabel}: ${errorText} (${code ?? `HTTP ${res.status}`})`);
            }
            if (!opts.json) {
              for (const id of requested) console.log(preLaunchRefusal
                ? `    ${id}: fresh requested, not applied.` : `    ${id}: fresh outcome unknown; inspect the rig before retrying.`);
              if (Array.isArray(keptDownSeats)) {
                for (const seat of keptDownSeats as Array<{ logicalId?: string; reason?: string; restoreCommand?: string }>) {
                  if (!seat?.logicalId) continue;
                  const reason = seat.reason ? `: ${seat.reason}` : ": kept down";
                  const cmd = code !== "service_boot_failed" && seat.restoreCommand ? ` (start with: ${seat.restoreCommand})` : "";
                  console.log(`    ${seat.logicalId}${reason}${cmd}`);
                }
              }
              for (const warning of restoreWarnings) console.log(`    Warning: ${warning}`);
            } });
            results[index] = { rigId, rigName, status: code ?? "error", error: errorText, nodes: [], ...(requested.length ? preLaunchRefusal
              ? { freshRequestedNotApplied: requested } : { freshOutcomeUnknown: requested } : {}),
              ...(keptDownSeats !== undefined ? { keptDown: keptDownSeats } : {}),
              // A restore that failed before any seat still names the seats it left in place and left down without a start.
              ...(res.data["leftInPlace"] !== undefined ? { leftInPlace: res.data["leftInPlace"] } : {}),
              ...(res.data["notStarted"] !== undefined ? { notStarted: res.data["notStarted"] } : {}),
              ...(restoreWarnings.length ? { warnings: restoreWarnings } : {}) };
            return;
          }

          const resStatus = res.data["status"] as string;
          const nodes = (res.data["nodes"] as Array<{ logicalId: string; status: string; error?: string; noStartupContext?: true }>) ?? [];
          const rigResult = res.data["rigResult"] as string | undefined;
          const restoreWarnings = (res.data["warnings"] as string[] | undefined) ?? [];
          const notApplied = (freshByRig.get(rigId) ?? []).filter(id => !nodes.some(node => node.logicalId === id && node.status === "fresh-primed"));

          await serializePrompt(async () => { if (!opts.json) {
            console.log(`  ${rigLabel}: ${rigResult ?? resStatus}`);
            for (const n of nodes) {
              if ((n.status === "awaiting-decision" || n.status === "left_attached") && n.error) {
                console.log(`    ${n.logicalId}: ${n.status} -- ${n.error}`);
              } else {
                console.log(`    ${n.logicalId}: ${n.status}`);
              }
            }
            for (const id of notApplied) console.log(`    ${id}: fresh requested, not applied.`);
            for (const warning of restoreWarnings) console.log(`    Warning: ${warning}`);
          }

          const confirmed: (typeof results)[number] = { rigId, rigName, status: rigResult ?? resStatus, nodes, ...(restoreWarnings.length ? { warnings: restoreWarnings } : {}),
            ...(res.data["keptDown"] !== undefined ? { keptDown: res.data["keptDown"] } : {}),
            ...(res.data["leftInPlace"] !== undefined ? { leftInPlace: res.data["leftInPlace"] } : {}),
            ...(res.data["notStarted"] !== undefined ? { notStarted: res.data["notStarted"] } : {}),
            ...(notApplied.length ? { freshRequestedNotApplied: notApplied } : {}) };
          results[index] = confirmed;
          // Handle the awaiting-decision ASK (compose the slice-02 TTY flow). A seat with no saved startup context can't be
          // started fresh (the launch refuses without it), so it isn't offered; its reason, printed above, says what to do.
          const awaiting = nodes.filter((n) => n.status === "awaiting-decision" && !n.noStartupContext);
          if (awaiting.length > 0) {
            const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) || Boolean(depsOverride?.promptYesNo);
            if (interactive) {
              const ask = depsOverride?.promptYesNo ?? defaultPromptYesNo;
              const accepted: string[] = [];
              for (const n of awaiting) {
                const reason = n.error ?? "original session unresumable";
                const yes = await ask(`    Couldn't resume ${n.logicalId} (reason: ${reason}). Fresh-prime? [y/N] `);
                if (yes) accepted.push(n.logicalId);
              }
              if (accepted.length > 0) {
                // Each accepted seat starts alone, as the printed command does: a whole-rig restore naming it
                // is refused while the siblings this restore resumed are running.
                for (const id of accepted) {
                  let launched: Awaited<ReturnType<typeof launchFreshSeat>>;
                  try { launched = await launchFreshSeat(client, id, rigName); }
                  catch (err) {
                    const error = err instanceof Error ? err.message : String(err);
                    (confirmed.followUpFailures ??= []).push({ logicalId: id, error });
                    console.error(`    ${id}: follow-up fresh launch outcome unknown -- ${error}`);
                    continue;
                  }
                  if (!launched.ok) (confirmed.followUpFailures ??= []).push({ logicalId: id, error: launched.message });
                  // --json keeps stdout for the result; a refusal still reaches stderr.
                  if (opts.json && launched.ok) continue;
                  (launched.ok ? console.log : console.error)(`    ${id}: ${launched.message}`);
                  if (launched.guidance) console.error(`      ${launched.guidance}`);
                }
              } else if (!opts.json) {
                console.log(`    No fresh sessions started for ${rigName}.`);
              }
            } else {
              // Headless: report honestly, no auto-substitute.
              for (const n of awaiting) {
                if (!opts.json) console.error(`    ${n.logicalId}: awaiting-decision -- to fresh-prime: ${freshSeatCommand(n.logicalId, rigName)}`);
              }
            }
          } });

        } catch (err) {
          const requested = freshByRig.get(rigId) ?? [];
          await serializePrompt(async () => { if (results[index]) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`  ${rigLabel}: ${msg}`);
            results[index]!.error = msg;
          } else if (err instanceof DaemonConnectionError) {
            console.error(`  ${rigLabel}: timed out; the daemon may still be processing. Verify with: rig ps`);
            if (!opts.json) for (const id of requested) console.error(`    ${id}: fresh outcome unknown; inspect the rig before retrying.`);
            results[index] = { rigId, rigName, status: "timeout", nodes: [], ...(requested.length ? { freshOutcomeUnknown: requested } : {}) };
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`  ${rigLabel}: ${msg}`);
            if (!opts.json) for (const id of requested) console.error(`    ${id}: fresh outcome unknown; inspect the rig before retrying.`);
            results[index] = { rigId, rigName, status: "error", nodes: [], ...(requested.length ? { freshOutcomeUnknown: requested } : {}) };
          } });
        }
      };
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(concurrency, selectedCandidates.length) }, async () => {
        while (next < selectedCandidates.length) {
          const index = next++;
          await restore(selectedCandidates[index]!, index);
        }
      }));

      if (opts.json) {
        console.log(JSON.stringify({
          status: previewErrors.length > 0 ? "started_with_errors" : "started",
          uiUrl,
          candidates: candidates.map((c) => ({ rigName: c.rigName, lifecycleState: c.lifecycleState })),
          keptDown: lastOnly ? keptDown.map(keptDownEntry) : undefined,
          restoredRigs: results,
          previewErrors: previewErrors.length > 0 ? previewErrors : undefined,
          leftOut: leftOut.length > 0 ? leftOut : undefined,
          kernelRestore, kernelSignIn,
          warnings: warnings.length > 0 ? warnings : undefined,
          skippedFresh: skippedFresh.length ? skippedFresh : undefined,
        }));
      }

      // Exit code: 1 if any rig has non-clean outcome. Include HTTP error codes
      // and non-clean rigResult values (partially_restored, failed, not_attempted).
      const NON_CLEAN_STATUSES = new Set(["timeout", "error", "skipped", "partially_restored", "failed", "not_attempted", "rig_not_stopped", "ambiguous_name", "pre_restore_validation_failed"]);
      const hasFailure = previewErrors.length > 0 || results.some((r) =>
        NON_CLEAN_STATUSES.has(r.status) || !!r.error || !!r.followUpFailures?.length ||
        r.nodes.some((n) => n.status === "failed" || n.status === "awaiting-decision"),
      );
      if (hasFailure) process.exitCode = 1;
    });

  return cmd;
}

function restoreCommand(c: StartCandidate): string {
  return `rig start --rigs ${c.rigName}`;
}

function keptDownEntry(c: StartCandidate): { rigName: string; restoreCommand: string } {
  return { rigName: c.rigName, restoreCommand: restoreCommand(c) };
}

/** The kept-down reason restore gives a drained pool agent. */
const DRAINED_POOL_REASON = "drained pool agent, not started";

/** What restore keeps down, by reason: drained pool agents, and seats stopped before their first start. */
function keptDownText(nodes: PlanPreviewNode[]): string {
  const kept = nodes.filter((n) => n.intendedAction === "kept-down");
  const pool = kept.filter((n) => n.reason === DRAINED_POOL_REASON).length;
  const stoppedAfterStart = kept.filter((n) => n.restoreCommand).length;
  const stopped = kept.length - pool - stoppedAfterStart;
  return [
    ...(pool ? [`${pool} pool ${pool === 1 ? "agent" : "agents"} kept down`] : []),
    ...(stopped ? [`${stopped} ${stopped === 1 ? "seat" : "seats"} stopped before first start, kept down`] : []),
    ...(stoppedAfterStart ? [`${stoppedAfterStart} deliberately stopped ${stoppedAfterStart === 1 ? "seat" : "seats"}, kept down`] : []),
  ].join("; ");
}

export function summarizeReadiness(c: Pick<StartCandidate, "preview">): string {
  if (!c.preview) return "";
  // Attached seats, drained pool agents and seats stopped before their first start are left alone by whole-rig restore.
  const kept = keptDownText(c.preview.nodes);
  const suffix = kept ? `; ${kept}` : "";
  const actions = c.preview.nodes.map((n) => n.intendedAction).filter((a) => a !== "leave-attached" && a !== "kept-down");
  if (actions.length === 0) return kept ? `[${kept}]` : "[left attached]";
  if (actions.every((a) => a === "resume-original")) return `[ready to resume${suffix}]`;
  if (actions.some((a) => a === "awaiting-decision")) return `[will ask before fresh${suffix}]`;
  if (actions.every((a) => a === "fresh-primed")) return `[fresh start${suffix}]`;
  return `[mixed${suffix}]`;
}
