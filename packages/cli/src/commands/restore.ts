import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, type LifecycleDeps , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { rigIdForHandle } from "../rig-handle.js";
import { snapshotRigIds } from "../snapshot-rig-handle.js";

const LONG_RUNNING_TIMEOUT_MS = 45_000;

export function restoreCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("restore")
    .description("Restore a rig from a snapshot")
    .addHelpText("after", "\nDirect restore: rig restore <snapshotId> --rig <rig>");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .command("apply <snapshotId>", { isDefault: true, hidden: true })
    .description("Restore a rig from a snapshot")
    .requiredOption("--rig <rig>", "Rig name or ID to restore into")
    .action(async (snapshotId: string, opts: { rig: string }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);

      if (!daemonStatusGuard(status)) return;

      const client = deps.clientFactory(getDaemonUrl(status));
      const rigId = opts.rig;
      const candidates = await snapshotRigIds(client, rigId);
      if (candidates.unreadable) {
        console.error(`Snapshot history is unresolved: ${candidates.unreadable}. Nothing was restored — no restore was submitted; retry once the read answers.`);
        process.exitCode = 1;
        return;
      }
      let targetId = candidates.ids[0];
      let incomplete = false;
      if (candidates.ids.length > 1) {
        targetId = undefined;
        for (const id of candidates.ids) {
          let snapshot: Awaited<ReturnType<typeof client.get>>;
          try {
            snapshot = await client.get(`/api/rigs/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapshotId)}`);
          } catch (err) {
            console.error(`Snapshot lookup failed for identity "${id}" before any restore was submitted (${err instanceof Error ? err.message : String(err)}).`);
            incomplete = true;
            continue;
          }
          if (snapshot.status === 404) continue;
          if (snapshot.status >= 400) {
            console.error(`Failed to resolve snapshot for identity "${id}" (HTTP ${snapshot.status}).`);
            incomplete = true;
            continue;
          }
          targetId = id;
          break;
        }
      }
      if (targetId === undefined) {
        if (incomplete) console.error("Snapshot resolution is incomplete; no owner was proved and no restore was submitted. Retry the failed identity reads.");
        else console.error(`Snapshot "${snapshotId}" or rig "${rigId}" not found. List snapshots with: rig snapshot list ${rigId}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Selected rig identity: ${targetId} (requested: ${rigId})`);

      // L3: install a SIGINT/SIGTERM handler that prints an honest message —
      // interrupting the CLI client does NOT stop daemon-side restore work.
      // Cancellation as a daemon protocol is a separate slice; ship the
      // message so operators are not surprised.
      const onSignal = () => {
        console.error("Client interrupt received; daemon-side restore may continue. Use 'rig ps --nodes' or 'rig restore-check' to follow progress.");
        process.exit(1);
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);

      const res = await client.post<{
        ok?: boolean;
        attemptId?: number;
        status?: string;
        rigId?: string;
        // Pre-restore-started error path keeps the original payload shape.
        rigResult?: string;
        blockers?: RestoreBlocker[];
        nodes?: Array<{
          nodeId: string;
          logicalId: string;
          status: string;
          error?: string;
          canonicalSessionName?: string | null;
          tmuxAttachCommand?: string | null;
          resumeCommand?: string | null;
          recoveryGuidance?: {
            summary: string;
            commands: string[];
            notes: string[];
          } | null;
          cwd?: string | null;
        }>;
        attachCommand?: string;
        warnings?: string[];
      }>(
        `/api/rigs/${encodeURIComponent(targetId)}/restore/${encodeURIComponent(snapshotId)}`,
        undefined,
        { timeoutMs: LONG_RUNNING_TIMEOUT_MS },
      );

      if (res.status === 404) {
        console.error(`Snapshot "${snapshotId}" or rig "${targetId}" not found. List snapshots with: rig snapshot list ${targetId}`);
        process.exitCode = 1;
      } else if (res.status === 409) {
        if ((res.data as { code?: string }).code === "pre_restore_validation_failed") {
          printRestoreNotAttempted(res.data);
          process.exitCode = 1;
          return;
        }
        if ((res.data as { code?: string }).code === "snapshot_unusable") {
          console.error(`Restore refused: ${(res.data as { error?: string }).error ?? "the selected snapshot is not restore-usable"}. Choose a different snapshot.`);
        } else if ((res.data as { code?: string }).code === "restore_in_progress") {
          // No attempt id is available here, and `ps --rig` selects by NAME —
          // with the selected identity's name filtering out other identities
          // (or vice versa) it would not show this restore. Point at the
          // existing all-rigs observation and say what it actually covers.
          console.error(`Restore conflict: ${(res.data as { error?: string }).error ?? "restore already in progress"}. An existing restore attempt is already running and this response carries no attempt id; the selected identity is listed in the fleet-wide node view with: rig ps --nodes -A --include-archived (all rigs, not specific to this restore)`);
        } else {
          console.error(`Restore conflict: ${(res.data as { error?: string }).error ?? "rig may still be running"}. Stop the rig first with: rig down ${targetId}`);
        }
        process.exitCode = 1;
      } else if (res.status >= 400) {
        console.error(`Restore failed: ${(res.data as { error?: string }).error ?? "unknown error"} (HTTP ${res.status}). Check daemon logs or try a different snapshot.`);
        process.exitCode = 1;
      } else if (res.data.attemptId !== undefined) {
        // L3 success path: route returned 202 immediately after restore.started.
        console.log(`Restore attempt id: ${res.data.attemptId}`);
        console.log(`Status: ${res.data.status ?? "started"}`);
        // `rig restore status` is the ID-capable consumer for this attempt;
        // `ps --rig` would filter by name and miss a differently-named identity.
        console.log(`Read the completed attempt and its startup warnings with: rig restore status ${res.data.attemptId} --rig ${targetId}`);
      } else {
        // Defensive: server responded ok=true but didn't include attemptId.
        // Fall back to the legacy summary if it's present (back-compat with
        // pre-L3 daemons during rolling upgrades).
        console.log("Restore complete:");
        if (res.data.rigResult) {
          console.log(`Rig result: ${res.data.rigResult}`);
        }
        const nodes = res.data.nodes ?? [];
        for (const node of nodes) {
          const label = node.status === "failed" && node.error ? `${node.status} — ${node.error}` : node.status;
          console.log(`  ${node.logicalId}: ${label}`);
        }
        printRecoveryGuidance(nodes);
        for (const warning of res.data.warnings ?? []) console.warn(`Original attempt warning: ${warning}`);
        const attachCommand = (res.data as Record<string, unknown>)["attachCommand"] as string | undefined;
        if (attachCommand) {
          console.log(`Attach: ${attachCommand}`);
        }
        if (res.data.rigResult === "partially_restored" || res.data.rigResult === "failed" || res.data.rigResult === "not_attempted" || nodes.some((node) => node.status === "failed")) {
          process.exitCode = 1;
        }
      }
    });

  cmd
    .command("status <attemptId>")
    .description("Show the derived current receipt for one restore attempt")
    .requiredOption("--rig <rig>", "Rig name or ID containing the restore attempt")
    .option("--json", "JSON output")
    .action(async (attemptId: string, opts: { rig: string; json?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: opts.json })) return;
      const client = deps.clientFactory(getDaemonUrl(status));
      const target = await rigIdForHandle(client, opts.rig);
      if (!target.ok) {
        // The same --json shape rig grow, remove, shrink and expand give for a shared name.
        if (opts.json) console.log(JSON.stringify({ ok: false, code: "rig_ambiguous", message: target.message, candidates: target.candidates }, null, 2));
        else console.error(target.message);
        process.exitCode = 1;
        return;
      }
      const res = await client.get<{
        ok?: boolean;
        error?: string;
        attemptId?: number;
        snapshotSelection?: { snapshotId: string; mode: string; kind: string; ageMs: number; rationale: string } | null;
        originalResult?: { rigResult: string; warnings?: string[]; keptDown?: Array<{ logicalId: string; reason: string }> };
        leftInPlace?: Array<{ logicalId: string; reason: string; sessionName?: string }>;
        notStarted?: Array<{ logicalId: string; reason: string }>;
        currentIntendedSetVerdict?: string;
        intendedRoster?: unknown[];
        excludedNodes?: Array<{ logicalId?: string; reason?: string }>;
        unresolvedIntendedSeats?: Array<{ logicalId: string; status: string }>;
      }>(`/api/rigs/${encodeURIComponent(target.id)}/restore/status/${encodeURIComponent(attemptId)}`);
      if (res.status >= 400 || !res.data.ok) {
        console.error(res.data.error ?? `Restore attempt status failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        return;
      }
      console.log(`Restore attempt ${res.data.attemptId ?? attemptId}`);
      if (res.data.snapshotSelection) {
        console.log(`Snapshot: ${res.data.snapshotSelection.snapshotId} (${res.data.snapshotSelection.kind}, ${res.data.snapshotSelection.mode})`);
        console.log(`Selection: ${res.data.snapshotSelection.rationale}`);
      }
      console.log(`Original verdict: ${res.data.originalResult?.rigResult ?? "unknown"}`);
      for (const warning of res.data.originalResult?.warnings ?? []) console.warn(`Original attempt warning: ${warning}`);
      console.log(`Current intended-set verdict: ${res.data.currentIntendedSetVerdict ?? "unknown"}`);
      // The all-drained warning above already names these agents.
      if (!(res.data.originalResult?.warnings ?? []).some(w => w.startsWith("Restore: nothing to launch:"))) {
        for (const node of res.data.originalResult?.keptDown ?? []) console.log(`  ${node.logicalId}: kept down — ${node.reason}`);
      }
      // A current seat outside the snapshot's roster (claimed after the topology was recorded) was skipped, not historical.
      const excluded = res.data.excludedNodes ?? [];
      const skipped = excluded.filter((node) => node.reason === "current_seat_not_in_intended_roster");
      // A seat left in place (its session was live) is its own outcome, not a failure.
      const leftInPlace = res.data.leftInPlace ?? [];
      // A seat the restore left down without starting has its own words, and counts as unresolved, never as failed.
      const notStarted = res.data.notStarted ?? [];
      console.log(`Intended: ${res.data.intendedRoster?.length ?? 0}; excluded historical: ${excluded.length - skipped.length}; skipped current seats: ${skipped.length}; `
        + `${leftInPlace.length ? `left in place: ${leftInPlace.length}; ` : ""}unresolved: ${(res.data.unresolvedIntendedSeats?.length ?? 0) + notStarted.length}`);
      for (const node of leftInPlace) console.log(`  ${node.logicalId}: left in place — ${node.reason}${node.sessionName ? ` (${node.sessionName})` : ""}`);
      for (const node of notStarted) console.log(`  ${node.logicalId}: not started — ${notStartedWords(node.reason)}`);
      for (const node of skipped) console.log(`  ${node.logicalId ?? "unknown"}: skipped — not in this restore's roster`);
      for (const node of res.data.unresolvedIntendedSeats ?? []) console.log(`  ${node.logicalId}: ${node.status}`);
    });

  return cmd;
}

/** Why a restore left a seat down without starting it, in a person's words. */
function notStartedWords(reason: string): string {
  return reason === "ended" ? "its session ended while the restore was starting; restore the rig again to bring it back"
    : reason === "guard_refused" ? "its liveness couldn't be checked and its delivery guard wouldn't let restore write to it; check it with rig ps, then restore the rig again"
    : reason === "probe_failed" ? "its liveness couldn't be checked; check it with rig ps, then restore the rig again"
    : `${reason}; check it with rig ps`;
}

interface RestoreBlocker {
  code: string;
  severity?: string;
  logicalId?: string;
  nodeId?: string;
  target?: string;
  path?: string;
  message: string;
  remediation: string;
}

function printRestoreNotAttempted(data: { rigResult?: string; blockers?: RestoreBlocker[]; error?: string }): void {
  console.error(`Restore blocked: ${data.error ?? "pre-restore validation failed"}`);
  if (data.rigResult) {
    console.error(`Rig result: ${data.rigResult}`);
  }
  printBlockers(data.blockers ?? []);
}

function printBlockers(blockers: RestoreBlocker[]): void {
  for (const blocker of blockers) {
    const scope = blocker.logicalId ?? blocker.nodeId ?? blocker.target ?? blocker.code;
    console.error(`  ${scope}: ${blocker.message}`);
    if (blocker.path) console.error(`    path: ${blocker.path}`);
    console.error(`    remediation: ${blocker.remediation}`);
  }
}

function printRecoveryGuidance(
  nodes: Array<{
    logicalId: string;
    status: string;
    canonicalSessionName?: string | null;
    tmuxAttachCommand?: string | null;
    recoveryGuidance?: { summary: string; commands: string[]; notes: string[] } | null;
    cwd?: string | null;
  }>,
): void {
  const actionable = nodes.filter((node) =>
    (node.status === "fresh" || node.status === "failed") && node.recoveryGuidance
  );

  if (actionable.length === 0) return;

  console.log("\nRecovery guidance:");
  for (const node of actionable) {
    console.log(`  ${node.logicalId}: ${node.recoveryGuidance!.summary}`);
    if (node.tmuxAttachCommand) {
      console.log(`    attach: ${node.tmuxAttachCommand}`);
    }
    if (node.canonicalSessionName) {
      console.log(`    session: ${node.canonicalSessionName}`);
    }
    if (node.cwd) {
      console.log(`    cwd: ${node.cwd}`);
    }
    for (const command of node.recoveryGuidance!.commands) {
      console.log(`    $ ${command}`);
    }
    for (const note of node.recoveryGuidance!.notes) {
      console.log(`    note: ${note}`);
    }
  }
}
