import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, type LifecycleDeps , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import { positiveIntArg } from "../cli-error.js";
import type { StatusDeps } from "./status.js";
import { rigIdForHandle } from "../rig-handle.js";
import { snapshotRigIds } from "../snapshot-rig-handle.js";

/** The daemon reads every snapshot it would delete before it answers; a rig can have thousands. */
const PRUNE_TIMEOUT_MS = 120_000;
/** How many of the snapshots to delete the text output names; --json has them all. */
const PRUNE_ROWS_SHOWN = 20;

const KEEP_REASONS: Record<string, string> = {
  newest: "one of the newest",
  restore_attempt: "the latest restore of this rig used it",
  newest_restore_usable: "the newest one that can be restored",
  seat_comeback: "a seat needs it to come back",
};

interface PruneResult {
  applied: boolean;
  counts: { manual: number; delete: number; retain: number; deleted: number };
  delete: Array<{ id: string; createdAt: string }>;
  retain: Array<{ id: string; createdAt: string; reason: string }>;
}

export function snapshotCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("snapshot").description("Manage rig snapshots");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status)) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  // rig snapshot <rigId> — default action creates a snapshot
  cmd
    .argument("<rig>", "Rig name or ID to snapshot")
    .option("--intended-seats <ids>", "Comma-separated intended topology roster stored with the snapshot")
    .action(async (rigId: string, opts: { intendedSeats?: string }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      const target = await rigIdForHandle(client, rigId);
      if (!target.ok) { console.error(target.message); process.exitCode = 1; return; }

      const intendedSeats = opts.intendedSeats?.split(",").map((seat) => seat.trim()).filter(Boolean);
      const res = await client.post<{ id: string }>(
        `/api/rigs/${encodeURIComponent(target.id)}/snapshots`,
        intendedSeats ? { intendedSeats } : undefined,
      );
      if (res.status === 404) {
        console.error(`Rig '${rigId}' not found`);
        process.exitCode = 1;
      } else if (res.status >= 400) {
        console.error(`Snapshot failed: ${(res.data as { error?: string }).error ?? "unknown error"}`);
        process.exitCode = 1;
      } else {
        console.log(`Snapshot created: ${res.data.id}`);
        console.log(`To restore: rig restore ${res.data.id} --rig ${target.id}`);
      }
    });

  // rig snapshot list <rig>
  cmd
    .command("list <rig>")
    .description("List snapshots for a rig")
    .action(async (rigId: string) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      const target = await snapshotRigIds(client, rigId);
      if (target.summaryUnreadable) {
        console.error(`Snapshot history is unresolved: ${target.summaryUnreadable}. Nothing was listed: '${rigId}' can't be checked as a rig name or id; retry once the read answers.`);
        process.exitCode = 1;
        return;
      }
      if (target.unreadable) {
        console.error(`Snapshot history is unresolved: ${target.unreadable}. Nothing was listed — the name match could be another rig's history; retry once the read answers.`);
        process.exitCode = 1;
        return;
      }
      let snapshots: Array<{ id: string; kind: string; status: string; createdAt: string }> = [];
      let incomplete = false;
      for (const id of target.ids) {
        try {
          const res = await client.get<typeof snapshots>(`/api/rigs/${encodeURIComponent(id)}/snapshots`);
          if (res.status >= 400) {
            console.error(`Failed to list snapshots for identity "${id}": ${(res.data as { error?: string }).error ?? `HTTP ${res.status}`}`);
            incomplete = true;
            continue;
          }
          if (!Array.isArray(res.data) || !res.data.every(row => row && typeof row.id === "string"
            && typeof row.createdAt === "string" && typeof row.kind === "string" && typeof row.status === "string")) {
            throw new Error("expected a list of snapshot records");
          }
          snapshots = snapshots.concat(res.data);
        } catch (err) {
          console.error(`Failed to list snapshots for identity "${id}": ${err instanceof Error ? err.message : String(err)}`);
          incomplete = true;
        }
      }
      if (incomplete) {
        console.error("Snapshot list INCOMPLETE: showing only successfully read history; retry the failed identities.");
        process.exitCode = 1;
      }
      if (target.ids.length > 1) {
        snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      }
      // The daemon lists snapshots by exact rig id and answers [] for an id it has none for, so an unknown
      // handle would read as a rig with no snapshots. Snapshots kept under a removed rig's id still list.
      if (snapshots.length === 0 && !target.known && !incomplete) {
        console.error(`Rig '${rigId}' not found: no rig has that name or id. List rigs with: rig ps`);
        process.exitCode = 1;
        return;
      }
      if (snapshots.length === 0) {
        if (!incomplete) console.log("No snapshots");
        return;
      }

      // Size each column to its widest value, so a long kind such as auto-pre-down (every rig down makes one)
      // keeps Status and Created in their columns.
      const header = ["ID", "Kind", "Status", "Created"];
      const rows = snapshots.map((snap) => [snap.id, snap.kind, snap.status, snap.createdAt]);
      // A reduce, not Math.max(...rows): a long snapshot history must not hit the argument-count limit.
      const widths = header.map((title, i) => rows.reduce((width, row) => Math.max(width, row[i]!.length), title.length));
      const line = (cells: string[]) => cells.map((cell, i) => (i < cells.length - 1 ? cell.padEnd(widths[i]!) : cell)).join("  ");
      console.log(line(header));
      for (const row of rows) console.log(line(row));
    });

  // rig snapshot prune <rig> --keep <n>
  cmd
    .command("prune <rig>")
    .description("Delete a rig's older manual snapshots, keeping the newest N; a preview unless --apply")
    .requiredOption("--keep <n>", "How many of the newest manual snapshots to keep", positiveIntArg)
    .option("--apply", "Delete. Without it the command shows what would be deleted and kept, and changes nothing")
    .option("--json", "JSON output for agents, with every snapshot and the reason each kept one stays")
    .addHelpText("after", [
      "",
      "Only snapshots of kind manual are deleted; without this command they are kept for good. More than N can stay:",
      "also kept are the newest one that can be restored, those a seat needs to come back, and the one the latest",
      "restore used. --apply checks all of that again and doesn't rely on an earlier preview. If it can't be read,",
      "nothing is deleted. The freed space is reused inside the database; the file doesn't shrink by itself.",
      "For a rig that has been removed, give its id: its snapshots are still there. An id with kept snapshots comes",
      "before a rig of that name. A name that several rigs have, archived ones included, is refused with their ids.",
    ].join("\n"))
    .action(async (rig: string, opts: { keep: number; apply?: boolean; json?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      // The same lookup as `snapshot list`: kept snapshots under the exact id come before a rig of that name.
      const target = await snapshotRigIds(client, rig);
      if (target.summaryUnreadable) {
        console.error(`Snapshot history is unresolved: ${target.summaryUnreadable}. Nothing was deleted: '${rig}' can't be checked as a rig name or id; retry once the read answers.`);
        process.exitCode = 1;
        return;
      }
      if (target.unreadable) {
        console.error(`Snapshot history is unresolved: ${target.unreadable}. Nothing was deleted: the name match could be another rig; retry once the read answers.`);
        process.exitCode = 1;
        return;
      }
      if (target.ids.length !== 1) {
        console.error(`'${rig}' matches ${target.ids.length} rigs, archived ones included (${target.ids.join(", ")}). Nothing was deleted; pass one of these ids instead. \`rig ps --include-archived --json\` shows which one is archived.`);
        process.exitCode = 1;
        return;
      }
      const rigId = target.ids[0]!;

      const res = await client.post<PruneResult & { error?: string }>(
        `/api/rigs/${encodeURIComponent(rigId)}/snapshots/prune`,
        { keep: opts.keep, apply: opts.apply === true },
        { timeoutMs: PRUNE_TIMEOUT_MS },
      );
      if (res.status >= 400) {
        if (opts.json) console.log(JSON.stringify(res.data));
        else console.error(`Snapshot prune failed: ${res.data?.error ?? `HTTP ${res.status}`}`);
        process.exitCode = 1;
        return;
      }
      if (opts.json) { console.log(JSON.stringify(res.data, null, 2)); return; }

      const { applied, counts, delete: gone, retain } = res.data;
      console.log(applied
        ? `Deleted ${counts.deleted} of ${counts.manual} manual snapshots of rig '${rig}'; kept ${counts.retain}.`
        : `Preview for rig '${rig}': ${counts.delete} of ${counts.manual} manual snapshots would be deleted and ${counts.retain} kept.`);
      const extra = retain.filter((row) => row.reason !== "newest");
      console.log(`Kept as the newest: ${retain.length - extra.length} (--keep ${opts.keep})`);
      if (extra.length > 0) {
        console.log(`Kept although older: ${extra.length}`);
        for (const row of extra) console.log(`  ${row.id}  ${row.createdAt}  ${KEEP_REASONS[row.reason] ?? row.reason}`);
      }
      if (gone.length > 0) {
        console.log(applied ? "Deleted:" : "Would be deleted:");
        for (const row of gone.slice(0, PRUNE_ROWS_SHOWN)) console.log(`  ${row.id}  ${row.createdAt}`);
        if (gone.length > PRUNE_ROWS_SHOWN) console.log(`  ... and ${gone.length - PRUNE_ROWS_SHOWN} more (--json lists them all)`);
      }
      if (!applied && gone.length > 0) {
        console.log("Nothing was deleted. --apply checks again first. To delete:");
        console.log(`rig snapshot prune ${rigId} --keep ${opts.keep} --apply`);
      }
    });

  return cmd;
}
