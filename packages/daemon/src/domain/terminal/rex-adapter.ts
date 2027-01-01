import type {
  ComposedPane,
  ComposedView,
  DegradedSeat,
  OpenViewOptions,
  OpenViewResult,
  ProviderLiveness,
  ProviderStatus,
  TerminalProvider,
} from "./terminal-provider.js";
import { REQUEST_TIMEOUT_MS, RexError, type RexProbeResult, type RexTransport } from "./rex-transport.js";
import { buildRexGrid, REX_LABEL_LIMIT, rexLabel } from "./rex-layout.js";
import { namedTabLabel, planTileLabels } from "./tile-layout.js";
import { tileAttachmentNodeId } from "./tile-attach.js";
import { readClients, type Client } from "./herdr-live-workspace.js";
import { REX_TILE_SHELL, rexTileDir, rexTileOwner, rexTrustRule, writeRexTileFile } from "./rex-tile-files.js";

/** Sentinel host for a seat Rex itself failed to show. */
const REX_SURFACE_HOST = "rex";

export const REX_PANES_PER_PAGE = 16;
/** The wait before the one check of the opened tiles: each block's login shell starts before its command runs. */
export const REX_TILE_SETTLE_MS = 2_000;
const CHECK_BATCH = 16;
const PROBE_REUSE_MS = 1_000;
/** The CLI waits 45 s for an open's reply. The whole open stays inside this, which leaves room for that reply and for
 *  stopping a request that ran out of time (each stop can take its 1 s grace). */
export const REX_OPEN_BUDGET_MS = 40_000;
/** The first part of that budget: reading the open sessions, then the search for one that already shows the view. At
 *  least the rest is left for adding a session when none does. */
export const REX_REUSE_BUDGET_MS = 15_000;
type ProbeEntry = { result: Promise<RexProbeResult>; settledAt?: number };
export const REX_TILE_CLOSED_REASON = "the tile had already closed when OpenRig checked it after opening";
export const REX_TILES_UNCONFIRMED_NOTE = "Rex couldn't confirm the tiles after opening, so those seats are listed as opened without that check.";

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const outcomeUnknown = (err: unknown): boolean => err instanceof RexError && err.kind === "unknown";

/** A request or read OpenRig didn't start because its budget was spent, so nothing happened. */
class OutOfTime extends RexError {
  constructor(message: string) { super(message, "failed"); }
}

type RexRequest = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Rex requests and local reads within one deadline: each gets only what's left (a request at most its usual timeout),
 *  and none starts once it's spent, so none runs past it by more than its stop. */
interface Budget {
  request: RexRequest;
  exec?: (file: string, args: string[]) => Promise<string>;
  left(): number;
}

/** A seat's tile and the block id Rex gave it, if any. */
export interface RexTile { pane: ComposedPane; blockId: unknown }

/**
 * One read of the opened tiles: a tile whose block is gone, or whose command already exited (a failed attach stays
 * open showing its error), gets a reason. It fails safe: anything Rex can't confirm keeps the seat opened, with a
 * note. Reasons line up with `tiles`.
 */
export async function exitedTiles(request: RexRequest, sessionId: string, tiles: RexTile[], notes: string[]): Promise<Array<string | null>> {
  const reasons: Array<string | null> = tiles.map(() => null);
  const unconfirmed = () => { if (!notes.includes(REX_TILES_UNCONFIRMED_NOTE)) notes.push(REX_TILES_UNCONFIRMED_NOTE); };
  let listed: unknown;
  try {
    listed = (await request("session.list_blocks", { session_id: sessionId }))["blocks"];
  } catch {
    listed = null;
  }
  if (!Array.isArray(listed)) {
    unconfirmed();
    return reasons;
  }
  const live = new Set(listed.map((b) => (b && typeof b === "object" ? (b as Record<string, unknown>)["block_id"] : null)));
  const check = async ({ blockId }: RexTile, index: number) => {
    if (typeof blockId !== "string" || !blockId) return unconfirmed();
    if (!live.has(blockId)) {
      reasons[index] = REX_TILE_CLOSED_REASON;
      return;
    }
    try {
      const exit = (await request("com.superlogical.terminal.process", { session_id: sessionId, block_id: blockId, args: {} }))["last_exit"];
      if (exit && typeof exit === "object") {
        const { exit_code: code, error } = exit as { exit_code?: unknown; error?: unknown };
        reasons[index] = `the tile's command exited${typeof code === "number" ? ` with code ${code}` : ""} soon after Rex opened it${typeof error === "string" && error ? ` (${error})` : ""}`;
      }
    } catch (err) {
      if ((err as { code?: unknown }).code === "not_found") reasons[index] = REX_TILE_CLOSED_REASON;
      else unconfirmed();
    }
  };
  for (let i = 0; i < tiles.length; i += CHECK_BATCH) {
    await Promise.all(tiles.slice(i, i + CHECK_BATCH).map((tile, j) => check(tile, i + j)));
  }
  return reasons;
}

const RESUME_RECORDS = "com.superlogical.terminal.program_resume_records";

/** What to tell the person when Rex keeps these tiles' restart records but doesn't trust them yet. */
const untrustedTilesNote = (dir: string) => `Rex keeps these tiles' restart records but won't restart them until it trusts OpenRig's tile files. To let it, add this line to Rex's init.lua on the machine running the Rex server (~/.config/rex/init.lua unless REX_CONFIG or XDG_CONFIG_HOME points elsewhere), then run \`rex config reload\`: ${rexTrustRule(dir)}`;

/** The tile file a block's resume record names, and the record's owner and trust; null when the block has no OpenRig
 *  tile record. Throws when Rex's reply can't be read. */
async function tileRecord(request: RexRequest, sessionId: string, blockId: string, dir: string): Promise<{ file: string; owner: number | null; trusted: boolean } | null> {
  const records = (await request(RESUME_RECORDS, { session_id: sessionId, block_id: blockId, args: {} }))["records"];
  if (!Array.isArray(records)) throw new RexError("the reply listed no records", "unknown");
  for (const record of records) {
    const command = record && typeof record === "object" ? (record as Record<string, unknown>)["command"] : null;
    if (!Array.isArray(command) || command.length !== 2 || command[0] !== REX_TILE_SHELL || typeof command[1] !== "string" || !command[1].startsWith(`${dir}/`)) continue;
    const owner = (record as Record<string, unknown>)["owner"];
    const pid = owner && typeof owner === "object" ? (owner as Record<string, unknown>)["pid"] : null;
    return { file: command[1], owner: typeof pid === "number" ? pid : null, trusted: (record as Record<string, unknown>)["trusted"] === true };
  }
  return null;
}

const sameFiles = (actual: string[], expected: string[]) =>
  actual.length === expected.length && [...actual].sort().every((file, i) => file === [...expected].sort()[i]);

/** The daemon tmux server's clients by pid, and each process's parent and command line by pid. */
type Processes = { clients: Map<string, Client>; table: Map<string, { ppid: string; args: string }> };

/**
 * Whether a tile still shows its seat, the way its attach program shows it (`tile-attach.ts`; its argv is
 * `/bin/sh -c <script> openrig-tile <session> <tmux> <server...>`):
 * - writable: the program is a tmux client of the seat's session, writable, or runs one as its child (it follows a
 *   replaced seat that way). A client that switched to another session no longer shows this seat.
 * - read-only: the program mirrors the seat's screen and is no tmux client, so it's live while the record's own process
 *   still runs this tile's program for this seat.
 */
function tileLive(owner: number | null, pane: ComposedPane, { clients, table }: Processes): boolean {
  const argv = pane.attachArgv;
  if (owner === null || !argv || (argv[3] !== "openrig-tile" && !tileAttachmentNodeId(argv))) return false;
  const pid = String(owner);
  if (pane.readOnly) return table.get(pid)?.args.endsWith(` ${argv.slice(3).join(" ")}`) ?? false;
  return [...clients].some(([client, { session, readOnly }]) =>
    (client === pid || table.get(client)?.ppid === pid) && session === argv[4] && !readOnly);
}

export class RexAdapter implements TerminalProvider {
  readonly name = "rex";
  readonly panesPerPage = REX_PANES_PER_PAGE;
  private readonly transport: RexTransport;
  private readonly newLaunchToken: () => string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private launchCounter = 0;
  private lastProbe: ProbeEntry | null = null;
  private readonly tilesOpened?: (seats: string[]) => Promise<void>;
  private readonly tileDirPath?: string;
  private readonly exec?: (file: string, args: string[], timeoutMs?: number) => Promise<string>;

  constructor(deps: {
    transport: RexTransport; newLaunchToken?: () => string; sleep?: (ms: number) => Promise<void>; now?: () => number;
    /** Called with the local seats whose tiles opened, so their agent and state can be shown on the tiles. */
    tilesOpened?: (seats: string[]) => Promise<void>;
    /** OpenRig's folder for tile files, which Rex restarts after it restarts (`rex-tile-files.ts`). Without it a tile
     *  runs its attach program inline, as before, and Rex can't restart it. */
    tileDir?: string;
    /** Runs a program and returns its stdout: the daemon tmux server's clients and the process table, read to confirm
     *  that a session's tiles still show their seats before it's reused. With `timeoutMs` the program is ended at it and
     *  the call settles once it has. */
    exec?: (file: string, args: string[], timeoutMs?: number) => Promise<string>;
  }) {
    this.transport = deps.transport;
    this.tilesOpened = deps.tilesOpened;
    this.tileDirPath = deps.tileDir;
    this.exec = deps.exec;
    this.newLaunchToken = deps.newLaunchToken ?? (() => `l${(this.launchCounter += 1)}`);
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
  }

  /** A status report asks for status() then liveness(); one probe answers both. */
  private probe(): Promise<RexProbeResult> {
    const last = this.lastProbe;
    if (last && (last.settledAt === undefined || this.now() - last.settledAt < PROBE_REUSE_MS)) return last.result;
    const entry: ProbeEntry = { result: this.transport.probe() };
    const settle = () => { entry.settledAt = this.now(); };
    entry.result.then(settle, settle);
    this.lastProbe = entry;
    return entry.result;
  }

  async status(): Promise<ProviderStatus> {
    try {
      const probe = await this.probe();
      return {
        provider: this.name,
        available: probe.alive,
        ...(probe.version ? { version: probe.version } : {}),
        capabilities: { cli: probe.alive, "session.create": probe.alive, "session.new_window": probe.alive },
        ...(probe.instanceId ? { server: { instanceId: probe.instanceId } } : {}),
      };
    } catch {
      return { provider: this.name, available: false, capabilities: {} };
    }
  }

  async liveness(): Promise<ProviderLiveness> {
    try {
      const probe = await this.probe();
      return probe.alive ? { alive: true } : { alive: false, detail: probe.detail ?? "the Rex server is not answering" };
    } catch (err) {
      return { alive: false, detail: describe(err) };
    }
  }

  /** Requests and reads that end by `deadline`. */
  private budget(deadline: number, message: string): Budget {
    const left = () => deadline - this.now();
    const exec = this.exec;
    return {
      request: (method, params) => {
        const ms = left();
        return ms > 0 ? this.transport.request(method, params, Math.min(ms, REQUEST_TIMEOUT_MS)) : Promise.reject(new OutOfTime(message));
      },
      ...(exec ? { exec: (file: string, args: string[]) => {
        const ms = left();
        return ms > 0 ? exec(file, args, ms) : Promise.reject(new OutOfTime(message));
      } } : {}),
      left,
    };
  }

  /** The plain label, or the next free numbered one when a view by that name is already open. Without the open
   *  sessions (Rex didn't list them in time) it's the plain label. */
  private freeSessionLabel(plain: string, sessions: unknown[] | null): string {
    const open = (sessions ?? []).flatMap((s) => (s && typeof s === "object" && typeof (s as Record<string, unknown>)["label"] === "string" ? [(s as Record<string, string>)["label"]!] : []));
    if (!open.includes(plain)) return plain;
    const numbered = (n: number) => `${rexLabel(plain, REX_LABEL_LIMIT - ` (${n})`.length)} (${n})`;
    let n = 2;
    while (open.includes(numbered(n))) n++;
    return numbered(n);
  }

  /** Each tile's file, by pane. A tile without one runs its attach program inline and Rex can't restart it; the notes
   *  say so once. */
  private tileFiles(view: ComposedView, notes: string[]): { dir?: string; files: Map<ComposedPane, string> } {
    const files = new Map<ComposedPane, string>();
    if (!this.tileDirPath) return { files };
    let dir: string | undefined;
    let failure: string | undefined;
    try {
      dir = rexTileDir(this.tileDirPath);
      for (const [page, panes] of view.pages.entries()) {
        for (const [index, pane] of panes.entries()) {
          if (pane.attachArgv?.length) files.set(pane, writeRexTileFile(dir, pane.attachArgv, rexTileOwner(view, page, index)));
        }
      }
    } catch (err) {
      failure = describe(err);
    }
    if (failure) notes.push(`OpenRig couldn't write the files Rex uses to restart these tiles (${failure}), so some tiles won't come back after Rex restarts.`);
    return { ...(dir ? { dir } : {}), files };
  }

  /**
   * A session that still shows this view, every tile live on its seat, found by OpenRig's own resume records. Each tile
   * file is named by the view that owns it (its id and descriptor), the tile's place in it and its attach program, so
   * a session whose records name exactly this view's files is this view in this arrangement. Never by a label, so a
   * session someone else named the same is never taken. Anything unconfirmed returns null, and the open adds a session.
   */
  private async reuseLiveSession(view: ComposedView, files: Map<ComposedPane, string>, dir: string, notes: string[],
    listed: { sessions: unknown[] } | { failure: unknown }, discovery: Budget): Promise<OpenViewResult | null> {
    const panes = view.pages.flat();
    if (!this.exec || panes.length === 0 || panes.some((pane) => !files.has(pane))) return null;
    const byFile = new Map(panes.map((pane) => [files.get(pane)!, pane] as const));
    const ask = discovery.request;
    const outOfTime = () => notes.push(`OpenRig stopped looking for a Rex session that already shows this view after ${REX_REUSE_BUDGET_MS / 1000} s, so this open adds a session.`);
    if (!("sessions" in listed)) {
      notes.push(`Rex didn't list its sessions (${describe(listed.failure)}), so OpenRig couldn't tell whether one already shows this view; this open adds a session.`);
      return null;
    }
    const { sessions } = listed;
    let processes: Processes | null | undefined;
    let unread = 0;
    let unreadReason = "";
    for (const session of [...sessions].reverse()) {
      const id = session && typeof session === "object" ? (session as Record<string, unknown>)["session_id"] : null;
      if (typeof id !== "string" || !id) continue;
      const labelValue = (session as Record<string, unknown>)["label"];
      const label = typeof labelValue === "string" ? labelValue : id;
      const tiles: Array<{ blockId: string; file: string; owner: number | null; trusted: boolean }> = [];
      try {
        const blocks = (await ask("session.list_blocks", { session_id: id }))["blocks"];
        if (!Array.isArray(blocks)) throw new RexError("the reply listed no blocks", "unknown");
        for (const block of blocks) {
          const blockId = block && typeof block === "object" ? (block as Record<string, unknown>)["block_id"] : null;
          if (typeof blockId !== "string" || !blockId) continue;
          const record = await tileRecord(ask, id, blockId, dir);
          if (record) tiles.push({ blockId, ...record });
        }
      } catch (err) {
        if (err instanceof OutOfTime) {
          outOfTime();
          return null;
        }
        // Unknown, not absent: say so below if no session is reused.
        unread++;
        unreadReason ||= describe(err);
        continue;
      }
      if (!sameFiles(tiles.map((tile) => tile.file), [...byFile.keys()])) continue;
      processes ??= await this.processes(view, discovery);
      if (!processes) {
        // A read ended at the budget is out of time, not unreadable.
        if (discovery.left() <= 0) {
          outOfTime();
          return null;
        }
        notes.push(`Rex session "${label}" holds this view, but OpenRig couldn't read the tmux clients and processes that show whether its tiles are live, so it was kept and a new session opened.`);
        return null;
      }
      if (!tiles.every((tile) => tileLive(tile.owner, byFile.get(tile.file)!, processes!))) {
        notes.push(`Rex session "${label}" holds this view, but not every tile still shows its seat, so it was kept and a new session opened.`);
        continue;
      }
      try {
        await ask("session.focus_block", { session_id: id, block_id: tiles[0]!.blockId });
      } catch (err) {
        if (err instanceof OutOfTime) {
          outOfTime();
          return null;
        }
        notes.push(`Rex session "${label}" already shows this view, but Rex didn't confirm focusing it (${describe(err)}), so it was kept and a new session opened.`);
        return null;
      }
      notes.push(`Rex session "${label}" already shows this view with every tile live, so it was reused; nothing new was opened.`);
      // Reuse keeps the setup advice until Rex trusts the tiles, as a new session's open does.
      if (tiles.some((tile) => !tile.trusted)) notes.push(untrustedTilesNote(dir));
      return {
        provider: this.name, ok: true, opened: [], absent: [...view.absent], degraded: [...view.degraded], pages: 0,
        space: { id, label }, reusedWorkspace: { id, tabId: tiles[0]!.blockId, view: view.id }, notes,
      };
    }
    if (unread > 0) notes.push(`Rex didn't answer OpenRig's read of ${unread > 1 ? `${unread} sessions'` : "1 session's"} tiles (${unreadReason}), so one of them may already show this view; this open adds a session.`);
    return null;
  }

  /** The daemon tmux server's clients, and every process's parent and command line, each read ended by the budget;
   *  null when either can't be read. */
  private async processes(view: ComposedView, budget: Budget): Promise<Processes | null> {
    const exec = budget.exec;
    if (!exec) return null;
    const clients = await readClients({ exec, serverArgs: view.localTmuxServer ?? [] });
    if (!clients) return null;
    try {
      const table = new Map<string, { ppid: string; args: string }>();
      for (const line of (await exec("/bin/ps", ["-A", "-ww", "-o", "pid=,ppid=,args="])).split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
        if (match) table.set(match[1]!, { ppid: match[2]!, args: match[3]! });
      }
      return { clients, table };
    } catch {
      return null;
    }
  }

  /** What to tell the person about Rex restarting these tiles, read from one opened tile's resume record. */
  private async restartNote(request: RexRequest, sessionId: string, blockId: string, dir: string): Promise<string | null> {
    let record: Awaited<ReturnType<typeof tileRecord>>;
    try {
      record = await tileRecord(request, sessionId, blockId, dir);
    } catch (err) {
      return `Rex didn't answer OpenRig's read of these tiles' restart records (${describe(err)}), so whether they come back after Rex restarts is unknown.`;
    }
    if (record?.trusted) return null;
    if (!record) return "Rex didn't show a restart record for these tiles, so they may not come back after Rex restarts.";
    return untrustedTilesNote(dir);
  }

  async openView(view: ComposedView, options?: OpenViewOptions): Promise<OpenViewResult> {
    const degraded: DegradedSeat[] = [...view.degraded];
    const opened: string[] = [];
    const base = { provider: this.name, absent: [...view.absent], degraded, opened };
    const degrade = (panes: ComposedPane[], reason: string) => {
      for (const pane of panes) degraded.push({ seat: pane.seat, host: REX_SURFACE_HOST, reason });
    };

    const started = this.now();
    const probe = await this.transport.probe();
    if (!probe.alive) {
      return { ...base, ok: false, pages: 0, code: "rex_unavailable", error: `${probe.detail ?? "the Rex server is not answering"}; is Rex running?` };
    }
    if (view.pages.length === 0) return { ...base, ok: view.opened.length === 0, pages: 0 };

    const notes: string[] = [];
    const { dir, files } = this.tileFiles(view, notes);
    // The whole open has one budget inside the CLI's wait. Reading the open sessions and the reuse search share its first
    // part, and the label below comes from that one read, so no discovery starts again after the search.
    const open = this.budget(started + REX_OPEN_BUDGET_MS, `the open's ${REX_OPEN_BUDGET_MS / 1000} s ran out before OpenRig asked Rex`);
    const discovery = this.budget(this.now() + REX_REUSE_BUDGET_MS, `the search's ${REX_REUSE_BUDGET_MS / 1000} s ran out before OpenRig asked Rex`);
    let listed: { sessions: unknown[] } | { failure: unknown };
    try {
      const sessions = (await discovery.request("session.list", {}))["sessions"];
      if (!Array.isArray(sessions)) throw new RexError("the reply listed no sessions", "unknown");
      listed = { sessions };
    } catch (failure) {
      listed = { failure };
    }
    if (options?.reuseLive && dir) {
      const reused = await this.reuseLiveSession(view, files, dir, notes, listed, discovery);
      if (reused) return reused;
    }
    const labels = planTileLabels(view, this.newLaunchToken());
    // A saved view can resolve to a rig: id too; only a rig view opened as such takes its seats' names.
    const seatLabels = view.id.startsWith("rig:") && view.viewDescriptor?.kind !== "fixed";
    const tileCommand = (pane: ComposedPane) => { const file = files.get(pane); return file ? [REX_TILE_SHELL, file] : undefined; };
    const grids = view.pages.map((page) => buildRexGrid(page, view.columns, tileCommand));
    const plain = rexLabel(labels.space);
    const label = this.freeSessionLabel(plain, "sessions" in listed ? listed.sessions : null);
    let sessionId: string;
    try {
      // Empty first: blocks in a create's own windows stay owned by this short-lived client, holding back the app's resize.
      const created = await open.request("session.create", { label });
      if (typeof created["session_id"] !== "string" || !created["session_id"]) throw new RexError("the reply named no session", "unknown");
      sessionId = created["session_id"];
    } catch (err) {
      const unknown = outcomeUnknown(err);
      const reason = unknown
        ? `Rex didn't confirm creating session "${label}" (${describe(err)}); it may exist. Check Rex before retrying.`
        : `rex session.create failed: ${describe(err)}`;
      for (const page of view.pages) degrade(page, reason);
      return { ...base, ok: view.opened.length === 0, pages: 0, error: reason, code: unknown ? "rex_outcome_unknown" : "rex_session_failed" };
    }

    const tiles: RexTile[] = [];
    let painted = 0;
    let firstFailure: string | undefined;
    const uncertainPages: number[] = [];
    for (const [index, pagePanes] of view.pages.entries()) {
      try {
        const window = await open.request("session.new_window", {
          session_id: sessionId, window_label: rexLabel(seatLabels ? namedTabLabel(pagePanes) : labels.pages[index]!), ...(index > 0 ? { focus: false } : {}), layout: grids[index]!.root,
        });
        const ids = window["block_ids"];
        painted++;
        pagePanes.forEach((pane, i) => tiles.push({ pane, blockId: Array.isArray(ids) ? ids[i] : undefined }));
      } catch (err) {
        if (outcomeUnknown(err)) {
          uncertainPages.push(index + 1);
          degrade(pagePanes, `Rex didn't confirm page ${index + 1} of session "${label}" (${describe(err)}); its tiles may be open`);
          continue;
        }
        const reason = `rex session.new_window failed: ${describe(err)}`;
        firstFailure ??= reason;
        degrade(pagePanes, reason);
      }
    }
    const space = { id: sessionId, label };
    const unconfirmed = uncertainPages.length === 0 ? undefined
      : `Rex didn't confirm page${uncertainPages.length > 1 ? "s" : ""} ${uncertainPages.join(", ")} of session "${label}", so those seats are listed as degraded but may be open. Check the session in Rex before retrying.`;
    if (painted === 0 && unconfirmed) {
      // The session may hold tiles, so it stays.
      return { ...base, ok: view.opened.length === 0, pages: 0, error: unconfirmed, code: "rex_outcome_unknown", space };
    }
    if (painted === 0) {
      try {
        await open.request("session.destroy", { session_id: sessionId });
      } catch (err) {
        notes.push(`Rex may have kept the empty session "${label}" (${describe(err)}); close it in Rex if it's still open.`);
      }
      return { ...base, ok: view.opened.length === 0, pages: 0, error: firstFailure, code: "rex_session_failed", ...(notes.length ? { notes } : {}) };
    }
    if (unconfirmed) notes.push(unconfirmed);

    if (label !== plain) notes.push(`A view named "${plain}" is already open, so this one is "${label}".`);
    if (open.left() > REX_TILE_SETTLE_MS) await this.sleep(REX_TILE_SETTLE_MS);
    const reasons = await exitedTiles(open.request, sessionId, tiles, notes);
    const local: string[] = [];
    tiles.forEach(({ pane }, i) => {
      const reason = reasons[i];
      if (reason) degrade([pane], reason);
      else {
        opened.push(pane.seat);
        if (!pane.host) local.push(pane.seat);
      }
    });
    if (dir) {
      const index = tiles.findIndex((tile, i) => !reasons[i] && files.has(tile.pane) && typeof tile.blockId === "string");
      const note = index < 0 ? null : await this.restartNote(open.request, sessionId, tiles[index]!.blockId as string, dir);
      if (note) notes.push(note);
    }
    // The tiles' status follows on its own; the view's result doesn't wait for it.
    if (local.length > 0) void this.tilesOpened?.(local).catch(() => {});
    return {
      ...base,
      ok: opened.length > 0 || view.opened.length === 0,
      pages: painted,
      space,
      ...(notes.length ? { notes } : {}),
    };
  }
}
