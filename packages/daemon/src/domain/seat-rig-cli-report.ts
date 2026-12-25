// `rig doctor`'s read of every running agent seat's rig command (GET /api/seat/rig-cli), against the daemon's own.
//
// A seat whose newest launch recorded its rig link is compared from that record, exactly as `rig ps --nodes` serves it.
// Any other running agent seat (a Codex or Pi seat, or a Claude seat launched before its record kept the link) is read
// live: the seat's pane process, the pane's nearest descendants from the shared process table, and their environments in
// batched reads. An environment is read transiently and reduced at once to the one rig link on its PATH; nothing else from
// it is kept, returned or logged. When the process found is the one the seat's Claude launch record names (pid and start
// time), that record gains the link, so `rig ps --nodes` can report the seat from then on. Report only: nothing is refused
// and no link is repointed.
import type Database from "better-sqlite3";
import { readNamedSessionPid } from "../adapters/session-pane-lookup.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { readNativeProcessLaunches, type NativeProcessLaunch } from "./native-process-arguments.js";
import { getNodeInventoryForAllRigs } from "./node-inventory.js";
import { readProcessTable, type ProcessTableRow } from "./process-table.js";
import type { SessionRegistry } from "./session-registry.js";
import { cliVersionAt, daemonRigCli, seatRigCliFromEnv, seatRigCliState, type SeatRigCliState } from "./seat-rig-cli.js";

/** One running agent seat: how its rig command was read (its launch record, its processes now, or neither) and its state. */
export type SeatRigCliSeatReport = { seat: string; runtime: string | null; read: "launch_record" | "live" | "none" } & SeatRigCliState;

export interface SeatRigCliReport {
  daemon: { cli: string | null; version: string | null };
  seats: SeatRigCliSeatReport[];
}

export interface SeatRigCliReportDeps {
  db: Database.Database;
  sessionRegistry: Pick<SessionRegistry, "recordClaudeLaunchRigCli">;
  tmux?: Pick<TmuxAdapter, "getPanePid"> & Partial<Pick<TmuxAdapter, "getSessionPanePid">>;
  /** Default: the shared process table. */
  readProcesses?: () => Promise<ProcessTableRow[]>;
  /** Default: the batched native launch read. Environments are read transiently. */
  readLaunches?: (pids: number[]) => Promise<Map<number, NativeProcessLaunch>>;
}

/** How many of a pane's descendants are read per seat, nearest the pane first: the agent is a child of the pane's shell. */
const PROCESSES_PER_SEAT = 6;
/** Environments per batched read, so one read's output stays well within its size limit. */
const LAUNCH_READ_BATCH = 32;

/** The pane's descendants, nearest first (breadth-first), up to `limit`, then the pane's own process last: the pane's shell
 *  can carry a PATH inherited from wherever tmux started, while the agent's launch puts its own rig link first. */
function paneProcessesNearestFirst(panePid: number, children: Map<number, number[]>, limit: number): number[] {
  const found: number[] = [];
  const seen = new Set<number>([panePid]);
  let level = [panePid];
  while (level.length > 0 && found.length < limit) {
    const next: number[] = [];
    for (const pid of level) {
      for (const child of children.get(pid) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        if (found.length < limit) found.push(child);
        next.push(child);
      }
    }
    level = next;
  }
  return [...found, panePid];
}

export async function readSeatRigCliReport(deps: SeatRigCliReportDeps): Promise<SeatRigCliReport> {
  const daemon = daemonRigCli();
  const versions = new Map<string, string | null>();
  const daemonVersion = daemon.cli ? cliVersionAt(daemon.cli) : null;
  if (daemon.cli) versions.set(daemon.cli, daemonVersion);
  const running = [...getNodeInventoryForAllRigs(deps.db).values()].flat()
    .filter((entry) => entry.seatRig && entry.sessionStatus === "running" && entry.nodeKind === "agent");
  const seats: Array<SeatRigCliSeatReport | null> = running.map((entry): SeatRigCliSeatReport | null => {
    const rig = entry.seatRig!;
    // A recorded link is the answer. Without the daemon's own CLI there's nothing a live read could be compared with.
    if (rig.state !== "unknown" || !daemon.cli || !entry.canonicalSessionName) {
      return { seat: entry.canonicalSessionName ?? `${entry.logicalId}@${entry.rigName}`, runtime: entry.runtime, read: rig.state === "unknown" ? "none" : "launch_record", ...rig };
    }
    return null;
  });
  const liveIndexes = seats.flatMap((seat, index) => seat === null ? [index] : []);
  if (liveIndexes.length > 0) {
    const unknown = (index: number, why: string): void => {
      const entry = running[index]!;
      seats[index] = { seat: entry.canonicalSessionName!, runtime: entry.runtime, read: "none", state: "unknown", why };
    };
    let table: ProcessTableRow[] | null;
    try { table = await (deps.readProcesses ?? readProcessTable)(); } catch { table = null; }
    const children = new Map<number, number[]>();
    const startedAt = new Map<number, string>();
    for (const row of table ?? []) {
      const siblings = children.get(row.ppid);
      if (siblings) siblings.push(row.pid);
      else children.set(row.ppid, [row.pid]);
      startedAt.set(row.pid, row.startedAt);
    }
    const candidates = new Map<number, number[]>();
    for (const index of liveIndexes) {
      const entry = running[index]!;
      if (!table) { unknown(index, "the process table couldn't be read, so its processes weren't checked"); continue; }
      let panePid: number | null = null;
      try { panePid = deps.tmux ? await readNamedSessionPid(deps.tmux, entry.canonicalSessionName!) : null; } catch { panePid = null; }
      if (panePid === null) { unknown(index, "its pane's process couldn't be read, so its processes weren't checked"); continue; }
      candidates.set(index, paneProcessesNearestFirst(panePid, children, PROCESSES_PER_SEAT));
    }
    // Each environment is reduced to its rig link as soon as it's read; the environment itself isn't kept.
    const links = new Map<number, { link: string; cli: string } | null>();
    const pids = [...new Set([...candidates.values()].flat())];
    const readLaunches = deps.readLaunches ?? readNativeProcessLaunches;
    for (let start = 0; start < pids.length; start += LAUNCH_READ_BATCH) {
      const batch = await readLaunches(pids.slice(start, start + LAUNCH_READ_BATCH)).catch(() => new Map<number, NativeProcessLaunch>());
      for (const [pid, launch] of batch) links.set(pid, seatRigCliFromEnv(launch.env, daemon.openrigHome));
    }
    for (const [index, nearestFirst] of candidates) {
      const entry = running[index]!;
      const pid = nearestFirst.find((candidate) => links.get(candidate));
      const found = pid === undefined ? null : links.get(pid) ?? null;
      if (pid === undefined || !found) {
        unknown(index, nearestFirst.some((candidate) => links.has(candidate))
          ? "none of its pane's processes has a rig link from this OpenRig home on its PATH"
          : "its pane's processes' environments couldn't be read");
        continue;
      }
      const state = seatRigCliState({ seat: { logicalId: entry.logicalId, rigName: entry.rigName, runtime: entry.runtime },
        recordedCli: found.cli, daemonCli: daemon.cli, openrigHome: daemon.openrigHome, versions });
      seats[index] = { seat: entry.canonicalSessionName!, runtime: entry.runtime, read: "live", ...state };
      // The seat's Claude launch record gains the link when it names this very process.
      const started = startedAt.get(pid);
      if (started) {
        try { deps.sessionRegistry.recordClaudeLaunchRigCli(entry.nodeId, { pid, startedAt: started }, found.cli); } catch { /* reported either way */ }
      }
    }
  }
  return { daemon: { cli: daemon.cli, version: daemonVersion }, seats: seats.filter((seat): seat is SeatRigCliSeatReport => seat !== null) };
}
