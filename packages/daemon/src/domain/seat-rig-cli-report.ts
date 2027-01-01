// `rig doctor`'s read of every running agent seat's rig command (GET /api/seat/rig-cli), against the daemon's own.
//
// A seat whose newest launch recorded its `rig` through its seat link is compared from that record, exactly as `rig ps
// --nodes` serves it. Any other running agent seat is read live: a Codex or Pi seat, a Claude seat launched before its
// record kept its rig, one whose record reads unknown, and one whose launch found its rig as the first on its PATH (that
// was the launch's lookup; a rig added since to an earlier folder on that PATH would come first now). A live read finds the
// seat's agent in its own pane (the binding's pane, else its session's): the pane's own process when it runs the agent
// itself, else the nearest of the pane's descendants that is its runtime's agent, from the shared process table. Its
// environment is read in a batched read, transiently, and reduced at once to the `rig` its PATH leads to (seat-rig-cli.ts);
// nothing else from it is kept, returned or logged. The read counts only while that pid is still the process the table
// listed, read again after by a census begun then. A seat placed in an environment guest isn't read: its pane here runs
// only a viewer. Nor is a seat whose placement can't be checked (no environment-guest check, or one that fails): it reads
// unknown. When the process read is the one the seat's Claude launch record names (pid and start time) and that record
// names no rig yet, the record gains it, once, so `rig ps --nodes` can report the seat from then on. Report only: nothing
// is refused and no link is repointed.
import type Database from "better-sqlite3";
import { readNamedSessionPid } from "../adapters/session-pane-lookup.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { readNativeProcessLaunches, type NativeProcessLaunch } from "./native-process-arguments.js";
import { runsClaude } from "./claude-restart-in-place.js";
import { commandNamesClaude, processArgv } from "./native-process-lineage.js";
import { getNodeInventoryForAllRigs } from "./node-inventory.js";
import { readProcessTable, readProcessTableCensusNow, type ProcessTableRow } from "./process-table.js";
import type { SessionRegistry } from "./session-registry.js";
import { isShellForeground } from "./shell-classifier.js";
import {
  cliVersionAt, daemonRigCli, launchRigOf, seatRigCliFromEnv, seatRigCliState, type OpenrigCliPackage, type SeatRigCliState, type SeatRigRead, type SeatRigUnknownCause,
} from "./seat-rig-cli.js";

/** One running agent seat: how its rig command was read (its launch record, its processes now, or neither) and its state. */
export type SeatRigCliSeatReport = { seat: string; runtime: string | null; read: "launch_record" | "live" | "none" } & SeatRigCliState;

export interface SeatRigCliReport {
  daemon: { cli: string | null; version: string | null };
  seats: SeatRigCliSeatReport[];
}

export interface SeatRigCliReportDeps {
  db: Database.Database;
  sessionRegistry: Pick<SessionRegistry, "recordClaudeLaunchRigCli" | "getBindingForNode" | "newestSessionClaudeLaunch">;
  /** Without seatInEnvironmentGuest (daemon startup wires it on the tmux adapter), every seat read live reads unknown. */
  tmux?: Pick<TmuxAdapter, "getPanePid"> & Partial<Pick<TmuxAdapter, "getSessionPanePid" | "seatInEnvironmentGuest">>;
  /** Default: the shared process table, and for the read that confirms a process after its environment was read, a census
   *  begun then (readProcessTableCensusNow). An injected reader serves both. */
  readProcesses?: () => Promise<ProcessTableRow[]>;
  /** Default: the batched native launch read. Environments are read transiently. */
  readLaunches?: (pids: number[]) => Promise<Map<number, NativeProcessLaunch>>;
}

/** How many of a pane's descendants that are the seat's agent are read per seat, nearest the pane first. */
const PROCESSES_PER_SEAT = 6;
/** Environments per batched read, so one read's output stays well within its size limit. */
const LAUNCH_READ_BATCH = 32;

/** The runtimes whose agent OpenRig can tell from a helper by its process: see isRuntimeAgent. */
const AGENT_NAMED_RUNTIMES = new Set(["claude-code", "codex"]);

/** Whether a process is the seat's agent, for a runtime OpenRig can tell by its process. A Claude Code seat's is a process
 *  whose own executable is Claude, as the in-place Claude restart tells a Claude from its children (runsClaude): argv[0]
 *  names `claude` or the native installer's versioned file, or node's script is the npm package's cli.js; or node running
 *  Claude itself in a form that rule doesn't take (nodeRunsClaude). A process whose arguments merely mention claude isn't
 *  it. A Codex seat's is the process the OS names exactly `codex`, as the native lineage takes Codex's own process; a
 *  `codex-helper`, or node running Codex's launcher script, isn't it. */
function isRuntimeAgent(row: ProcessTableRow | undefined, runtime: string | null): boolean {
  if (!row) return false;
  if (runtime === "claude-code") return runsClaude(row) || nodeRunsClaude(row);
  if (runtime === "codex") return row.executableName === "codex";
  return false;
}

/** node running Claude Code itself in the two forms runsClaude doesn't take: npm's `claude` bin link as node's script
 *  (`node /usr/local/bin/claude --resume …`, as a `#!/usr/bin/env node` link runs), and Claude Code's entry script under a
 *  node the OS doesn't name `node` (on Linux, Node 24 can name it MainThread). So node is read from argv[0] and its
 *  script from argv[1]; a helper that names claude only in a later argument isn't it. */
function nodeRunsClaude(row: ProcessTableRow): boolean {
  const argv = processArgv(row.command);
  const script = argv[1] ?? "";
  return (argv[0] ?? "").split("/").pop() === "node"
    && (/(?:^|\/)(?:@anthropic-ai\/)?claude-code\/cli\.m?js$/.test(script) || commandNamesClaude(script));
}

/** The pane's descendants that `take` accepts, nearest first (breadth-first), up to `limit`. */
function paneDescendantsNearestFirst(panePid: number, children: Map<number, number[]>, limit: number, take: (pid: number) => boolean): number[] {
  const found: number[] = [];
  const seen = new Set<number>([panePid]);
  let level = [panePid];
  while (level.length > 0 && found.length < limit) {
    const next: number[] = [];
    for (const pid of level) {
      for (const child of children.get(pid) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        if (found.length < limit && take(child)) found.push(child);
        next.push(child);
      }
    }
    level = next;
  }
  return found;
}

export async function readSeatRigCliReport(deps: SeatRigCliReportDeps): Promise<SeatRigCliReport> {
  const daemon = daemonRigCli();
  const packages = new Map<string, OpenrigCliPackage | null>();
  const daemonVersion = daemon.cli ? cliVersionAt(daemon.cli) : null;
  const running = [...getNodeInventoryForAllRigs(deps.db).values()].flat()
    .filter((entry) => entry.seatRig && entry.sessionStatus === "running" && entry.nodeKind === "agent");
  const seats: Array<SeatRigCliSeatReport | null> = running.map((entry): SeatRigCliSeatReport | null => {
    const rig = entry.seatRig!;
    // A recorded rig that reads known is the answer, unless its launch found it as the first rig on its PATH: that is read
    // again live, so doctor reports the lookup the seat's PATH makes today. Without the daemon's own CLI there's nothing a
    // live read could be compared with. How it was found comes from the record the inventory read it from: its newest
    // session's, read in the same synchronous pass.
    const recorded = rig.state !== "unknown" && deps.sessionRegistry.newestSessionClaudeLaunch(entry.nodeId)?.rigVia !== "path";
    if (recorded || !daemon.cli || !entry.canonicalSessionName) {
      return { seat: entry.canonicalSessionName ?? `${entry.logicalId}@${entry.rigName}`, runtime: entry.runtime, read: rig.state === "unknown" ? "none" : "launch_record", ...rig };
    }
    return null;
  });
  const liveIndexes = seats.flatMap((seat, index) => seat === null ? [index] : []);
  if (liveIndexes.length > 0) {
    const unknown = (index: number, cause: SeatRigUnknownCause, why: string): void => {
      const entry = running[index]!;
      seats[index] = { seat: entry.canonicalSessionName!, runtime: entry.runtime, read: "none", state: "unknown", cause, why };
    };
    const readTable = deps.readProcesses ?? readProcessTable;
    let table: ProcessTableRow[] | null;
    try { table = await readTable(); } catch { table = null; }
    const children = new Map<number, number[]>();
    const byPid = new Map<number, ProcessTableRow>();
    for (const row of table ?? []) {
      const siblings = children.get(row.ppid);
      if (siblings) siblings.push(row.pid);
      else children.set(row.ppid, [row.pid]);
      byPid.set(row.pid, row);
    }
    // The processes that can be the seat's agent, in the order they're taken: the pane's own process when it runs the agent
    // itself (not a shell, and for a Claude Code or Codex seat, that runtime's process), then the pane's nearest descendants
    // that are its runtime's agent. Another runtime's agent can't be told from a helper by its process, so only the pane's
    // own process is taken for it. A pane's shell is never read: its PATH can be one it inherited from wherever tmux
    // started, not the one the agent's launch gave it.
    const candidates = new Map<number, number[]>();
    for (const index of liveIndexes) {
      const entry = running[index]!;
      // Without the environment-guest check (or when it throws), whether the seat runs in a guest can't be told: unknown.
      let guest: boolean | null;
      try {
        guest = deps.tmux?.seatInEnvironmentGuest ? deps.tmux.seatInEnvironmentGuest(entry.nodeId, entry.canonicalSessionName!) === true : null;
      } catch { guest = null; }
      if (guest !== false) {
        unknown(index, "unreadable", guest
          ? "it runs in an environment guest and its pane on this host runs only a viewer, so its agent's rig can't be read here"
          : "whether it runs in an environment guest couldn't be read, so its processes on this host weren't checked");
        continue;
      }
      if (!table) { unknown(index, "unreadable", "the process table couldn't be read, so its processes weren't checked"); continue; }
      let panePid: number | null = null;
      try {
        // The seat's own pane when its binding names one: its session can hold other panes, and the active one may not be it.
        const boundPane = deps.sessionRegistry.getBindingForNode(entry.nodeId)?.tmuxPane;
        panePid = !deps.tmux ? null : boundPane ? await deps.tmux.getPanePid(boundPane) : await readNamedSessionPid(deps.tmux, entry.canonicalSessionName!);
      } catch { panePid = null; }
      if (panePid === null) { unknown(index, "unreadable", "its pane's process couldn't be read, so its processes weren't checked"); continue; }
      const named = AGENT_NAMED_RUNTIMES.has(entry.runtime ?? "");
      const isAgent = (pid: number): boolean => isRuntimeAgent(byPid.get(pid), entry.runtime);
      const paneRow = byPid.get(panePid);
      const paneIsAgent = !!paneRow && !isShellForeground(paneRow.executableName) && (!named || isAgent(panePid));
      const order = [...(paneIsAgent ? [panePid] : []), ...(named ? paneDescendantsNearestFirst(panePid, children, PROCESSES_PER_SEAT, isAgent) : [])];
      if (order.length === 0) { unknown(index, "unreadable", "no process in its pane could be identified as its agent, so none was read"); continue; }
      candidates.set(index, order);
    }
    // Each environment is reduced to the rig its PATH leads to as soon as it's read; the environment itself isn't kept.
    const reads = new Map<number, SeatRigRead>();
    const pids = [...new Set([...candidates.values()].flat())];
    const readLaunches = deps.readLaunches ?? readNativeProcessLaunches;
    for (let start = 0; start < pids.length; start += LAUNCH_READ_BATCH) {
      const batch = await readLaunches(pids.slice(start, start + LAUNCH_READ_BATCH)).catch(() => new Map<number, NativeProcessLaunch>());
      for (const [pid, launch] of batch) reads.set(pid, seatRigCliFromEnv(launch.env, daemon.openrigHome));
    }
    // An environment is read by pid: it counts only while that pid is still the process the table listed, read again after
    // by a census begun then. A shared read already under way may have listed the processes before a pid was reused.
    let after: Map<number, string> | null = null;
    if (reads.size > 0) {
      const readTableNow = deps.readProcesses ?? (() => readProcessTableCensusNow().then((census) => census.rows));
      try { after = new Map((await readTableNow()).map((row) => [row.pid, row.startedAt])); } catch { after = null; }
    }
    for (const [index, order] of candidates) {
      const entry = running[index]!;
      const pid = order.find((candidate) => reads.has(candidate));
      if (pid === undefined) { unknown(index, "unreadable", "its agent process's environment couldn't be read"); continue; }
      const started = byPid.get(pid)?.startedAt;
      if (!started || after?.get(pid) !== started) {
        unknown(index, "unreadable", "its agent process couldn't be confirmed to be the same process after its environment was read");
        continue;
      }
      const read = reads.get(pid)!;
      const launchRig = launchRigOf(read);
      if (read.via === "none" || !launchRig) { unknown(index, read.via === "none" ? read.cause : "unreadable", read.via === "none" ? read.why : "its rig couldn't be read"); continue; }
      const state = seatRigCliState({ seat: { logicalId: entry.logicalId, rigName: entry.rigName, runtime: entry.runtime },
        launchRig, daemonCli: daemon.cli, openrigHome: daemon.openrigHome, packages });
      seats[index] = { seat: entry.canonicalSessionName!, runtime: entry.runtime, read: "live", ...state };
      // The seat's Claude launch record gains its rig when it names this very process and names no rig yet.
      try { deps.sessionRegistry.recordClaudeLaunchRigCli(entry.nodeId, { pid, startedAt: started }, launchRig); } catch { /* reported either way */ }
    }
  }
  return { daemon: { cli: daemon.cli, version: daemonVersion }, seats: seats.filter((seat): seat is SeatRigCliSeatReport => seat !== null) };
}
