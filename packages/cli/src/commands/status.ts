import { Command } from "commander";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { DaemonClient } from "../client.js";
import {
  getDaemonStatus,
  getDaemonUrl,
  kernelStartupFailed,
  type LifecycleDeps,
  statusBearerChecks,
  statusGuardMessage,
  terminalsDegradedLine,
} from "../daemon-lifecycle.js";
import { readLifecycleDescription } from "../daemon-lifecycle-status.js";
import { realDeps } from "./daemon.js";
import { ConfigStore } from "../config-store.js";
import { attentionLines, checkKernelAttention, kernelSignInConfirmed, withoutContinueAdvice } from "../seat-attention.js";
import { DAEMON_RESTART_HINT } from "../daemon-restart-hint.js";
import { runningVersion } from "../daemon-running-version.js";

export interface StatusDeps {
  lifecycleDeps: LifecycleDeps;
  clientFactory: (baseUrl: string) => DaemonClient;
}

function formatSnapshotAge(snapshotAt: string | null): string {
  if (!snapshotAt) return "none";
  const now = Date.now();
  // Snapshot times are SQLite `datetime('now')` stamps: UTC written without a zone, which Date reads as local time.
  const then = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(snapshotAt)
    ? `${snapshotAt.replace(" ", "T")}Z` : snapshotAt);
  const diffMs = now - then;
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function statusCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("status").description("Show rig status")
    .option("--json", "JSON output");

  cmd.action(async (opts: { json?: boolean }) => {
    const json = opts.json === true;
    // JSON mode: one object, same keys on every path; sections the command did not
    // (or could not) read are null rather than absent.
    const emit = (daemon: Record<string, unknown>, rest: Record<string, unknown> = {}): void => {
      // #3315: `terminals` (whether the daemon reaches its tmux server) is read from healthz, apart from `healthy`.
      // `version`: the installed OpenRig beside the running daemon's (null when it reported none), as rig daemon status says.
      console.log(JSON.stringify({ daemon: { ...daemon, ...(status.databaseWarnings ? { databaseWarnings: status.databaseWarnings } : {}) }, kernel: null, workspaceRoot: null, rigs: null, cmux: null,
        terminals: status.terminals ?? null, version: runningVersion(status.version), ...rest }, null, 2));
    };

    const deps = depsOverride ?? {
      lifecycleDeps: realDeps(),
      clientFactory: (baseUrl: string) => new DaemonClient(baseUrl),
    };

    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!json) for (const warning of status.databaseWarnings ?? []) console.log(`Warning: ${warning}`);

    if (json && status.state !== "running") {
      // reachable: false = positively down (stopped, stale); null = not confirmed (unverified).
      const unverified = status.state === "unverified";
      const life = unverified ? null : readLifecycleDescription();
      emit({
        state: status.state,
        reachable: unverified ? null : false,
        message: statusGuardMessage(status).fact,
        ...(status.pid !== undefined ? { pid: status.pid } : {}),
        ...(status.probeErrorCode ? { probeErrorCode: status.probeErrorCode } : {}),
        // The JSON keeps its two fields; `moved` only decides auto-start.
        ...(status.siblingHint
          ? { siblingHint: { resolvedHome: status.siblingHint.resolvedHome, siblingHome: status.siblingHint.siblingHome } }
          : {}),
        ...(status.otherHome ? { otherHome: status.otherHome } : {}),
        ...(life ? { lifecycle: life } : {}),
        // #4181: a daemon may be running that this read couldn't confirm, so its bearer checks are unknown, not absent.
        ...(unverified ? { bearerChecks: statusBearerChecks(status) } : {}),
      });
      return;
    }

    if (status.state === "stopped" || status.state === "stale") {
      console.log(statusGuardMessage(status).fact); // B8-1b: one language source
      // P7 — crash-surviving lifecycle read: a clean stop recorded stopped_at; its
      // ABSENCE (with a boot record) is a crash/kill-9/power-loss. SQLite survives a
      // dead pid; daemon.json does not — so this reads the db, never daemon.json.
      const life = readLifecycleDescription();
      if (life.kind === "clean-shutdown") {
        console.log(`  cleanly shut down at ${life.stoppedAt}`);
      } else if (life.kind === "no-clean-shutdown") {
        console.log(`  ⚠ no clean shutdown recorded — last seen ${life.lastSeen}`);
      }
      return;
    }

    if (status.state === "unverified") {
      console.log(statusGuardMessage(status).fact);
      if (status.otherHome) console.log(`  ${statusGuardMessage(status).action}`);
      if (status.siblingHint) {
        console.log(`  note: OPENRIG_HOME may be wrong — resolved ${status.siblingHint.resolvedHome}, live sibling ${status.siblingHint.siblingHome}`);
      }
      return;
    }

    // state === "running"
    if (json && status.healthy === false) {
      // The process is up. reachable is true when /healthz answered (a starved loop or a
      // non-OK reply), null when it did not answer at all ("unresponsive"): not confirmed down.
      emit({
        state: "running",
        reachable: status.reason === "unresponsive" ? null : true,
        ...(status.pid !== undefined ? { pid: status.pid } : {}),
        port: status.port,
        healthy: false,
        ...(status.reason ? { reason: status.reason } : {}),
        ...(status.eventLoop ? { eventLoop: status.eventLoop } : {}),
        ...(status.probeErrorCode ? { probeErrorCode: status.probeErrorCode } : {}),
        bearerChecks: statusBearerChecks(status),
      });
      return;
    }
    if (status.healthy === false) {
      console.log(`Daemon running (pid ${status.pid}) but unhealthy — healthz failed`);
      return;
    }

    const client = deps.clientFactory(getDaemonUrl(status));

    // Fetch summary + cmux + kernel readiness
    const [summaryRes, cmuxRes, kernelRes] = await Promise.all([
      client.get<Array<{ id: string; name: string; nodeCount: number; latestSnapshotAt: string | null; latestSnapshotId: string | null }>>("/api/rigs/summary"),
      client.get<{ available: boolean }>("/api/adapters/cmux/status").catch(() => null),
      client.get<{
        kernel_state?: string;
        detail?: string | null;
        error?: string;
        last_boot_failure?: { state: string; detail: string | null; at: string | null } | null;
        sign_in_unconfirmed?: string;
        tmux_server_note?: string;
      }>("/api/kernel/status").catch(() => null),
    ]);
    // The kernel started Claude while its sign-in check couldn't decide: its seats having started doesn't show they can work.
    const signInNote = kernelRes?.status === 200 && typeof kernelRes.data?.sign_in_unconfirmed === "string" && kernelRes.data.sign_in_unconfirmed
      ? kernelRes.data.sign_in_unconfirmed : null;
    // A kernel that failed to boot, or hasn't reached ready in time, keeps the daemon's reason: the state alone doesn't say why.
    const kernelFailure = kernelRes?.status === 200 && (kernelStartupFailed(kernelRes.data?.kernel_state) || kernelRes.data?.kernel_state === "degraded")
      ? { detail: typeof kernelRes.data?.detail === "string" && kernelRes.data.detail ? kernelRes.data.detail : null } : null;
    // What the daemon says about this home's tmux server: one it chose itself at its first kernel boot or kept while its seats
    // run there, and seats that aren't on it. Why, and what to do.
    const tmuxServerNote = kernelRes?.status === 200 && typeof kernelRes.data?.tmux_server_note === "string" && kernelRes.data.tmux_server_note
      ? kernelRes.data.tmux_server_note : null;

    if (json) {
      let workspaceRoot: { value: string | number | boolean; source: string } | null = null;
      try {
        const resolved = new ConfigStore().resolveWithSource("workspace.root");
        workspaceRoot = { value: resolved.value, source: resolved.source };
      } catch {
        // config resolution unavailable - null rather than a guess.
      }
      // A kernel short of ready, or started with Claude's sign-in unconfirmed: its seats that need attention, and any it couldn't
      // check (never read as none). claudeSignIn is "confirmed" only once every Claude seat has answered a turn.
      const attention = kernelRes?.status === 200 && kernelRes.data?.kernel_state && (kernelRes.data.kernel_state !== "ready" || signInNote)
        ? await checkKernelAttention(client) : null;
      const kernel = kernelRes && kernelRes.status === 200 && kernelRes.data?.kernel_state
        ? { state: kernelRes.data.kernel_state,
          ...(kernelFailure ? { detail: kernelFailure.detail && (withoutContinueAdvice(kernelFailure.detail, attention?.signIn?.signedOut ?? []) || null) } : {}),
          lastBootFailure: kernelRes.data.last_boot_failure ?? null,
          ...(tmuxServerNote ? { tmuxServerNote } : {}),
          ...(signInNote ? { claudeSignIn: kernelSignInConfirmed(attention?.signIn) ? "confirmed" : "unconfirmed", signInUnconfirmed: signInNote } : {}),
          ...(attention && (attention.attention.length || attention.unknown.length || attention.signIn) ? { attention } : {}) }
        : { state: kernelRes && kernelRes.status === 503 ? "not_tracked" : "unknown", lastBootFailure: null };
      const daemon = { state: "running", reachable: true, pid: status.pid, port: status.port, healthy: true, bearerChecks: statusBearerChecks(status) };
      if (summaryRes.status !== 200) {
        emit(daemon, { kernel, workspaceRoot, cmux: { available: cmuxRes?.data?.available ?? false }, error: `Failed to fetch rig summary (HTTP ${summaryRes.status})` });
        process.exitCode = 1;
        return;
      }
      emit(daemon, { kernel, workspaceRoot, rigs: summaryRes.data, cmux: { available: cmuxRes?.data?.available ?? false } });
      return;
    }

    console.log(`Daemon running on port ${status.port}`);
    // #3315: the daemon is up; whether its terminals answer is a separate line, shown when one does not.
    const terminalsLine = terminalsDegradedLine(status.terminals);
    if (terminalsLine) console.log(terminalsLine);

    // OPR.0.3.3.04.2 (AC-2): kernel readiness is a DISTINCT signal from daemon
    // health - the kernel rig auto-boots on daemon-start, and a daemon can be up
    // while the kernel is not yet ready (or a kernel agent is unhealthy). Surface
    // it as "here's what's currently true," never as a guarantee that downstream
    // agents are healthy.
    if (kernelRes && kernelRes.status === 200 && kernelRes.data?.kernel_state) {
      // A kernel seat held at a startup prompt or sign-in keeps the kernel short of ready: name it and why. With Claude's sign-in
      // unconfirmed, every Claude seat is checked, and the kernel reads as started until each has answered a turn.
      const check = kernelRes.data.kernel_state !== "ready" || signInNote ? await checkKernelAttention(client) : null;
      const signInOpen = !!signInNote && !kernelSignInConfirmed(check?.signIn);
      // "Started" only for a kernel whose seats started (ready or partial_ready); a failed or unfinished boot keeps its own state.
      const started = kernelRes.data.kernel_state === "ready" || kernelRes.data.kernel_state === "partial_ready";
      console.log(signInOpen && started
        ? `Kernel: started, Claude sign-in unconfirmed (kernel_state=${kernelRes.data.kernel_state}; boots on daemon-start; distinct from daemon health)`
        : `Kernel: ${kernelRes.data.kernel_state} (boots on daemon-start; distinct from daemon health)`);
      if (signInOpen) console.log(`  ${signInNote}`);
      if (tmuxServerNote) console.log(`  ${tmuxServerNote}`);
      if (kernelFailure) {
        // As rig start does (#5275): a seat whose Claude sign-in failed gets its one recovery from the seat lines below, so the
        // reason drops its advice to continue that seat.
        const detail = kernelFailure.detail === null
          ? "The daemon recorded no reason; its log (daemon.log in the OpenRig home) has the boot's lines."
          : withoutContinueAdvice(kernelFailure.detail, check?.signIn?.signedOut ?? []);
        for (const line of detail.split("\n")) {
          if (line.trim()) console.log(`  ${line.trim()}`);
        }
      }
      // #1042: a boot failure every kernel seat has since recovered from is history, shown apart from the state.
      const failure = kernelRes.data.last_boot_failure;
      if (failure) {
        console.log(`  Recovered from an earlier boot failure (${failure.state}${failure.at ? ` at ${failure.at}` : ""}): ${failure.detail ?? "no detail recorded"}`);
      }
      if (check) for (const line of attentionLines(check, "pane")) console.log(`  ${line}`);
    } else if (kernelRes && kernelRes.status === 503) {
      console.log("Kernel: not tracked (no kernel-boot tracker wired)");
    } else {
      console.log("Kernel: unknown (status unavailable)");
    }

    // OPR.0.3.3.04.2 (AC-2 / gap #7): surface WHICH workspace root is effective
    // and whether it is the default or an override - the operator never guesses.
    // This reports what is currently live, NOT that any root is the right one.
    try {
      const resolved = new ConfigStore().resolveWithSource("workspace.root");
      const origin = resolved.source === "default" ? "default" : `override via ${resolved.source}`;
      console.log(`Workspace root: ${resolved.value} (${origin})`);
    } catch {
      // config resolution unavailable - omit rather than guess.
    }

    if (summaryRes.status !== 200) {
      console.error(`Failed to fetch rig summary (HTTP ${summaryRes.status})`);
      process.exitCode = 1;
      return;
    }

    const rigs = summaryRes.data;
    if (rigs.length === 0) {
      console.log("No rigs");
    } else {
      console.log(`${rigs.length} rig(s):`);
      for (const rig of rigs) {
        const snap = formatSnapshotAge(rig.latestSnapshotAt);
        console.log(`  ${rig.name}  ${rig.nodeCount} node(s)  snapshot: ${snap}`);
      }
    }

    // cmux status
    const cmuxAvailable = cmuxRes?.data?.available ?? false;
    console.log(`cmux: ${cmuxAvailable ? "available" : "unavailable"}`);

    // OPR.0.3.3.04.2 (AC-1): reinforcing HINT back to the one canonical ordered
    // path - status does not re-author the sequence (that lives in `rig setup`
    // next-steps + docs/reference/getting-started.md).
    if (kernelRes?.status === 200 && kernelStartupFailed(kernelRes.data?.kernel_state) && !rigs.some((rig) => rig.name === "kernel")) {
      // The kernel boots when the daemon starts, so a failed one comes back with a restart, not with `rig up`. A degraded one
      // may still be booting, and a restart would interrupt it.
      console.log(`\nNext: deal with the kernel's reason above, then restart the daemon to boot the kernel again: ${DAEMON_RESTART_HINT}.`);
    } else if (rigs.length === 0) {
      console.log("\nNext: launch a rig with `rig up <rig-spec>`. Guided path: `rig setup` output or docs/reference/getting-started.md");
    }
  });

  return cmd;
}
