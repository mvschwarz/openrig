// The herdr-app terminal provider: OpenRig views as Rig-layout views in a herdr-app client. One provider instance
// serves one app home.
//
// A view opens as:
//   1. journal (each viewer with its op nonce, before anything starts);
//   2. viewers started by herdr-core, outside every tab (`hc run --bg --no-parent`, openrig.* labels), each the
//      view's own tile for its seat (an interactive local one shows the seat read-only until its gate opens, then
//      attaches with plain tmux; a read-only one only shows it), each waiting after its tile ends instead of exiting (an exiting viewer
//      makes herdr collapse the layout), and kept (`--keep`): each runs from a resume file that reports its own command
//      to herdr-core (OSC 7577), so after a core restart the same viewer runs again at the same address. A kept terminal
//      core brings back as a plain shell instead is no longer the viewer, and is never shown as one;
//   3. ONE atomic write of layouts/rig.json: the person's layout with OpenRig's stack beside their tabs, each view an
//      equal, padded grid with a title row per cell;
//   4. for an explicit open: show the Rig layout, wait for the app to acknowledge the write, select the view (the
//      strip then focuses its first live cell).
// Opening a view again reuses the earlier open's views while every viewer still runs the same seat's tile; otherwise
// the new open replaces them. Only records of the same OpenRig view (its id) are ever reused or replaced.
// Removing viewers (close, rollback, a viewer that ended) rewrites the file FIRST and ends a viewer only after the
// app has acknowledged a revision that no longer shows it, and only when the viewer is verifiably OpenRig's
// (journal + labels + exact argv). Anything uncertain is left running and reported.
//
// With no window on this machine (nothing at the app home's socket) and a herdr-core that answers, a view is placed in
// that core instead: its viewers start with herdr's own space and tab labels (one tab per seat), so any herdr-app
// connected to this machine shows them. Nothing local can see that window, so the result says placed, not seen; core
// views never enter the Rig layout file, and closing one ends its verified viewers directly.
import { existsSync, mkdirSync } from "node:fs";
import { mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { resumeScript, writeResumeScript } from "./rex-tile-files.js";
import { readProcessTable } from "../process-table.js";
import { tileAttachArgv, tileAttachmentNodeId } from "./tile-attach.js";
import { cellFor, cellId, deriveRigLayout, RIG_LAYOUT, RIG_STACK, type RigView } from "./herdr-app-layout.js";
import { awaitApplied, newNonce, type ClientState, type HerdrAppClientFiles, type PendingEnd, type ViewerRecord, type ViewRecord } from "./herdr-app-state.js";
import { describeCore, type AppReply, type HcRunner, type HerdrAppClient } from "./herdr-app-transport.js";
import type { ComposedPane, ComposedView, OpenViewResult, ProviderLiveness, ProviderStatus, TerminalProvider } from "./terminal-provider.js";

export const HERDR_APP_PROVIDER = "herdr-app";

/** Why a seat of a view herdr-app hasn't confirmed showing is degraded, not opened (`pane_unconfirmed`). */
export const HERDR_APP_UNCONFIRMED_REASON = "herdr-app has not confirmed showing this view. It is in the Rig layout file, and its viewer runs; check the window before opening it again.";
/** Why a seat of a reused view is degraded: its viewer couldn't be verified as running now, so it's left as it is. */
export const HERDR_APP_UNVERIFIED_REASON = "OpenRig could not verify this seat's viewer just now (herdr-core could not be asked, or it can't tell yet whether the viewer herdr-core restarted runs again). It is left as it is, not ended; open the view again once it can be checked.";
/** Why a seat is degraded when herdr-app showed the view only after its cell's window ended: the cell takes no input. */
export const HERDR_APP_GATE_EXPIRED_REASON = "herdr-app showed this view only after this cell stopped waiting for it, so the cell takes no input. Open the view again to replace it.";
/** Why a seat is degraded when its gate file was written just as its cell's window ended: the cell may have seen it in
 *  time or not, and removing the file couldn't undo a cell that did. */
export const HERDR_APP_GATE_UNKNOWN_REASON = "herdr-app showed this view just as this cell stopped waiting for it, so whether the cell takes input is unknown (a cell that says it stopped waiting takes none). Open the view again to replace it.";

/** How long a viewer start with an unknown `hc run` outcome is polled before OpenRig stops tracking it. */
export const UNKNOWN_START_TTL_MS = 10 * 60 * 1000;

/**
 * `hc` error kinds that mean `terminal.run` rejected the request before allocating or spawning a terminal
 * (`ref/herdr-core` `rpc.rs`, `cli.rs`, `terminals.rs`). Every other kind (including `internal`, `unavailable`,
 * `spawn_failed`, or a missing/unknown kind) is treated as an uncertain start and tracked by its nonce.
 */
const DEFINITE_HC_ERROR_KINDS = new Set(["invalid_params", "not_found", "conflict", "name_taken", "usage"]);

/** herdr-core panes may run programs with TERM=dumb, whose terminfo has no `clear` capability, so a tmux client refuses
 *  with "open terminal failed: terminal does not support clear". When the inherited TERM can't be verified as
 *  clear-capable, use xterm-256color. */
const TERM_GUARD = 'if ! (command -v infocmp >/dev/null 2>&1 && infocmp "$TERM" 2>/dev/null | grep -q "clear="); then TERM=xterm-256color; export TERM; fi;';
/** Waits after the tile ends, so the terminal never ends on its own; OpenRig rewrites the cell, then ends it. The wait is
 *  the wrapper's child, not an exec, so the wrapper stays the terminal's own process with its command line (`resumedAs`). */
const VIEWER_ENDED = 'status=$?; printf "\\r\\n%s\\r\\n" "The seat session ended here (exit $status). OpenRig will update this view; nothing else runs in this cell."; tail -f /dev/null';
const VIEWER_WRAPPER = `shift; ${TERM_GUARD} "$@"; ${VIEWER_ENDED}`;
/** herdr-core runs a terminal that no pane shows at its headless size, 200x120 unless the person configured another
 *  (herdr-core `config.rs`), and a client of the seat at that size would size the seat's window for everyone else. */
export const HEADLESS_SIZE = { cols: 200, rows: 120 };
/** Beside the writable tile: while the cell's terminal is at the headless size, so no pane shows it, the tile's tmux
 *  client ignores size; at any other size it sizes the seat like any client a person types in. tmux 3.2 or later sets
 *  client flags at runtime (refresh-client -f); with an older tmux this does nothing and the tile behaves as before.
 *  Reads the writable tile's own positional contract (openrig-tile, session, tmux, server arguments) from "$@" and
 *  leaves $w set to the watcher, which ends with the wrapper. */
const HEADLESS_WATCH = [
  'w=; t=$(tty 2>/dev/null) || t=;',
  'case "$t" in /dev/*) (p=$$; x=$3; shift 3;',
  // tmux 3.0 and 3.1 (with or without a patch letter, such as 3.1c) have no client flags at runtime; 3.10 and later do.
  'case "$("$x" -V 2>/dev/null)" in "tmux "[12].*|"tmux 3.0"|"tmux 3.0"[!0-9]*|"tmux 3.1"|"tmux 3.1"[!0-9]*) exit 0;; esac;',
  // tmux keeps flags per client, and the tile attaches a new client on the same terminal when the seat is replaced: while the
  // cell is at the headless size the flag is set again about once a second, so a new client never sizes the seat for long. At any
  // other size a new client already sizes it, as a client a person types in should.
  'd=; c=0; while kill -0 "$p" 2>/dev/null; do n=$(stty size <"$t" 2>/dev/null) || break; c=$((c + 1));',
  `if [ "$n" != "$d" ] || { [ "$n" = "${HEADLESS_SIZE.rows} ${HEADLESS_SIZE.cols}" ] && [ "$c" -ge 5 ]; }; then c=0; if [ "$n" = "${HEADLESS_SIZE.rows} ${HEADLESS_SIZE.cols}" ]; then k=ignore-size; else k=!ignore-size; fi;`,
  '"$x" "$@" refresh-client -t "$t" -f "$k" 2>/dev/null && d=$n; fi;',
  'sleep 0.2 2>/dev/null || sleep 1; done) </dev/null >/dev/null 2>&1 & w=$!;; esac;',
].join(" ");
/** An interactive local viewer until the app has shown it: the read-only tile (it shows the seat and takes no input)
 *  runs until OpenRig writes this viewer's gate file, then the view's writable tile runs in its place. Input that came
 *  before (typed in the cell, or written to the terminal with hc send) is dropped, never delivered late. If the gate's
 *  window ends first, the cell says so and stays closed. Arguments: the gate file, the window's end (epoch seconds),
 *  the line shown when it ends, the read-only tile's script, then the writable tile's argv. */
const GATED_WRAPPER = [
  "shift;", TERM_GUARD,
  "g=$1; u=$2; m=$3; ro=$4; shift 4; a=$1; b=$2; c=$3; shift 3;",
  // The read-only tile keeps the terminal as its input, so its stty applies (no echo). A background job's stdin is
  // /dev/null before any redirection, so the terminal is kept on fd 3 first.
  'exec 3<&0; "$a" "$b" "$ro" "$@" <&3 3<&- & v=$!; exec 3<&-;',
  'while [ ! -e "$g" ] && kill -0 "$v" 2>/dev/null && [ "$(date +%s)" -lt "$u" ]; do sleep 0.2 2>/dev/null || sleep 1; done;',
  'if [ -e "$g" ] && kill -0 "$v" 2>/dev/null; then kill "$v" 2>/dev/null; wait "$v" 2>/dev/null;',
  // Non-blocking reads until one comes back empty: whatever was waiting on the terminal is gone.
  'if [ -t 0 ]; then stty -icanon min 0 time 0 2>/dev/null; while [ "$(dd bs=65536 count=1 2>/dev/null | wc -c)" -gt 0 ]; do :; done; stty sane 2>/dev/null; fi;',
  HEADLESS_WATCH,
  '"$a" "$b" "$c" "$@"; s=$?; if [ -n "$w" ]; then kill "$w" 2>/dev/null; fi; (exit "$s");',
  // The window ended with the gate still closed: no tile at all from here, and the cell says why. It waits as the wrapper's
  // child, as VIEWER_ENDED does, and the wrapper ends when the wait does.
  'elif kill -0 "$v" 2>/dev/null; then kill "$v" 2>/dev/null; wait "$v" 2>/dev/null; printf "\\033[H\\033[2J\\r\\n%s\\r\\n" "$m"; tail -f /dev/null; exit;',
  'else wait "$v"; fi;',
  VIEWER_ENDED,
].join(" ");
/** An interactive viewer placed in herdr-core: the view's writable tile from the start, as a remote ssh cell takes input
 *  (nothing on this machine can see the window that shows it, so there's no gate to open), beside the headless-size
 *  watch, so a tile no pane shows yet never sizes its seat. Arguments: the writable tile's argv. */
const CORE_WRAPPER = [
  "shift;", TERM_GUARD,
  "a=$1; b=$2; c=$3; shift 3;",
  HEADLESS_WATCH,
  '"$a" "$b" "$c" "$@"; s=$?; if [ -n "$w" ]; then kill "$w" 2>/dev/null; fi; (exit "$s");',
  VIEWER_ENDED,
].join(" ");

/** An interactive viewer's gate: its file, when its window ends (epoch seconds), and the line its cell shows then. */
export interface ViewerGate { path: string; until: number; expired: string }

/** The same seat's read-only tile, from the composed tile `sh -c <script> openrig-tile <session> <tmux> <server...>`
 *  (tile-attach.ts). Only when rebuilding the writable tile from those parts gives back the composed argv exactly, so a
 *  different shape (another script, flag or tag) gives null and nothing is built from a guess. Words after tmux are the
 *  tile's server arguments by its own positional contract, so both tiles get all of them. */
export function readOnlyTile(attach: readonly string[]): string[] | null {
  const [, flag, , tag, session, tmux] = attach;
  const nodeId = tileAttachmentNodeId(attach);
  if (attach.length < 6 || flag !== "-c" || (tag !== "openrig-tile" && !nodeId) || !session || !tmux) return null;
  const server = attach.slice(6);
  const writable = tileAttachArgv(tmux, server, session, false, undefined, undefined, nodeId);
  if (writable.length !== attach.length || writable.some((word, i) => word !== attach[i])) return null;
  return tileAttachArgv(tmux, server, session, true, undefined, undefined, nodeId);
}

/** An interactive cell whose read-only tile couldn't be built: it shows this and takes no input (fail closed). */
const UNSHAPED_TILE = 'printf "\\r\\n%s\\r\\n" "OpenRig could not build a read-only view of this seat (the tile command has a shape this OpenRig does not know), so this cell takes no input. Open the view with --window, or update OpenRig."; exec tail -f /dev/null';

/** A viewer's argv. A remote pane runs its ssh paneCommand as composed, and a read-only local pane its read-only tile;
 *  OpenRig rewrites neither. An interactive local pane shows the read-only tile until its gate opens and the view's
 *  writable tile after (`GATED_WRAPPER`); without a gate, or with a tile it can't read, it takes no input at all. */
export function viewerArgv(pane: Pick<ComposedPane, "attachArgv" | "paneCommand" | "readOnly">, nonce: string, gate?: ViewerGate): string[] {
  if (!pane.attachArgv) return ["/bin/sh", "-c", VIEWER_WRAPPER, "openrig-viewer", nonce, "/bin/sh", "-c", pane.paneCommand];
  if (pane.readOnly) return ["/bin/sh", "-c", VIEWER_WRAPPER, "openrig-viewer", nonce, ...pane.attachArgv];
  const readOnly = readOnlyTile(pane.attachArgv);
  // Never the writable tile without its gate: no gate, or a tile shape this code can't read, fails closed.
  if (!gate || !readOnly) return ["/bin/sh", "-c", VIEWER_WRAPPER, "openrig-viewer", nonce, "/bin/sh", "-c", UNSHAPED_TILE, "openrig-unshaped"];
  return ["/bin/sh", "-c", GATED_WRAPPER, "openrig-viewer", nonce, gate.path, String(gate.until), gate.expired, readOnly[2]!, ...pane.attachArgv];
}

/** A viewer's argv in herdr-core placement: an interactive local pane runs its writable tile at once (`CORE_WRAPPER`);
 *  remote and read-only panes run as `viewerArgv` runs them, and a tile shape this code can't read still takes no input. */
export function coreViewerArgv(pane: Pick<ComposedPane, "attachArgv" | "paneCommand" | "readOnly">, nonce: string): string[] {
  if (!pane.attachArgv || pane.readOnly || !readOnlyTile(pane.attachArgv)) return viewerArgv(pane, nonce);
  return ["/bin/sh", "-c", CORE_WRAPPER, "openrig-viewer", nonce, ...pane.attachArgv];
}

/** A core-placed viewer's argv with the seat's label where herdr-app names the tab. herdr-app reads
 *  `sh -c '<script using "$@">' $0 <word> …` as a shell wrapper and names the program, which unnamed tabs show, after
 *  <word> (herdr-app `programs.rs`). Every viewer argv here is `/bin/sh -c <script> openrig-viewer <nonce> …`, so the
 *  label goes before the nonce and the script's added first `shift` drops it: the wrapper still reads its own arguments. */
export function tabLabelledArgv(argv: readonly string[], label: string): string[] {
  const [sh, flag, script, zero, ...rest] = argv;
  return [sh!, flag!, `shift; ${script!}`, zero!, label, ...rest];
}

/** A pane's attach program as the view composed it: its tile, or its ssh command. */
const composedTile = (pane: Pick<ComposedPane, "attachArgv" | "paneCommand">): string[] => pane.attachArgv ? [...pane.attachArgv] : [pane.paneCommand];

/** What an open says about interactive cells whose read-only tile couldn't be built. */
function unshapedNote(labels: string[]): string {
  const one = labels.length === 1;
  return `${labels.join(", ")}: OpenRig could not build a read-only view of ${one ? "this seat" : "these seats"} (the tile command has a shape this OpenRig does not know), so ${one ? "its cell takes" : "their cells take"} no input and ${one ? "says" : "say"} so. Open the view with --window, or update OpenRig.`;
}

/** A folder name from a view's display name and id (herdr names a space after its first terminal's folder). */
const folderName = (view: Pick<ViewRecord, "id" | "name">) => `${view.name}-${view.id}`.replace(/[^A-Za-z0-9._-]+/g, "-");

export interface HerdrAppProviderDeps {
  files: HerdrAppClientFiles;
  app: HerdrAppClient;
  hc: HcRunner;
  /** This OpenRig instance (label openrig.daemon): another daemon's viewers are never claimed. */
  daemonInstance: string;
  /** OpenRig's own folder the viewers start in. */
  viewerCwd: string;
  /** Where a core-placed view's viewers start, one folder per view (default: `spaces` beside `viewerCwd`). */
  spacesDir?: string;
  /** Where each viewer's resume file goes (default: `tiles` beside `viewerCwd`). */
  tilesDir?: string;
  /** The command line of the live process with this pid, from the OS process table: null when there is none, "unknown"
   *  when the table can't be read (default: readProcessTable). */
  processCommand?(pid: number): Promise<string | null | "unknown">;
  /** Installs or checks OpenRig's mods in this app home; never replaces a mod the person changed. `ok: false` only when a
   *  needed mod is missing and could not be installed; a folder left as the person's is a note, and the view opens. */
  ensureMods(): Promise<{ ok: true; notes?: string[] } | { ok: false; error: string }>;
  /** Called when this provider starts owned-view work (an open about to start viewers, a close): prepares what only
   *  that work needs (the viewers folder, the hc events watcher). A status, preview or listing never calls it. */
  ownWork?(): void;
  ackTimeoutMs?: number;
  /** How long an interactive viewer's gate keeps waiting for the app to show it (late acknowledgement, a failed gate
   *  write), across a daemon restart. */
  gateWindowMs?: number;
  /** How often a pending gate checks whether the app shows its viewer yet. */
  gatePollMs?: number;
  nonce?(): string;
  /** This daemon's machine, named when no window answers here (default: os.hostname()). */
  hostname?(): string;
  now?(): Date;
}

type Removal = { terminal: string | null; seat?: string; cellId: string; nonce: string; argv: string[]; since: string; placement?: "core" };

/** What core says about a terminal. Only a definite answer counts as gone: `not_found`, or a record that is no longer
 *  live. A timeout or an unreachable core is `unknown`, and the viewer stays tracked. */
async function terminalState(hc: HcRunner, terminal: string): Promise<{ state: "live"; record: TerminalRecord } | { state: "gone" } | { state: "unknown"; reason: string }> {
  const got = await hc(["get", "--json", terminal]);
  const record = got.json as TerminalRecord | null;
  if (got.exit === 0 && record && typeof record === "object") return record.state === "live" ? { state: "live", record } : { state: "gone" };
  if (got.error?.kind === "not_found") return { state: "gone" };
  return { state: "unknown", reason: got.error?.message ?? `hc exited ${got.exit}` };
}

type TerminalRecord = { state?: unknown; argv?: unknown; labels?: Record<string, unknown>; pid?: unknown };

function fail(code: string, error: string, extra: Partial<OpenViewResult> = {}): OpenViewResult {
  return { provider: HERDR_APP_PROVIDER, ok: false, opened: [], absent: [], degraded: [], pages: 0, error, code, ...extra };
}

const describe = (reply: AppReply) => reply.kind === "ok" ? "ok" : reply.kind === "refused" ? reply.error : `${reply.kind}: ${reply.reason}`;

export class HerdrAppProvider implements TerminalProvider {
  readonly name = HERDR_APP_PROVIDER;
  readonly panesPerPage = 16;
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  /** Cells a pending-gate follower already follows (never two followers for one cell). */
  private readonly watching = new Set<string>();
  /** The followers' timers: each wakes its sleeper early on stop. */
  private readonly timers = new Map<ReturnType<typeof setTimeout>, () => void>();

  constructor(private readonly deps: HerdrAppProviderDeps) {}

  /** Ends this provider's own waits (daemon shutdown). Viewers, gates and files are left as they are. */
  stop(): void {
    this.stopped = true;
    for (const [timer, wake] of this.timers) { clearTimeout(timer); wake(); }
    this.timers.clear();
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.timers.delete(timer); resolve(); }, ms);
      timer.unref?.();
      this.timers.set(timer, resolve);
    });
  }

  /** The file whose existence lets this viewer take input (in OpenRig's own viewers folder). */
  private gatePath(nonce: string): string { return join(this.deps.viewerCwd, `${nonce}.shown`); }
  /** This viewer's resume file. */
  private tilePath(nonce: string): string { return join(this.deps.tilesDir ?? join(dirname(this.deps.viewerCwd), "tiles"), `${nonce}.sh`); }
  private async processCommand(pid: number): Promise<string | null | "unknown"> {
    if (this.deps.processCommand) return this.deps.processCommand(pid);
    try {
      return (await readProcessTable()).find((row) => row.pid === pid)?.command ?? null;
    } catch {
      return "unknown";
    }
  }

  /** Whether a kept terminal whose program herdr-core restarted runs this viewer again. herdr-core reports a recovered
   *  terminal's argv as its shell whether it ran the resume command or fell back to a shell (herdr-core 0.1.23
   *  `kept.rs`). Its resume launch execs into the command, and from then until its terminal ends the viewer's wrapper is the
   *  terminal's process (`/bin/sh -c … openrig-viewer [<tab name>] <nonce> …`): its tiles, and its wait once a tile ends or its
   *  gate's window does, run as its children. So the live process at the pid herdr-core reports, as the OS table shows it
   *  now, is the evidence: our nonce there is this viewer, in this process's lifetime.
   *  A program that only reused the number, or a resume that hasn't reached the viewer yet, shows no nonce. Without a
   *  resume file herdr-core can't have run the viewer, so that is another program; anything else is unknown, and is read
   *  again at the next reconcile. */
  private async resumedAs(nonce: string, pid: unknown): Promise<"viewer" | "other" | "unknown"> {
    const command = typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? await this.processCommand(pid) : "unknown";
    const word = nonce.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // A core-placed viewer has its tab name between the two (`openrig-viewer <tab name> <nonce>`), so the nonce is a
    // whole word anywhere after `openrig-viewer`.
    if (typeof command === "string" && command !== "unknown" && new RegExp(`(?:^| )openrig-viewer (?:.* )?${word}(?: |$)`).test(command)) return "viewer";
    return existsSync(this.tilePath(nonce)) ? "unknown" : "other";
  }

  /** How hc runs a viewer so herdr-core can restart it: `/bin/sh <file>`, where the file reports that command as the
   *  terminal's resume record (OSC 7577) and then runs `program`. After herdr-core loses the program (a core restart, a
   *  reboot), it runs the same command in the same terminal, so the viewer comes back at its address, with its labels,
   *  its gate file and the argv OpenRig verifies. `label` names a core-placed tab, as `tabLabelledArgv` does. A file
   *  that can't be written leaves the viewer as it was: `program` itself, not kept. */
  private resumable(nonce: string, program: string[], label?: string): { argv: string[]; keep?: true } {
    const file = this.tilePath(nonce);
    const launcher = ["/bin/sh", "-c", 'exec /bin/sh "$1"', "openrig-viewer", file];
    // herdr-core refuses a resume record whose arguments hold control characters (herdr-core 0.1.23 `resume/protocol.rs`,
    // Rust's char::is_control: C0, DEL and C1), so the tab name in the record has them as spaces; the viewer program keeps
    // the label as it is.
    const argv = label ? tabLabelledArgv(launcher, label.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")) : launcher;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeResumeScript(file, resumeScript(argv, program,
        "# An OpenRig viewer in herdr-core: tells herdr-core how to restart it, then runs the viewer. Written by the OpenRig daemon."));
      return { argv, keep: true };
    } catch {
      return { argv: program };
    }
  }
  /** A pending gate's deadline: wall clock, so it holds across a restart. */
  private gateDeadline(): string { return new Date(Date.now() + this.gateWindow()).toISOString(); }
  private gateWindow(): number { return this.deps.gateWindowMs ?? 10 * 60 * 1000; }
  /** What an interactive cell says when its gate's window ends before herdr-app showed the view. */
  private gateExpired(view: string): string {
    return `herdr-app did not show this view within ${this.windowText()} of its open, so this cell takes no input. Reopen it with: rig terminal open ${view} --provider herdr-app`;
  }
  private windowText(): string {
    const minutes = Math.round(this.gateWindow() / 60_000);
    return minutes >= 1 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${Math.round(this.gateWindow() / 1000)} seconds`;
  }

  get appHome(): string { return this.deps.files.appHome; }

  /** One operation at a time per client: every write is derived from the latest journal. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  private nonce(): string { return this.deps.nonce?.() ?? newNonce(); }
  private now(): string { return (this.deps.now?.() ?? new Date()).toISOString(); }
  private host(): string { return this.deps.hostname?.() ?? hostname(); }

  /** The herdr-core this provider starts viewers in. */
  private core(): { session: string; socket?: string } {
    return this.deps.hc.core ?? {
      session: process.env.HC_SESSION || "default",
      ...(process.env.HC_SOCKET ? { socket: process.env.HC_SOCKET } : {}),
    };
  }

  /** Whether this machine's herdr-core answers a listing (only this daemon's own terminals, so it stays small). */
  private async coreAnswers(): Promise<{ ok: true } | { ok: false; reason: string }> {
    const listed = await this.deps.hc(["ls", "--json", "--label", `openrig.daemon=${this.deps.daemonInstance}`]);
    return listed.exit === 0 ? { ok: true } : { ok: false, reason: listed.error?.message ?? `hc exited ${listed.exit}` };
  }

  /** A core-placed view's own folder: its viewers start there, and herdr names the space after it. */
  private spaceFolder(view: Pick<ViewRecord, "id" | "name">): string {
    return join(this.deps.spacesDir ?? join(dirname(this.deps.viewerCwd), "spaces"), folderName(view));
  }

  async status(): Promise<ProviderStatus> {
    const reply = await this.deps.app.status(1_000);
    // Bounded like the status request: a window that answers status and then stalls costs about a second more, not six.
    const commands = reply.kind === "ok" ? await this.deps.app.commands(1_000) : null;
    const names = commands?.kind === "ok" && Array.isArray(commands.value) ? (commands.value as { name?: unknown }[]).map((c) => c.name) : [];
    const core = this.core();
    // No window on this machine, and the core answers: an open places the view there for a window elsewhere.
    const placed = reply.kind === "unavailable" && (await this.coreAnswers()).ok;
    let pendingStarts: number | "unknown";
    try {
      const state = await this.deps.files.load();
      pendingStarts = state.pendingEnds.filter((p) => p.terminal === null).length
        + state.views.flatMap((v) => v.viewers).filter((v) => v.state === "planned" || v.state === "start-unknown").length;
    } catch {
      pendingStarts = "unknown";
    }
    return {
      provider: HERDR_APP_PROVIDER,
      available: reply.kind === "ok" || placed,
      ...(placed ? { placement: "core" as const, host: this.host() } : {}),
      capabilities: {
        rigLayout: reply.kind === "ok",
        layoutSelect: names.includes("layout.select"),
        layoutSwitch: names.includes("layout.switch"),
        paneFocus: names.includes("pane.focus"),
      },
      launch: { socketPath: `${this.deps.files.appHome}/herdr-app.sock`, ...(core.session !== "default" ? { session: core.session } : process.env.HC_SESSION ? { session: process.env.HC_SESSION } : {}) },
      core,
      assumption: placed
        ? "no herdr-app window answers on this machine; views are placed in this core, and any herdr-app connected to it shows them, which OpenRig can't see"
        : "viewers are started with hc in this core; herdr-app must be a client of it",
      pendingStarts,
    };
  }

  async liveness(): Promise<ProviderLiveness> {
    const reply = await this.deps.app.status(1_000);
    return reply.kind === "ok" ? { alive: true } : { alive: false, detail: `herdr-app at ${this.deps.files.appHome}: ${describe(reply)}` };
  }

  openView(view: ComposedView): Promise<OpenViewResult> {
    return this.serial(() => this.open(view));
  }

  /** Close one Rig view: its cells leave the file first, then only its verified viewers end. Seats are untouched. */
  closeView(viewId: string): Promise<OpenViewResult> {
    return this.serial(async () => {
      const state = await this.deps.files.load();
      const view = state.views.find((v) => v.id === viewId);
      if (!view) return fail("view_not_found", `No Rig view ${viewId} in ${this.deps.files.appHome}.`);
      this.deps.ownWork?.();
      const notes = await this.retire(state, [viewId]);
      return { provider: HERDR_APP_PROVIDER, ok: true, opened: [], absent: [], degraded: [], pages: 0, notes };
    });
  }

  /** Removes whole views (a close, or an open replacing an earlier open of the same view): their cells leave the file
   *  first, then only their verified viewers end. A plain shell core gave a viewer's address is left running and named. */
  private async retire(state: ClientState, viewIds: readonly string[]): Promise<string[]> {
    const views = state.views.filter((v) => viewIds.includes(v.id));
    const left = new Set<string>();
    const notes = await this.remove(state, viewIds, [], { left });
    for (const view of views) {
      const shells = view.viewers.filter((viewer) => viewer.state === "replaced");
      for (const shell of shells) {
        notes.push(view.placement === "core"
          ? `${shell.label}: its viewer ${shell.terminal} is a plain shell now; OpenRig left it running, close its tab.`
          : `${shell.label}: its viewer ${shell.terminal} is a plain shell now; OpenRig left it running in ${describeCore(this.deps.hc)}.`);
      }
      if (view.placement !== "core") continue;
      const host = this.host();
      // Still running after the close: the shells, any viewer this close found unverifiable (a shell since the last
      // check), and any it couldn't end yet.
      const pending = new Set(state.pendingEnds.map((p) => p.nonce));
      const running = view.viewers.some((viewer) => viewer.state === "replaced" || left.has(viewer.nonce) || pending.has(viewer.nonce));
      notes.push(`This view was placed in herdr-core on ${host}. A herdr-app connected to ${host} removes ${running ? "the tabs of the viewers OpenRig ended, not those left running," : "its tabs"} when it next refreshes; OpenRig can't see that window.`);
      // The view's own folder, once nothing of OpenRig's runs in it: a shell's working directory is never removed under it.
      if (!running) await rmdir(this.spaceFolder(view)).catch(() => {});
    }
    return notes;
  }

  /** What an earlier open of this view left: its records (by `source.view`, the composed view's id, never a name) in the
   *  same placement. They're reused when each page still shows the same seats in the same order, every viewer live and
   *  running the tile composed now, with the same title, and no gate past its window (that cell says to open the view
   *  again) or written just as it ended (whether that cell takes input is unknown); otherwise they're stale, and the open
   *  replaces them. Records of any other view are never touched.
   *  `unverified`: the seats of a reused open whose viewer this open's reconcile couldn't verify (`verified`): core
   *  couldn't be asked, or a viewer herdr-core restarted can't be told apart yet. Each is left as it is, neither ended
   *  nor reported as opened. */
  private earlierOpen(state: ClientState, view: ComposedView, core: boolean, verified: ReadonlySet<string>): { reuse: ViewRecord[] | null; stale: string[]; unverified: string[] } {
    // An open already replaced, waiting for its successor to show, is neither reused nor replaced again.
    const records = state.views.filter((r) => r.source.view === view.id && (r.placement === "core") === core && !r.supersededBy)
      .sort((a, b) => a.source.page - b.source.page);
    if (!records.length) return { reuse: null, stale: [], unverified: [] };
    const same = records.length === view.pages.length && records.every((record, i) => {
      const page = view.pages[i]!;
      return record.source.page === i && record.columns === view.columns && record.viewers.length === page.length
        && record.viewers.every((viewer, j) => {
          const pane = page[j]!;
          return viewer.state === "live" && !!viewer.terminal && viewer.seat === pane.seat && viewer.label === pane.label
            && viewer.readOnly === pane.readOnly && JSON.stringify(viewer.tile) === JSON.stringify(composedTile(pane))
            && viewer.gate !== "unknown" && (viewer.gate !== "pending" || Date.parse(viewer.gateUntil ?? "") > Date.now());
        });
    });
    if (!same) return { reuse: null, stale: records.map((r) => r.id), unverified: [] };
    return { reuse: records, stale: [], unverified: records.flatMap((r) => r.viewers).filter((v) => !verified.has(v.nonce)).map((v) => v.seat) };
  }

  /** The Rig views OpenRig has in this client. */
  async listViews(): Promise<ViewRecord[]> {
    return (await this.deps.files.load()).views;
  }

  /** Bring the file in line with core: a viewer that ended is written as an ended cell; pending ends are retried. */
  reconcile(): Promise<string[]> {
    return this.serial(async () => {
      const state = await this.deps.files.load();
      return this.reconcileState(state);
    });
  }

  /** `verified` collects the nonces of the live viewers this pass checked and found still running the viewer: core
   *  answered, and its command is the viewer's exact argv, or the process herdr-core restarted is the viewer's. */
  private async reconcileState(state: ClientState, verified?: Set<string>): Promise<string[]> {
    const notes: string[] = [];
    let changed = false;
    let journalChanged = false;
    for (const view of state.views) {
      // A core-placed view is in no layout file: what changes in it is the journal's alone.
      const inCore = view.placement === "core";
      const keptViewers: ViewerRecord[] = [];
      for (const viewer of view.viewers) {
        if (viewer.state === "planned" || viewer.state === "start-unknown") {
          state.pendingEnds.push({
            terminal: null,
            seat: viewer.seat,
            cellId: viewer.cellId,
            nonce: viewer.nonce,
            argv: viewer.argv,
            since: view.createdAt || this.now(),
            revision: "unwritten",
            ...(inCore ? { placement: "core" as const } : {}),
          });
          journalChanged = true;
          continue;
        }
        keptViewers.push(viewer);
        if (viewer.state !== "live" || !viewer.terminal) continue;
        const seen = await terminalState(this.deps.hc, viewer.terminal);
        if (seen.state === "unknown") {
          notes.push(`${viewer.label}: its viewer ${viewer.terminal} in ${describeCore(this.deps.hc)} could not be checked (${seen.reason}); it is kept as it is.`);
        } else if (seen.state === "gone") {
          viewer.state = "ended";
          viewer.terminal = null;
          await this.forget(viewer.nonce);
          if (inCore) {
            journalChanged = true;
            notes.push(`${viewer.label}: its viewer ended outside OpenRig (its tab was closed, or herdr-core ended it).`);
          } else {
            changed = true;
            notes.push(`${viewer.label}: its viewer ended outside OpenRig; its cell now says so.`);
          }
        } else if (Array.isArray(seen.record.argv) && JSON.stringify(seen.record.argv) !== JSON.stringify(viewer.argv)) {
          // herdr-core gives a kept terminal whose program it lost (a core restart, a reboot) its resume command, which
          // runs this viewer again, or else a shell in the same place, with the same address, and reports the shell's
          // argv either way. A viewer that resumed is this viewer. One that can't be told apart yet (its resume can
          // still be on its way to the viewer) is left as it is, said once, and read again at the next reconcile. One
          // that can't be the viewer is no longer this viewer: it's left running and never typed into, and a Rig layout
          // cell stops showing it.
          const resumed = viewer.keep ? await this.resumedAs(viewer.nonce, seen.record.pid) : "other";
          if (resumed === "viewer") {
            if (viewer.resumeUnknown) { delete viewer.resumeUnknown; journalChanged = true; }
            verified?.add(viewer.nonce);
            continue;
          }
          if (resumed === "unknown") {
            if (!viewer.resumeUnknown) {
              viewer.resumeUnknown = true;
              journalChanged = true;
              notes.push(`${viewer.label}: viewer ${viewer.terminal} came back after herdr-core lost its program, and OpenRig can't tell whether it runs the viewer again; it's left as it is.`);
            }
            continue;
          }
          viewer.state = "replaced";
          if (inCore) {
            journalChanged = true;
            notes.push(`${viewer.label}: viewer ${viewer.terminal} came back as a plain shell after herdr-core lost its program; OpenRig left it running, close its tab.`);
          } else {
            changed = true;
            notes.push(`${viewer.label}: viewer ${viewer.terminal} came back as a plain shell after herdr-core lost its program; its cell no longer shows it, and OpenRig left the shell running in ${describeCore(this.deps.hc)}.`);
          }
        } else verified?.add(viewer.nonce);
      }
      if (keptViewers.length !== view.viewers.length && keptViewers.length > 0 && state.writtenSha && !inCore) changed = true;
      view.viewers = keptViewers;
    }
    const beforeViews = state.views.length;
    state.views = state.views.filter((view) => view.viewers.length > 0);
    if (state.views.length !== beforeViews) journalChanged = true;
    if (changed) {
      const written = await this.write(state);
      if (!written.ok) notes.push(written.error);
    } else if (journalChanged) {
      await this.deps.files.save(state);
    }
    if (state.pendingEnds.length) notes.push(...await this.endPending(state));
    // Earlier opens a reopen replaced go once herdr-app shows their successor (or the successor is gone). The successor
    // is every page of the open that replaced them, none of another open's: herdr-app acknowledges the terminals of every
    // page of the Rig stack, so a live viewer of any of its pages in the acknowledgement shows it, even once its first
    // page has ended.
    const superseded = state.views.filter((v) => v.supersededBy);
    if (superseded.length) {
      const shown = new Set((await this.deps.files.readAck().catch(() => null))?.terminals ?? []);
      const done = superseded.filter((old) => {
        const next = state.views.filter((v) => v.id === old.supersededBy || v.opening === old.supersededBy);
        return !next.length || next.some((page) => page.viewers.some((v) => v.state === "live" && v.terminal && shown.has(v.terminal)));
      });
      if (done.length) notes.push(...await this.retire(state, done.map((v) => v.id)));
    }
    return notes;
  }

  private async open(view: ComposedView): Promise<OpenViewResult> {
    const files = this.deps.files;
    const status = await this.deps.app.status(1_000);
    if (status.kind === "unavailable") {
      // No window at all here: the app may be running on another machine, connected to this machine's herdr-core.
      const core = await this.coreAnswers();
      if (core.ok) return this.openInCore(view);
      return fail("herdr_app_unavailable", `herdr-app is not answering at ${files.appHome} (${describe(status)}). This daemon looked on its own machine (${this.host()}), and ${describeCore(this.deps.hc)} didn't answer either (${core.reason}), so the view couldn't be placed there for a herdr-app on another machine. Nothing was started.`,
        { absent: view.absent, degraded: view.degraded });
    }
    if (status.kind !== "ok") {
      return fail("herdr_app_unavailable", `herdr-app is not answering at ${files.appHome} (${describe(status)}). Nothing was started. Viewers start in ${describeCore(this.deps.hc)}; a window attached to a different core would not show them.`,
        { absent: view.absent, degraded: view.degraded });
    }
    const mods = await this.deps.ensureMods();
    if (!mods.ok) {
      const base = mods.error.trimEnd();
      return fail("herdr_app_mods", base.includes("Nothing was started.") ? base : `${base} Nothing was started.`, { absent: view.absent, degraded: view.degraded });
    }
    const state = await files.load();
    const owned = await files.rigOwnership(state);
    if (!owned.ours) return fail("rig_layout_not_owned", owned.reason, { absent: view.absent, degraded: view.degraded });
    const verified = new Set<string>();
    const notes = [...(mods.notes ?? []), ...await this.reconcileState(state, verified)];
    const shown = (status.value as { layout?: unknown }).layout;
    state.base ??= typeof shown === "string" && shown !== RIG_LAYOUT ? shown : "main";
    if (!view.pages.length) return fail("nothing_to_open", "No attachable seats in this view; nothing was started.", { absent: view.absent, degraded: view.degraded });
    // The write below needs the person's layout: check it before any viewer starts.
    if (!await files.readLayout(state.base)) {
      return fail("base_layout_missing", `The layout OpenRig builds on, ${state.base}, could not be read from ${files.appHome}/layouts. Nothing was started.`,
        { absent: view.absent, degraded: view.degraded, notes });
    }

    // Owned-view work starts here. An earlier open of this view that still shows the same seats is shown again, nothing
    // started; a stale one is replaced once this open shows.
    this.deps.ownWork?.();
    const earlier = this.earlierOpen(state, view, false, verified);
    if (earlier.reuse) {
      const written = await this.write(state);
      if (!written.ok) return fail(written.code, written.error, { absent: view.absent, degraded: view.degraded, notes });
      return this.present(state, view, earlier.reuse, written.revision, notes, [], earlier.unverified);
    }

    // 1. Journal first.
    const name = view.viewDescriptor?.name ?? view.spaceLabel ?? view.id;
    const unshaped: string[] = [];
    const created: ViewRecord[] = view.pages.map((page, index) => {
      const id = `rv-${this.nonce()}`;
      return {
        id, name: view.pages.length > 1 ? `${name} ${index + 1}/${view.pages.length}` : name,
        source: { view: view.id, page: index }, createdAt: this.now(), ...(view.columns ? { columns: view.columns } : {}),
        viewers: page.map((pane) => {
          const nonce = this.nonce();
          const cell = cellFor(id, pane, nonce, null);
          const interactive = !!pane.attachArgv && !pane.readOnly;
          const gated = interactive && !!readOnlyTile(pane.attachArgv!);
          if (interactive && !gated) unshaped.push(pane.label);
          const gateUntil = this.gateDeadline();
          // Rounded up, so the cell never gives up before the daemon does.
          const gate = interactive ? { path: this.gatePath(nonce), until: Math.ceil(Date.parse(gateUntil) / 1000), expired: this.gateExpired(view.id) } : undefined;
          return { cellId: cell.id, seat: pane.seat, label: pane.label, ...(pane.runtime ? { runtime: pane.runtime } : {}),
            nonce, ...this.resumable(nonce, viewerArgv(pane, nonce, gate)), tile: composedTile(pane), readOnly: pane.readOnly,
            attach: pane.attachArgv ? "local" as const : "remote" as const,
            ...(gated ? { gate: "pending" as const, gateUntil } : {}),
            terminal: null, state: "planned" as const };
        }),
      };
    });
    if (unshaped.length) notes.push(unshapedNote(unshaped));
    for (const record of created) record.opening = created[0]!.id;
    state.views.push(...created);
    await files.save(state);

    // 2. Start the viewers.
    const { failed, firstReason } = await this.startAll(created);
    await files.save(state);
    if (failed.length) {
      const rollback = await this.remove(state, created.map((v) => v.id), [], { neverWritten: true });
      return fail("viewer_start_failed", `herdr-core did not start viewers for ${failed.join(", ")} (${describeCore(this.deps.hc)}): ${firstReason ?? "unknown error"}; this open was rolled back. The viewers run in that core; herdr-app has to be one of its clients (HC_SESSION/HC_SOCKET are kept when the daemon starts).`,
        { absent: view.absent, degraded: view.degraded, notes: [...notes, ...rollback] });
    }

    // 3. One atomic write.
    const written = await this.write(state);
    if (!written.ok) {
      const rollback = await this.remove(state, created.map((v) => v.id), [], { neverWritten: true });
      return fail(written.code, written.error, { absent: view.absent, degraded: view.degraded, notes: [...notes, ...rollback] });
    }

    // 4. Reveal: the person asked for this view.
    return this.present(state, view, created, written.revision, notes, earlier.stale);
  }

  /** Shows these Rig layout views of an open, retires the stale records of an earlier open once they show, and says
   *  what is opened. */
  private async present(state: ClientState, view: ComposedView, records: ViewRecord[], revision: string, notes: string[], stale: readonly string[], unverified: readonly string[] = []): Promise<OpenViewResult> {
    const revealed = await this.reveal(records, revision);
    notes.push(...revealed.notes);
    await this.deps.files.save(state);
    if (stale.length && revealed.confirmed) notes.push(...await this.retire(state, stale));
    else if (stale.length) {
      // Not shown yet: the earlier open stays, marked, and a later reconcile retires it once herdr-app shows this one.
      for (const view of state.views) if (stale.includes(view.id)) view.supersededBy = records[0]!.id;
      await this.deps.files.save(state);
      notes.push("The earlier open of this view stays until herdr-app shows this one; OpenRig closes it then.");
    }
    // Viewers this write released (kept from an earlier failed rewrite) end now, once the app shows it.
    if (state.pendingEnds.length) notes.push(...await this.endPending(state));
    // `opened` is what the app is known to show (terminal-provider.ts); an unconfirmed view keeps its journal and
    // viewers, and its seats are reported as unconfirmed, as the herdr adapter does. No retry, no rollback. A seat whose
    // reused viewer couldn't be verified, whose cell's window ended before the app showed it, or whose gate was written
    // just as that window ended, is unconfirmed too.
    const seats = records.flatMap((v) => v.viewers.map((viewer) => viewer.seat));
    const unconfirmed = (seat: string) => ({ seat, host: HERDR_APP_PROVIDER, code: "pane_unconfirmed" as const,
      reason: unverified.includes(seat) ? HERDR_APP_UNVERIFIED_REASON : revealed.expired.includes(seat) ? HERDR_APP_GATE_EXPIRED_REASON
        : revealed.unknown.includes(seat) ? HERDR_APP_GATE_UNKNOWN_REASON : HERDR_APP_UNCONFIRMED_REASON });
    const opened = revealed.confirmed
      ? seats.filter((seat) => !unverified.includes(seat) && !revealed.expired.includes(seat) && !revealed.unknown.includes(seat)) : [];
    const degraded = [...view.degraded, ...seats.filter((seat) => !opened.includes(seat)).map(unconfirmed)];
    return {
      provider: HERDR_APP_PROVIDER, ok: opened.length > 0 || view.opened.length === 0,
      opened, absent: view.absent, degraded, pages: records.length,
      space: { id: records[0]!.id, label: records[0]!.name },
      ...(notes.length ? { notes } : {}),
    };
  }

  /** No window on this machine and a core that answers: the view's viewers start in that core, labelled into one space
   *  per page and one tab per seat, for any herdr-app connected to it. Placed, not seen: nothing here can see that window. */
  private async openInCore(view: ComposedView): Promise<OpenViewResult> {
    const files = this.deps.files;
    const state = await files.load();
    const verified = new Set<string>();
    const notes = await this.reconcileState(state, verified);
    if (!view.pages.length) return fail("nothing_to_open", "No attachable seats in this view; nothing was started.", { absent: view.absent, degraded: view.degraded });
    this.deps.ownWork?.();
    // An earlier open of this view that still shows the same seats is placed already; a stale one is replaced below.
    const earlier = this.earlierOpen(state, view, true, verified);
    if (earlier.reuse) return this.placed(view, earlier.reuse, notes, earlier.unverified);
    // The space is named after this, through the view's folder, and it's the only name a person sees for the view: a rig's
    // view takes the rig's own name, never its id.
    const name = (view.id.startsWith("rig:") && view.rigName) || (view.viewDescriptor?.name ?? view.spaceLabel ?? view.id);
    const unshaped: string[] = [];
    const created: ViewRecord[] = view.pages.map((page, index) => {
      const id = `rv-${this.nonce()}`;
      return {
        id, name: view.pages.length > 1 ? `${name} ${index + 1}/${view.pages.length}` : name,
        source: { view: view.id, page: index }, createdAt: this.now(), placement: "core" as const, ...(view.columns ? { columns: view.columns } : {}),
        viewers: page.map((pane) => {
          const nonce = this.nonce();
          if (pane.attachArgv && !pane.readOnly && !readOnlyTile(pane.attachArgv)) unshaped.push(pane.label);
          return { cellId: cellId(id, pane.seat, nonce), seat: pane.seat, label: pane.label, ...(pane.runtime ? { runtime: pane.runtime } : {}),
            nonce, ...this.resumable(nonce, tabLabelledArgv(coreViewerArgv(pane, nonce), pane.label), pane.label), tile: composedTile(pane), readOnly: pane.readOnly,
            attach: pane.attachArgv ? "local" as const : "remote" as const, terminal: null, state: "planned" as const };
        }),
      };
    });
    if (unshaped.length) notes.push(unshapedNote(unshaped));
    state.views.push(...created);
    await files.save(state);
    // A folder that can't be made fails its viewers' starts, which roll the open back below.
    for (const record of created) await mkdir(this.spaceFolder(record), { recursive: true }).catch(() => {});
    const { failed, firstReason } = await this.startAll(created);
    await files.save(state);
    if (failed.length) {
      const rollback = await this.remove(state, created.map((v) => v.id), [], { neverWritten: true });
      return fail("viewer_start_failed", `herdr-core did not start viewers for ${failed.join(", ")} (${describeCore(this.deps.hc)}): ${firstReason ?? "unknown error"}; this open was rolled back.`,
        { absent: view.absent, degraded: view.degraded, notes: [...notes, ...rollback] });
    }
    if (earlier.stale.length) notes.push(...await this.retire(state, earlier.stale));
    return this.placed(view, created, notes);
  }

  /** What a core placement says: placed, not seen, since nothing here can see the window that shows it. A seat of a reused
   *  placement whose viewer couldn't be verified now (`unverified`) is unconfirmed, not placed. */
  private placed(view: ComposedView, records: ViewRecord[], notes: string[], unverified: readonly string[] = []): OpenViewResult {
    const seats = records.flatMap((v) => v.viewers.map((viewer) => viewer.seat));
    const opened = seats.filter((seat) => !unverified.includes(seat));
    return {
      provider: HERDR_APP_PROVIDER, ok: opened.length > 0 || view.opened.length === 0,
      opened, absent: view.absent, pages: records.length,
      degraded: [...view.degraded, ...seats.filter((seat) => unverified.includes(seat))
        .map((seat) => ({ seat, host: HERDR_APP_PROVIDER, code: "pane_unconfirmed" as const, reason: HERDR_APP_UNVERIFIED_REASON }))],
      space: { id: records[0]!.id, label: records[0]!.name },
      placement: { mode: "core", visibility: "unconfirmed", core: this.core(), viewId: records[0]!.id, host: this.host() },
      ...(notes.length ? { notes } : {}),
    };
  }

  /** Starts every viewer of these views, in order; the journal records each outcome. */
  private async startAll(views: ViewRecord[]): Promise<{ failed: string[]; firstReason?: string }> {
    const failed: string[] = [];
    let firstReason: string | undefined;
    for (const record of views) for (const viewer of record.viewers) {
      const started = await this.startViewer(record, viewer);
      if ("address" in started) { viewer.terminal = started.address; viewer.state = "live"; }
      else {
        if (started.unknown) viewer.state = "start-unknown";
        failed.push(viewer.seat);
        firstReason ??= started.reason;
      }
    }
    return { failed, ...(firstReason !== undefined ? { firstReason } : {}) };
  }

  private async startViewer(view: ViewRecord, viewer: ViewerRecord): Promise<{ address: string } | { reason: string; unknown: boolean }> {
    const inCore = view.placement === "core";
    const labels = [
      `openrig.daemon=${this.deps.daemonInstance}`, "openrig.role=viewer", `openrig.view=${view.id}`,
      `openrig.op=${viewer.nonce}`, `openrig.seat=${viewer.seat}`, `openrig.cell=${viewer.cellId}`,
      // herdr-app's own labels: a connected window adopts the terminal into this space, as its own tab.
      ...(inCore ? [`herdr.space=openrig-${view.id}`, `herdr.tab=openrig-${viewer.cellId}`] : []),
    ].flatMap((label) => ["--label", label]);
    const cwd = inCore ? this.spaceFolder(view) : this.deps.viewerCwd;
    const run = await this.deps.hc(["run", "--bg", "--no-parent", "--no-notify", ...(viewer.keep ? ["--keep"] : []), "--json", "--cwd", cwd, ...labels, "--", ...viewer.argv]);
    const address = (run.json as { address?: unknown } | null)?.address;
    if (run.exit === 0 && typeof address === "string") return { address };
    const reason = run.error?.message || `hc exited ${run.exit}`;
    const kind = run.error?.kind;
    if (run.exit > 0 && typeof kind === "string" && DEFINITE_HC_ERROR_KINDS.has(kind)) {
      return { reason, unknown: false };
    }
    // An uncertain start: look for it by its nonce rather than start another.
    const found = await this.deps.hc(["ls", "--json", "--label", `openrig.op=${viewer.nonce}`]);
    const terminals = (found.json as { terminals?: { address?: unknown }[] } | null)?.terminals ?? [];
    const hit = terminals.find((t) => typeof t.address === "string");
    if (hit) return { address: hit.address as string };
    return { reason, unknown: true };
  }

  /** Derive and write the Rig layout from the journal; every write lists live viewer terminals only. */
  private async write(state: ClientState): Promise<{ ok: true; revision: string } | { ok: false; code: string; error: string }> {
    const files = this.deps.files;
    const base = state.base ? await files.readLayout(state.base) : null;
    if (!base) return { ok: false, code: "base_layout_missing", error: `The base layout ${state.base ?? "(none)"} could not be read from ${files.appHome}/layouts.` };
    const revision = `r-${this.nonce()}`;
    // Core-placed views live in herdr's own spaces, never in this file.
    const views: RigView[] = state.views.filter((v) => v.placement !== "core").map((v) => ({
      id: v.id, name: v.name, ...(v.columns ? { columns: v.columns } : {}),
      cells: v.viewers.map((viewer) => ({ id: viewer.cellId, seat: viewer.seat, title: viewer.label,
        ...(viewer.runtime ? { detail: viewer.runtime } : {}), terminal: viewer.state === "live" ? viewer.terminal : null })),
    }));
    const derived = deriveRigLayout(base, views, { revision });
    if (!derived.ok) return { ok: false, code: derived.code, error: derived.error };
    const owned = await files.rigOwnership(state);
    if (!owned.ours) return { ok: false, code: "rig_layout_not_owned", error: owned.reason };
    state.writtenSha = await files.writeRig(derived.tree);
    state.revision = revision;
    // Viewers kept from a failed rewrite are absent from this file too: they may end once it is applied.
    for (const end of state.pendingEnds) if (end.revision === "unwritten") end.revision = revision;
    await files.save(state);
    return { ok: true, revision };
  }

  /** Shows the first page of this open: the Rig layout, then the view once the app shows the write. Once the app has
   *  acknowledged the write, every page's interactive viewers take input (their gates open); not before, and not after a
   *  gate's window ended (`expired`: the seats of those cells, which take no input and are replaced by a later open).
   *  `unknown`: the seats whose gate was written just as its window ended, so whether those cells take input is unknown;
   *  a later open replaces them too. */
  private async reveal(pages: ViewRecord[], revision: string): Promise<{ notes: string[]; confirmed: boolean; expired: string[]; unknown: string[] }> {
    const view = pages[0]!;
    const notes: string[] = [];
    const app = this.deps.app;
    const before = await app.status(1_000);
    if (before.kind === "ok" && (before.value as { layout?: unknown }).layout !== RIG_LAYOUT) {
      const switched = await app.do("layout.switch", { name: RIG_LAYOUT });
      if (switched.kind !== "ok") notes.push(`Showing OpenRig's Rig layout: ${describe(switched)}.`);
    }
    if (!await awaitApplied(this.deps.files, revision, [], { timeoutMs: this.deps.ackTimeoutMs ?? 8_000 })) {
      // It may still be shown later: its interactive viewers' gates open then, within their window.
      this.watchPending(pages.flatMap((page) => page.viewers).filter((v) => v.gate === "pending").map((v) => v.cellId));
      notes.push(`herdr-app has not confirmed showing this view. It is written to the Rig layout file, but the window may not be showing it; its interactive cells take no input until it does (OpenRig waits ${this.windowText()}; after that each cell says so, and the view has to be opened again). If this window is attached to a different herdr-core than the daemon's (${describeCore(this.deps.hc)}), the viewers never appear here; start the daemon with that core's HC_SESSION/HC_SOCKET.`);
      return { notes, confirmed: false, expired: [], unknown: [] };
    }
    const selected = await app.do("layout.select", { stack: RIG_STACK, child: view.id });
    if (selected.kind !== "ok") notes.push(`Selecting the view: ${describe(selected)}. It is in the Rig strip.`);
    // The app shows it: the interactive viewers take input from now on. A gate that can't be written yet is retried; a
    // cell whose window ended while the app was getting there stays closed, its gate pending past its window; a cell
    // whose gate was written just as its window ended may have opened or not, and is recorded as unknown.
    const retry: string[] = [];
    const expired: ViewerRecord[] = [];
    const unknown: ViewerRecord[] = [];
    for (const viewer of pages.flatMap((page) => page.viewers)) {
      if (viewer.gate !== "pending" || viewer.state !== "live" || !viewer.terminal) continue;
      const gate = await this.openGateInWindow(viewer);
      if (gate === "open" || gate === "unknown") { viewer.gate = gate; delete viewer.gateUntil; }
      if (gate === "unknown") unknown.push(viewer);
      else if (gate === "expired") expired.push(viewer);
      else if (gate === "failed") retry.push(viewer.cellId);
    }
    this.watchPending(retry);
    if (expired.length) notes.push(`${expired.map((v) => v.label).join(", ")}: herdr-app showed this view only after ${expired.length === 1 ? "that cell" : "those cells"} stopped waiting for it (${this.windowText()}), so ${expired.length === 1 ? "it takes" : "they take"} no input. Open the view again to replace ${expired.length === 1 ? "it" : "them"}.`);
    if (unknown.length) notes.push(`${unknown.map((v) => v.label).join(", ")}: herdr-app showed this view just as ${unknown.length === 1 ? "that cell" : "those cells"} stopped waiting for it (${this.windowText()}). OpenRig opened ${unknown.length === 1 ? "its gate" : "their gates"} then, so whether ${unknown.length === 1 ? "it takes" : "they take"} input is unknown: a cell that says it stopped waiting takes none. Open the view again to replace ${unknown.length === 1 ? "it" : "them"}.`);
    return { notes, confirmed: true, expired: expired.map((v) => v.seat), unknown: unknown.map((v) => v.seat) };
  }

  /** Writes this viewer's gate file; false when it can't be written (the follower tries again). */
  private async openGate(viewer: ViewerRecord): Promise<boolean> {
    try { await writeFile(this.gatePath(viewer.nonce), ""); return true; } catch { return false; }
  }

  /** Opens a pending gate only inside its window. The cell gives up at the journal's deadline rounded up to a whole
   *  second, and from then on waits as the wrapper's child, no longer reading its gate, so a gate file written then is no
   *  proof it takes input.
   *  - "open": written before the journal's deadline, so the file is there when the cell next looks (it looks once more
   *    as it gives up).
   *  - "expired": the deadline passed before anything was written, so the cell stays closed.
   *  - "unknown": the write finished at or after the deadline. The cell may have seen the file in time and started its
   *    writable tile, which no longer reads the gate, so removing the file couldn't undo it: the file stays (it goes with
   *    its viewer), and whether the cell takes input is unknown.
   *  - "failed": it couldn't be written, and the follower tries again within the window. */
  private async openGateInWindow(viewer: ViewerRecord): Promise<"open" | "expired" | "unknown" | "failed"> {
    const until = viewer.gateUntil ? Date.parse(viewer.gateUntil) : NaN;
    if (!(until > Date.now())) return "expired";
    if (!await this.openGate(viewer)) return "failed";
    return until > Date.now() ? "open" : "unknown";
  }

  /** Follows pending gates until each opens or its window (`gateUntil`) ends: the app showing the viewer late (an
   *  acknowledgement of that write or a later one lists its terminal), or a gate write that failed. Never selects the
   *  view (the person may be elsewhere) and never starts anything. A cell already followed isn't followed twice. */
  private watchPending(cells: string[]): void {
    const fresh = cells.filter((cell) => !this.watching.has(cell));
    if (!fresh.length) return;
    for (const cell of fresh) this.watching.add(cell);
    let waiting = fresh;
    void (async () => {
      try {
        while (!this.stopped && waiting.length) {
          const ack = await this.deps.files.readAck().catch(() => null);
          waiting = await this.serial(() => this.openPending(waiting, ack?.terminals ?? []));
          if (!waiting.length) return;
          await this.sleep(this.deps.gatePollMs ?? 500);
        }
      } finally {
        for (const cell of fresh) this.watching.delete(cell);
      }
    })().catch(() => {});
  }

  /** One pass: opens the pending gates of viewers the app shows. Returns the cells still waiting within their window. */
  private async openPending(cells: readonly string[], shown: readonly string[]): Promise<string[]> {
    if (this.stopped) return [];
    const state = await this.deps.files.load();
    const waiting: string[] = [];
    let changed = false;
    for (const viewer of state.views.flatMap((v) => v.viewers)) {
      if (!cells.includes(viewer.cellId) || viewer.gate !== "pending") continue;
      if (viewer.attach !== "local" || viewer.readOnly || viewer.state !== "live" || !viewer.terminal) continue;
      const until = viewer.gateUntil ? Date.parse(viewer.gateUntil) : NaN;
      if (!(until > Date.now())) continue;
      if (!shown.includes(viewer.terminal)) { waiting.push(viewer.cellId); continue; }
      const gate = await this.openGateInWindow(viewer);
      // "unknown" is recorded as such, never dropped as expired: whether that cell takes input is unknown.
      if (gate === "open" || gate === "unknown") {
        viewer.gate = gate;
        delete viewer.gateUntil;
        changed = true;
      } else if (gate === "failed") waiting.push(viewer.cellId);
    }
    if (changed) await this.deps.files.save(state);
    return waiting;
  }

  /** After a daemon restart: pending gates the journal records, still inside their window, are followed again. */
  resumePendingGates(): Promise<string[]> {
    return this.serial(async () => {
      if (this.stopped) return [];
      const state = await this.deps.files.load();
      const cells = state.views.flatMap((v) => v.viewers)
        .filter((v) => v.gate === "pending" && v.attach === "local" && !v.readOnly && v.state === "live" && v.terminal
          && v.gateUntil && Date.parse(v.gateUntil) > Date.now())
        .map((v) => v.cellId);
      this.watchPending(cells);
      return cells;
    });
  }

  /**
   * Remove whole views and single viewers. The file is rewritten first; a viewer is ended only once the app has
   * acknowledged a revision without it (or the Rig layout is not shown, so the app reads the new file when it is),
   * and only if it is verifiably this OpenRig's. Returns notes for anything left in place; `left` collects the nonces of
   * viewers left running because they couldn't be verified.
   */
  private async remove(state: ClientState, viewIds: readonly string[], cells: readonly string[], opts: { neverWritten?: boolean; left?: Set<string> } = {}): Promise<string[]> {
    const removals: Removal[] = [];
    const since = this.now();
    let touchesLayout = false;
    const take = (view: ViewRecord) => (viewer: ViewerRecord) => {
      const placement = view.placement === "core" ? { placement: "core" as const } : {};
      if (viewer.terminal && viewer.state === "live") {
        removals.push({ terminal: viewer.terminal, seat: viewer.seat, cellId: viewer.cellId, nonce: viewer.nonce, argv: viewer.argv, since, ...placement });
      } else if (viewer.state === "start-unknown" || (viewer.state === "planned" && !opts.neverWritten)) {
        removals.push({ terminal: null, seat: viewer.seat, cellId: viewer.cellId, nonce: viewer.nonce, argv: viewer.argv, since, ...placement });
      } else if (viewer.state === "planned") {
        neverStarted.push(viewer.nonce);
      }
    };
    const neverStarted: string[] = [];
    for (const view of state.views) {
      const removed = viewIds.includes(view.id) ? view.viewers : view.viewers.filter((viewer) => cells.includes(viewer.cellId));
      if (removed.length || viewIds.includes(view.id)) touchesLayout ||= view.placement !== "core";
      removed.forEach(take(view));
    }
    for (const nonce of neverStarted) await this.forget(nonce);
    state.views = state.views.filter((view) => !viewIds.includes(view.id))
      .map((view) => ({ ...view, viewers: view.viewers.filter((viewer) => !cells.includes(viewer.cellId)) }));
    const notes: string[] = [];
    if (!touchesLayout) {
      // Only core-placed viewers: no layout file refers to them, so they end directly (verified, as any other).
      state.pendingEnds.push(...removals.map((r) => ({ ...r, revision: "unwritten" })));
      await this.deps.files.save(state);
      return this.endPending(state, opts.left);
    }
    const written = await this.write(state);
    if (!written.ok) {
      if (opts.neverWritten) {
        // An open rolled back before its first write: no layout file ever referenced these viewers.
        const notes = [written.error];
        for (const removal of removals) {
          const verdict = await this.endVerified(removal);
          if (verdict.kept) state.pendingEnds.push({ ...removal, revision: "unwritten" });
          if (verdict.note) notes.push(verdict.note);
        }
        await this.deps.files.save(state);
        return notes;
      }
      // Not removed from the file: ending a referenced viewer now would collapse the person's layout. The next
      // successful write (any write: the journal no longer lists them) releases them.
      state.pendingEnds.push(...removals.map((r) => ({ ...r, revision: "unwritten" })));
      await this.deps.files.save(state);
      return [`${written.error} ${removals.length} viewer(s) left running until the Rig layout can be rewritten.`];
    }
    state.pendingEnds.push(...removals.map((r) => ({ ...r, revision: written.revision })));
    await this.deps.files.save(state);
    notes.push(...await this.endPending(state, opts.left));
    return notes;
  }

  /** End pending viewers whose removal the app has applied. Uncertain ones stay pending (and running); `left` collects
   *  the nonces of those left running because they couldn't be verified as this OpenRig's. */
  private async endPending(state: ClientState, left?: Set<string>): Promise<string[]> {
    if (!state.pendingEnds.length) return [];
    const notes: string[] = [];
    const pending = state.pendingEnds;
    const latest = state.revision;
    // A core-placed viewer is in no layout file, and an unknown start in none either: both end without the app.
    const withoutApp = pending.filter((p) => p.terminal === null || p.placement === "core");
    const knownTerminals = pending.filter((p): p is PendingEnd & { terminal: string } => p.terminal !== null && p.placement !== "core");
    const safe: PendingEnd[] = [...withoutApp];
    if (knownTerminals.length) {
      const status = await this.deps.app.status(1_000);
      if (status.kind !== "ok") {
        notes.push(`${knownTerminals.length} viewer(s) in ${describeCore(this.deps.hc)} left running: herdr-app's state is uncertain (${describe(status)}).`);
      } else if ((status.value as { layout?: unknown }).layout !== RIG_LAYOUT) {
        // Not shown: the app reads the current file whenever the Rig layout is shown next, so no block refers to them.
        safe.push(...knownTerminals.filter((p) => p.revision !== "unwritten"));
      } else if (latest && await awaitApplied(this.deps.files, latest, knownTerminals.map((p) => p.terminal), { timeoutMs: this.deps.ackTimeoutMs ?? 8_000 })) {
        safe.push(...knownTerminals.filter((p) => p.revision !== "unwritten"));
      } else {
        notes.push(`${knownTerminals.length} viewer(s) in ${describeCore(this.deps.hc)} left running: herdr-app has not confirmed the layout without them yet.`);
      }
    }
    const kept: PendingEnd[] = pending.filter((p) => !safe.includes(p));
    for (const end of safe) {
      const verdict = await this.endVerified(end);
      if (verdict.kept) kept.push(end);
      if (verdict.left) left?.add(end.nonce);
      if (verdict.note) notes.push(verdict.note);
    }
    state.pendingEnds = kept;
    await this.deps.files.save(state);
    return notes;
  }

  /** Removes a viewer's gate and resume files once the viewer is gone. */
  private async forget(nonce: string): Promise<void> {
    await rm(this.gatePath(nonce), { force: true }).catch(() => {});
    await rm(this.tilePath(nonce), { force: true }).catch(() => {});
  }

  /** Ends a viewer only when the journal, its labels and its exact argv all say it is this OpenRig's. `kept`: still
   *  pending (core couldn't be asked, or the kill failed), to be tried again. `left`: it runs and isn't verifiably
   *  this OpenRig's (a shell core gave its address, say), so it's left running and no longer tracked. */
  private async endVerified(end: Removal): Promise<{ kept: boolean; left?: true; note?: string }> {
    let terminal = end.terminal;
    if (terminal === null) {
      const found = await this.deps.hc(["ls", "--json", "--label", `openrig.op=${end.nonce}`]);
      if (found.exit !== 0) {
        return { kept: true, note: `${end.seat ?? end.cellId}: its viewer in ${describeCore(this.deps.hc)} could not be checked (${found.error?.message ?? `hc exited ${found.exit}`}).` };
      }
      const list = (found.json as { terminals?: Array<{ address?: unknown; labels?: Record<string, unknown> }> } | null)?.terminals ?? [];
      const hit = list.find((t) => typeof t.address === "string" && t.labels?.["openrig.daemon"] === this.deps.daemonInstance && t.labels?.["openrig.role"] === "viewer")
        ?? list.find((t) => typeof t.address === "string");
      if (!hit) {
        const nowMs = (this.deps.now?.() ?? new Date()).getTime();
        const sinceMs = Date.parse(end.since);
        if (Number.isFinite(sinceMs) && nowMs - sinceMs > UNKNOWN_START_TTL_MS) {
          await this.forget(end.nonce);
          return { kept: false, note: `${end.seat ?? end.cellId}: its viewer never appeared in ${describeCore(this.deps.hc)}; no longer tracked.` };
        }
        return { kept: true };
      }
      terminal = hit.address as string;
    }
    const seen = await terminalState(this.deps.hc, terminal);
    if (seen.state === "gone") { await this.forget(end.nonce); return { kept: false }; }
    if (seen.state === "unknown") return { kept: true, note: `Viewer ${terminal} was left running for now: core could not be asked (${seen.reason}).` };
    const t = seen.record;
    // A viewer herdr-core resumed reports its shell's argv; it's still this viewer when the live process at its pid is
    // this viewer's (resumedAs). A number reused by another program, or one that can't be read now, is never ended. One
    // that can't be told apart yet (a resume on its way to the viewer, a process table that can't be read) stays pending,
    // so a later reconcile ends it once it's verifiably the viewer: dropping it would leave that viewer with no record.
    const labelled = t.labels?.["openrig.role"] === "viewer" && t.labels?.["openrig.op"] === end.nonce
      && t.labels?.["openrig.daemon"] === this.deps.daemonInstance;
    const exact = JSON.stringify(t.argv) === JSON.stringify(end.argv);
    const resumed = labelled && !exact ? await this.resumedAs(end.nonce, t.pid) : null;
    if (resumed === "unknown") {
      return { kept: true, note: `Viewer ${terminal} was left running for now: herdr-core restarted it, and OpenRig can't tell yet whether it runs the viewer again; it's checked again at the next reconcile.` };
    }
    const ours = labelled && (exact || resumed === "viewer");
    if (!ours) return { kept: false, left: true, note: `Viewer ${terminal} was left in place: it can't be verified as this OpenRig's.` };
    const killed = await this.deps.hc(["kill", terminal]);
    if (killed.exit === 0) await this.forget(end.nonce);
    return killed.exit === 0 ? { kept: false } : { kept: true, note: `Viewer ${terminal} could not be ended yet: ${killed.error?.message ?? `hc exited ${killed.exit}`}.` };
  }
}
