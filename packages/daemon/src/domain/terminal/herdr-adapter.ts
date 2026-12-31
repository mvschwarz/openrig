import type { HerdrViewer, ViewerKey, ViewerResult } from "./herdr-viewer.js";
import type { HerdrFollowView } from "./herdr-follow-view.js";
import type { FollowControls } from "./terminal-follow-policy.js";
// OPR.0.4.6.02 C2+FB4 — the herdr TerminalProvider (the proof-gated primary
// provider). Arm's-length AGPL: it drives the installed herdr's local control
// SOCKET through the injected `HerdrTransport` (see herdr-transport.ts) and
// never links herdr.
//
// FB4 (the VM-RED correction): herdr 0.7.1 has NO `layout` CLI command — the
// prior CLI shape (`herdr layout apply …`) could never tile (proven RED in the
// VM at e373f741). herdr's real layout mechanism is the socket `layout.apply`,
// validated verbatim in research/herdr-socket-captures/herdr-phase3-*.json:
//   request  {id, method:"layout.apply",
//             params:{workspace_id, tab_label, focus, root}}
//   root     = {type:"split", direction:"right"|"down", ratio, first, second}
//              | {type:"pane", label, command:[argv…]}
//   response {id, result:{type:"layout_apply", layout:{workspace_id, tab_id,…}}}
//
// Behavior contract (unchanged from the guard-cleared shape):
//  - ONE atomic `layout.apply` per grid page — the whole page's panes land in
//    a single request so a page is never half-tiled.
//  - FRESH tab/workspace on every relaunch (BR-5, not-replace-idempotent):
//    each open creates its own workspace (`workspace.create`) and the tab
//    label embeds a per-launch token — and `layout.apply` itself is
//    empirically non-idempotent (the four-reapply capture shows a re-apply
//    minting tab t3, never replacing t2), so a re-open can never clobber a
//    previous view. Only an open that asks for it (`reuseLive`, #3052) focuses a workspace that still shows
//    the same plan with every tile attached instead.
//  - Pane labels ride the layout.apply pane nodes' `label` field (AC-7
//    `<agent> · <slice>`) — the captures show the label echoed per pane, so
//    no separate `pane rename` pass is needed (there is no `pane rename` CLI
//    to shell anyway).
//  - The composer's `paneCommand` is a SHELL string (`tmux attach -r -t 's'`,
//    `ssh 'dest' tmux attach …`); the pane node's `command` is an ARGV array —
//    it is carried through `sh -c` with Herdr's fixed Claude/Codex/Pi detection
//    hint when the live runtime is known, without re-parsing shell quoting.
//  - Liveness/availability = the socket `ping` (is the multiplexer's OWN
//    control socket answering — NOT a daemon server ping; HERDR-FINDINGS #3's
//    intent, carried to the socket transport). No "layout command" probe: the
//    CLI help surface is irrelevant to the socket API.
//  - EQUAL auto-grid cells (OPR.0.4.7.1). The layout tree matches the UI
//    TerminalLauncher suggestLayout shape exactly — cols=ceil(sqrt(N)),
//    rows=ceil(N/cols): N=2 → 2×1, N=5 → 3×2, N=7 → 3×3 (cols×rows) — built
//    as equal right-strips per row combined by equal down-strips, using
//    first-vs-rest ratios (1/N, then 1/(N-1), …; VM pane.layout-verified).
//    The prior alternating-0.5 BSP is retired: it rendered N=7 as 4×2 with
//    one double-width cell. Incomplete rectangles are padded with inert
//    blank panes (cmux's blank-surface precedent); blanks are never
//    reported as opened seats.
//
// The `workspace.create` response envelope is VM-confirmed (OPR.0.4.7.1):
// `result.workspace.workspace_id` + `result.tab.tab_id` + `result.root_pane`.
// Extraction stays null-safe/defensive for older builds (extractWorkspaceId).
// OPR.0.6.0.8: issue #26 is the live evidence the earlier ruling waited for — users
// landed on the create's blank default tab. After layout the adapter focuses the
// first populated tab it knows (tab.focus) and then closes the starting tab (tab.close)
// only when it is known blank: every page applied and reported a tab id, and none is
// the starting tab. Otherwise the starting tab is kept and the result says so. Both methods are in
// herdr 0.7.1's socket API (`herdr tab focus|close <tab_id>`); a refusal of either
// is reported as a note, never as a failed seat.

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { writeResumeScript } from "./rex-tile-files.js";
import type {
  AbsentSeat,
  ComposedPane,
  ComposedView,
  DegradedSeat,
  OpenViewOptions,
  OpenViewResult,
  ProviderLiveness,
  ProviderStatus,
  TerminalProvider,
} from "./terminal-provider.js";
import type {
  HerdrResult,
  HerdrTransport,
  HerdrTransportFactory,
} from "./herdr-transport.js";
import { blankShellArgv } from "./login-shell.js";
import { findLiveHerdrWorkspace, fixedSizeWorkspaceNote, type LiveWorkspaceReaders, type LiveWorkspaceSearch } from "./herdr-live-workspace.js";
import { shellQuote } from "../../adapters/shell-quote.js";
import { sameIdSet } from "./rig-viewer-records.js";
import { buildTileGrid, KERNEL_ROLE_LABELS, KERNEL_SPACE_LABEL, planTileLabels, type TileGrid, type TileNodes } from "./tile-layout.js";

/** Sentinel host for herdr-surface degrades (a pane herdr itself failed to render). */
const HERDR_SURFACE_HOST = "herdr";

/** The degrade reason for a seat whose pane was already gone right after its page applied (#707). */
export const HERDR_PANE_EXITED_REASON = "the pane had already exited when OpenRig checked right after herdr opened it";

/** The note for accepted layouts whose seat panes cannot be confirmed. */
export const HERDR_PANES_UNCONFIRMED_NOTE = "herdr could not confirm these panes after layout; unconfirmed seats are reported as degraded. Inspect the terminal before retrying.";

const normalLabel = (label: string): string => label.trim().replace(/\s+/g, " ");

/** A listed label matches a composed one exactly, or as a prefix (a truncated label, with or without a trailing ellipsis). */
/** A listed label that can be `label`'s and not `other`'s: exactly `label`, or shortened (with an ellipsis, so strictly shorter) from it. */
function onlyFor(listed: string, label: string, other: string): boolean {
  const could = (full: string) => {
    const l = normalLabel(listed), f = normalLabel(full);
    if (l === f) return true;
    const shown = l.replace(/(…|\.\.\.)$/, "").trimEnd();
    return shown !== l && shown.length > 0 && shown.length < f.length && f.startsWith(shown);
  };
  return could(label) && !could(other);
}

function labelMatches(listed: string, composed: string): boolean {
  const shown = normalLabel(listed).replace(/(…|\.\.\.)$/, "").trimEnd();
  const full = normalLabel(composed);
  return shown.length > 0 && (shown === full || full.startsWith(shown));
}

/**
 * An open that names a seat (an agent's own "Open in Herdr") lands on that seat's pane: the workspace's panes are listed and the one
 * whose label is that seat's, and no other seat's, is focused. Anything less certain leaves the view on its first tab and says so; the
 * open itself has already succeeded.
 */
export async function focusSeatPane(transport: HerdrTransport, workspaceId: string, view: ComposedView, seat: string, notes: string[]): Promise<boolean> {
  const panes = view.pages.flat();
  const target = panes.find((p) => p.seat === seat);
  if (!target) { notes.push(`${seat} isn't in this view, so it opened on its first tab.`); return false; }
  const others = panes.filter((p) => p.seat !== seat);
  let listed: unknown;
  try { listed = (await transport.request("pane.list", { workspace_id: workspaceId }))["panes"]; } catch { listed = null; }
  const labelled = (Array.isArray(listed) ? listed : []).filter((p): p is Record<string, unknown> =>
    !!p && typeof p === "object" && typeof (p as Record<string, unknown>)["pane_id"] === "string" && typeof (p as Record<string, unknown>)["label"] === "string");
  // Its exact label first, unless that label may be another seat's shortened one and that seat shows no other pane that could only be
  // its own; else a shortened label that could be no other seat's.
  const exact = labelled.filter((p) => normalLabel(p["label"] as string) === normalLabel(target.label)
    && !others.some((o) => normalLabel(o.label) !== normalLabel(target.label) && labelMatches(p["label"] as string, o.label)
      && !labelled.some((q) => q !== p && onlyFor(q["label"] as string, o.label, target.label))));
  const matches = exact.length > 0 ? exact
    : labelled.filter((p) => labelMatches(p["label"] as string, target.label) && !others.some((o) => labelMatches(p["label"] as string, o.label)));
  if (matches.length !== 1) { notes.push(`Herdr's panes didn't show which one is ${target.label}, so it opened on its first tab.`); return false; }
  try { await transport.request("pane.focus", { pane_id: matches[0]!["pane_id"] }); }
  catch (err) { notes.push(`herdr did not focus ${target.label}'s pane: ${err instanceof Error ? err.message : String(err)}`); return false; }
  return true;
}

/**
 * #707 — `layout.apply` acknowledges the tab, not that each pane's command stayed alive. One read of
 * the workspace's panes right after a page applies finds seats whose pane is already gone. There is
 * no wait, so only a pane that exited before this read is seen.
 *
 * A seat is known gone only when the listing positively shows the page's tab, and
 * either another seat's label from the same apply is matched there (so labels compare) or the tab
 * holds nothing but blank filler panes. A missing tab, an empty or unreadable listing, or labels
 * that match nothing are explicitly unconfirmed rather than counted as opened.
 */
export async function exitedSeats(
  transport: HerdrTransport,
  workspaceId: string,
  tabId: string,
  pagePanes: ComposedPane[],
  blanks: number,
  notes: string[],
  unknown = new Set<string>(),
  observedTabPaneIds?: string[],
  observedAllTabIds?: Set<string>,
): Promise<Set<string>> {
  const gone = new Set<string>();
  const unconfirmed = (seats = pagePanes): Set<string> => {
    for (const pane of seats) unknown.add(pane.seat);
    if (!notes.includes(HERDR_PANES_UNCONFIRMED_NOTE)) notes.push(HERDR_PANES_UNCONFIRMED_NOTE);
    return gone;
  };
  let listed: unknown;
  try {
    listed = (await transport.request("pane.list", { workspace_id: workspaceId }))["panes"];
  } catch {
    return unconfirmed();
  }
  if (!Array.isArray(listed)) return unconfirmed();
  if (observedAllTabIds) {
    observedAllTabIds.clear();
    for (const entry of listed) {
      if (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>)["tab_id"] === "string") {
        observedAllTabIds.add((entry as Record<string, unknown>)["tab_id"] as string);
      }
    }
  }
  const live = listed.filter((p): p is Record<string, unknown> =>
    p !== null && typeof p === "object" && (p as Record<string, unknown>)["tab_id"] === tabId);
  if (live.length === 0) return unconfirmed();
  if (observedTabPaneIds && live.every((p) => typeof p["pane_id"] === "string" && (p["pane_id"] as string).length > 0)) {
    for (const p of live) observedTabPaneIds.push(p["pane_id"] as string);
  }
  // Herdr omits the optional label on blank filler panes (#2747).
  if (!live.every((p) => !("label" in p) || typeof p["label"] === "string")) return unconfirmed();
  const liveLabels = live.map((p) => (p["label"] ?? "") as string);
  // A seat whose label is blank can't be matched, and can't be told apart from a filler pane.
  const blankSeats = pagePanes.filter((pane) => normalLabel(pane.label) === "");
  // Blank filler panes run a shell and stay. A tab holding exactly the fillers, all blank-labelled, has
  // lost every seat pane. Labels are read first: a seat label anywhere means this rule doesn't apply,
  // and neither does a blank-labelled seat, which would look like a filler.
  if (blankSeats.length === 0 && live.length === blanks && liveLabels.every((l) => normalLabel(l) === "")) {
    for (const pane of pagePanes) gone.add(pane.seat);
    return gone;
  }
  if (blankSeats.length > 0) unconfirmed(blankSeats);
  if (!pagePanes.some((pane) => liveLabels.some((l) => labelMatches(l, pane.label)))) return unconfirmed();
  const perLabel = new Map<string, ComposedPane[]>();
  for (const pane of pagePanes) {
    const key = normalLabel(pane.label);
    if (key === "") continue; // never attributed; the note above says so
    perLabel.set(key, [...(perLabel.get(key) ?? []), pane]);
  }
  // A short label may be another seat's truncated label, even when it is exact for one seat.
  // Resolve overlapping candidates only when exact occurrences account for every candidate seat.
  const exactLiveCounts = new Map<string, number>();
  for (const liveLabel of liveLabels) {
    const exact = normalLabel(liveLabel);
    exactLiveCounts.set(exact, (exactLiveCounts.get(exact) ?? 0) + 1);
  }
  const liveMatches = liveLabels.map(liveLabel => [...perLabel.keys()].filter(label => labelMatches(liveLabel, label)));
  for (const matches of liveMatches) {
    if (matches.length > 1 && !matches.every(label => exactLiveCounts.get(label) === perLabel.get(label)!.length)) {
      unconfirmed(matches.flatMap(label => perLabel.get(label)!));
    }
  }
  const shared: string[] = [];
  for (const [label, seats] of perLabel) {
    const alive = liveLabels.filter((liveLabel, index) => normalLabel(liveLabel) === label
      || (liveMatches[index]!.length === 1 && liveMatches[index]![0] === label)).length;
    if (seats.length === 1) {
      if (alive === 0 && !unknown.has(seats[0]!.seat)) gone.add(seats[0]!.seat);
    } else if (alive < seats.length) {
      shared.push(label);
      unconfirmed(seats);
    }
  }
  if (shared.length > 0) {
    notes.push(`A pane labelled ${shared.map((l) => `"${l}"`).join(", ")} exited right after opening. Several seats share that label, so their panes are unconfirmed.`);
  }
  return gone;
}

/** A herdr layout-tree pane leaf — `command` is an ARGV array (capture-verified). */
export interface HerdrPaneNode {
  type: "pane";
  label: string;
  command: string[];
}

/** A herdr layout-tree binary split (capture-verified shape). */
export interface HerdrSplitNode {
  type: "split";
  direction: "right" | "down";
  ratio: number;
  first: HerdrLayoutNode;
  second: HerdrLayoutNode;
}

export type HerdrLayoutNode = HerdrPaneNode | HerdrSplitNode;

/** Herdr's own agent label for a seat's runtime, or null when Herdr doesn't recognise it. */
export function herdrAgent(pane: ComposedPane): "claude" | "codex" | "pi" | null {
  return pane.runtime === "claude-code" ? "claude" : pane.runtime === "codex" ? "codex" : pane.runtime === "pi" ? "pi" : null;
}

function herdrPaneCommand(pane: ComposedPane): string {
  const agent = herdrAgent(pane);
  return agent ? `env HERDR_AGENT=${agent} ${pane.paneCommand}` : pane.paneCommand;
}

/**
 * A tile's attach script, kept in `dir` and named by its content. Herdr types a tile's resume command into the restored shell, and a
 * terminal takes only a few KB as one typed line: the inline script (several KB) arrived cut short and left the shell in an open quote.
 * The script is the same for every tile of its kind (the tile's own session and server are its arguments), so one file serves them all and
 * stays valid across reboots. Written as Rex's tile files are (writeResumeScript: temp then rename, rewriting a file that holds anything
 * else, which under a content name can only put the right text back). Null when it can't be written.
 */
export function tileScriptFile(dir: string, script: string): string | null {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${createHash("sha256").update(script).digest("hex").slice(0, 24)}.sh`);
    writeResumeScript(file, script);
    return file;
  } catch {
    return null;
  }
}

/**
 * The command Herdr reruns in a restored pane after a Herdr server restart, so the tile reattaches to
 * its seat. Herdr takes it only for an agent it recognises, as an argv whose first element is a plain
 * command and with no apostrophe or control character. `OPENRIG_TILE` makes each tile's command
 * distinct: Herdr keeps one restore per identical command, so two views of one seat would otherwise
 * lose one. A local runtime without a Herdr detector reports the tile itself, with unknown state.
 * SSH tiles and names Herdr would refuse have no local restart command.
 */
function herdrResumeArgv(pane: ComposedPane, tile: string, scriptDir: string | undefined): string[] | null | "unkept" {
  const agent = herdrAgent(pane);
  if (!pane.attachArgv) return null;
  // Keep the script in a file so the typed command stays short. A node-bound tile also needs its original $0:
  // source the file under that tag, with the same $1, $2... after removing the file argument.
  const [shell, flag, script, tag, ...args] = pane.attachArgv;
  if (shell !== "/bin/sh" || flag !== "-c" || typeof script !== "string") return null;
  const file = scriptDir ? tileScriptFile(scriptDir, script) : null;
  if (!file) return "unkept";
  const command = tag?.startsWith("openrig-tile:")
    ? ["/bin/sh", "-c", 'tile_script=$1; shift; . "$tile_script"', tag, file, ...args]
    : ["/bin/sh", file, ...args];
  const argv = ["env", ...(agent ? [`HERDR_AGENT=${agent}`] : []), `OPENRIG_TILE=${tile}`, ...command];
  return argv.some((arg) => /['\u0000-\u001f\u007f]/.test(arg)) ? null : argv;
}

/** Rounds of the restart-command report, half a second apart: about 3 s for Herdr to detect each tile's agent. */
export const RESUME_REPORT_ROUNDS = 7;
export const RESUME_REPORT_INTERVAL_MS = 500;

/** Herdr's spelling of the shared grid: `right`/`down` splits, and blanks running the person's login shell (cmux's blank-surface precedent). */
const HERDR_TILE_NODES: TileNodes<HerdrLayoutNode> = {
  // `sh -c` keeps the composed quoting (read-only `-r`, ssh-wrap); a known runtime adds Herdr's detection hint.
  tile: (pane) => ({ type: "pane", label: pane.label, command: ["sh", "-c", herdrPaneCommand(pane)] }),
  blank: () => ({ type: "pane", label: "", command: blankShellArgv() }),
  split: (direction, ratio, first, second) => ({ type: "split", direction: direction === "across" ? "right" : "down", ratio, first, second }),
};

/** The equal grid for one page (see `buildTileGrid`): N=2 → 2×1, N=5 → 3×2, N=7 → 3×3 (cols×rows). */
export function buildGridRoot(panes: ComposedPane[], columns?: number): TileGrid<HerdrLayoutNode> {
  return buildTileGrid(panes, columns, HERDR_TILE_NODES);
}

/** The per-page socket request plan — pure, so it is asserted directly in tests. */
export interface HerdrPagePlan {
  /** Fresh tab label for this page (embeds the launch token → fresh-on-relaunch). */
  tabLabel: string;
  /** The whole page's layout tree — ONE atomic layout.apply request body. */
  root: HerdrLayoutNode;
  /** Inert blank leaves padding the grid rectangle (never reported as opened). */
  blanks: number;
}

export interface HerdrLayoutPlan {
  /** The label for the fresh per-open workspace (same token discipline as tabs). */
  workspaceLabel: string;
  pages: HerdrPagePlan[];
}

/**
 * Build the herdr socket plan for a composed view. PURE — no I/O. Each page
 * gets a fresh tab labeled `${tabPrefix}:${view.id}#<plan>#${launchToken}/<pageIndex>`;
 * two calls with different `launchToken`s produce DIFFERENT labels, which is
 * exactly the fresh-tab-on-relaunch (not-replace) invariant. A named view's
 * tabs carry their panes' names instead; the CLI confirms reuse by live
 * attachments, not labels.
 */
export function planHerdrLayout(
  view: ComposedView,
  launchToken: string,
  tabPrefix: string = "openrig",
): HerdrLayoutPlan {
  const labels = planTileLabels(view, launchToken, tabPrefix);
  const pages: HerdrPagePlan[] = view.pages.map((page, pageIndex) => {
    const grid = buildGridRoot(page, view.columns);
    return { tabLabel: labels.pages[pageIndex]!, root: grid.root, blanks: grid.blanks };
  });
  return { workspaceLabel: labels.space, pages };
}

/**
 * Extract the created workspace's id from a `workspace.create` result body.
 * The live envelope is VM-confirmed (OPR.0.4.7.1): `result.workspace.
 * workspace_id` + `result.tab.tab_id` + `result.root_pane` — covered by the
 * nested-`workspace` home below. The other defensive homes are retained
 * (top-level `workspace_id`, nested `layout`, bare `id`) for older builds.
 * Returns null when nothing string-shaped is found (the caller degrades
 * honestly rather than guessing).
 */
export function extractWorkspaceId(result: HerdrResult): string | null {
  const direct = result["workspace_id"];
  if (typeof direct === "string" && direct) return direct;
  for (const key of ["workspace", "layout"]) {
    const nested = result[key];
    if (nested && typeof nested === "object") {
      const obj = nested as Record<string, unknown>;
      const id = obj["workspace_id"] ?? obj["id"];
      if (typeof id === "string" && id) return id;
    }
  }
  const bare = result["id"];
  if (typeof bare === "string" && bare) return bare;
  return null;
}

export interface HerdrCreatedIds {
  endpoint: string;
  workspaceId: string;
  tabIds: string[];
  tabLabels: string[];
  paneIds: string[];
}

export interface HerdrTrackedOpen {
  result: OpenViewResult;
  created?: HerdrCreatedIds | { incomplete: true };
}

export interface HerdrInventory {
  workspaces: Array<{ workspace_id: string; label?: string }>;
  tabsByWorkspace: Map<string, Array<{ workspace_id: string; tab_id: string; label?: string }>>;
  panesByWorkspace: Map<string, Array<{ workspace_id?: string; tab_id: string; pane_id: string; label?: string }>>;
}

export interface HerdrAdapterDeps {
  following?: HerdrFollowView;
  viewer?: HerdrViewer;
  transportFactory: HerdrTransportFactory;
  launch?: ProviderStatus["launch"];
  /**
   * Mint a fresh launch token per `openView` so a relaunch creates a new tab
   * (BR-5). Injectable for deterministic tests. Default: a per-instance
   * monotonic counter (unique within a daemon lifetime).
   */
  newLaunchToken?: () => string;
  /** Tab-name prefix (default `openrig`). */
  tabPrefix?: string;
  /** The wait between restart-command report rounds. Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Where tiles' attach scripts are kept for Herdr's restart command (the daemon: <OPENRIG_HOME>/run/herdr-tiles). Without it a
   *  tile gets no restart command, and the open says so. */
  tileScriptDir?: string;
  /** Reads Herdr's CLI on this endpoint and the tmux server's clients, for an open that may reuse a live workspace.
   *  Without it every open creates a workspace. */
  liveWorkspace?: Omit<LiveWorkspaceReaders, "serverArgs">;
}

/** The applied pane ids of a page, in its leaf order, when Herdr's reply echoes exactly the requested tree. */
function appliedPaneIds(requested: HerdrLayoutNode, applied: unknown): string[] | null {
  if (!applied || typeof applied !== "object") return null;
  const node = applied as Record<string, unknown>;
  if (requested.type === "pane") {
    const command = node["command"];
    const same = node["type"] === "pane" && Array.isArray(command) && command.length === requested.command.length
      && command.every((arg, i) => arg === requested.command[i]);
    return same && typeof node["pane_id"] === "string" && node["pane_id"] ? [node["pane_id"] as string] : null;
  }
  if (node["type"] !== "split") return null;
  const first = appliedPaneIds(requested.first, node["first"]);
  const second = first && appliedPaneIds(requested.second, node["second"]);
  return first && second ? [...first, ...second] : null;
}

/** A tile whose reattach command is reported to Herdr once its page has applied. */
type ResumeReport = { seat: string; paneId: string; argv: string[] } & (
  { kind: "detected"; agent: "claude" | "codex" | "pi" } | { kind: "tile" }
);

/** The reports a page's tiles get, matched to their panes by the tree Herdr's reply echoes. */
function pageResumeReports(applied: HerdrResult, requested: HerdrLayoutNode, pagePanes: ComposedPane[], gone: Set<string>, unmatched: string[], scriptDir: string | undefined, unkept: string[]): ResumeReport[] {
  const wanted = pagePanes.filter((pane) => !gone.has(pane.seat) && pane.attachArgv);
  if (wanted.length === 0) return [];
  const layout = applied["layout"];
  const paneIds = layout && typeof layout === "object" ? appliedPaneIds(requested, (layout as Record<string, unknown>)["root"]) : null;
  if (!paneIds) {
    unmatched.push(...wanted.map((pane) => pane.seat));
    return [];
  }
  const reports: ResumeReport[] = [];
  for (const [index, pane] of pagePanes.entries()) {
    const argv = wanted.includes(pane) ? herdrResumeArgv(pane, paneIds[index]!, scriptDir) : null;
    if (argv === "unkept") unkept.push(pane.seat);
    else if (argv) {
      const agent = herdrAgent(pane);
      reports.push({ seat: pane.seat, paneId: paneIds[index]!, argv, ...(agent ? { kind: "detected", agent } : { kind: "tile" }) });
    }
  }
  return reports;
}

/**
 * Give Herdr each tile's reattach command, so a Herdr server restart brings the tile back instead of an
 * empty shell. It's a session-only report under the runtime's own label: it leaves Herdr's screen
 * detection in charge of the tile's state (a held `pane.report_agent` would replace it), and Herdr
 * reruns the command only for an agent label it recognises. Herdr accepts it only after its detector has
 * recognised that agent in the pane (`resume_not_accepted` until then), so a refused report is retried
 * in rounds while detection catches up. Herdr before 0.9.2 ignores the command. Whatever stays
 * unreported is a note, never a failed seat. An unsupported runtime reports only an unknown-state tile,
 * with its own attach command; it never claims the agent is idle or resumes an agent outside OpenRig.
 */
async function reportResumeCommands(
  transport: HerdrTransport,
  reports: ResumeReport[],
  unmatched: string[],
  sleep: (ms: number) => Promise<void>,
  notes: string[],
  unkept: string[] = [],
): Promise<void> {
  let pending: Extract<ResumeReport, { kind: "detected" }>[] = [];
  const refused: string[] = [];
  for (const report of reports) {
    if (report.kind === "detected") { pending.push(report); continue; }
    try {
      await transport.request("pane.report_agent", {
        pane_id: report.paneId, source: "openrig-tile", agent: "openrig-tile", state: "unknown", resume_argv: report.argv,
      });
    } catch (err) {
      refused.push(`${report.seat} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  for (let round = 1; pending.length > 0 && round <= RESUME_REPORT_ROUNDS; round++) {
    if (round > 1) await sleep(RESUME_REPORT_INTERVAL_MS);
    const waiting: typeof pending = [];
    for (const report of pending) {
      try {
        await transport.request("pane.report_agent_session", {
          pane_id: report.paneId, source: "openrig", agent: report.agent, resume_argv: report.argv,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/resume_not_accepted/.test(message)) waiting.push(report);
        else refused.push(`${report.seat} (${message})`);
      }
    }
    pending = waiting;
  }
  const reopen = "after a Herdr restart, reopen this view.";
  if (unkept.length > 0) notes.push(`OpenRig couldn't keep the restart script for ${unkept.join(", ")}, so those tiles have no restart command; ${reopen}`);
  if (unmatched.length > 0) notes.push(`herdr's reply didn't show which pane is which, so these tiles have no restart command: ${unmatched.join(", ")}; ${reopen}`);
  if (pending.length > 0) notes.push(`herdr hadn't recognised the agent in ${pending.map((r) => r.seat).join(", ")} yet, so those tiles have no restart command; ${reopen}`);
  if (refused.length > 0) notes.push(`herdr didn't take the restart command for ${refused.join(", ")}; ${reopen}`);
}

/** Herdr lays a rig out 3×3 per tab, in the fewest tabs, each pod kept whole in one tab where that costs no tab (herdr-rig-tabs.ts). */
export const HERDR_PANES_PER_PAGE = 9;

/** A `tab_id` from a herdr result body (`result.tab.tab_id`, `result.layout.tab_id`, or top-level). */
export function extractTabId(result: HerdrResult | null | undefined): string | null {
  if (!result) return null;
  if (typeof result["tab_id"] === "string" && result["tab_id"]) return result["tab_id"] as string;
  for (const key of ["tab", "layout"]) {
    const nested = result[key];
    if (nested && typeof nested === "object") {
      const id = (nested as Record<string, unknown>)["tab_id"];
      if (typeof id === "string" && id) return id;
    }
  }
  return null;
}

/** Workspace labels from a `workspace.list` result body; [] when the shape is unknown. */
export function extractWorkspaceLabels(result: HerdrResult | null | undefined): string[] {
  const list = result?.["workspaces"];
  if (!Array.isArray(list)) return [];
  return list.map((w) => (w && typeof w === "object" ? (w as Record<string, unknown>)["label"] : null))
    .filter((l): l is string => typeof l === "string");
}

export class HerdrAdapter implements TerminalProvider {
  readonly name = "herdr";
  readonly panesPerPage = HERDR_PANES_PER_PAGE;
  /** A view shows many seats at once, and watching one must not resize its agent. */
  readonly pinsWritableSeats = true;
  readonly packsPods = true;
  private readonly transport: HerdrTransport;
  private readonly newLaunchToken: () => string;
  private readonly tabPrefix: string;
  private launchCounter = 0;

  constructor(private readonly deps: HerdrAdapterDeps) {
    this.transport = deps.transportFactory();
    this.tabPrefix = deps.tabPrefix ?? "openrig";
    this.newLaunchToken =
      deps.newLaunchToken ?? (() => `l${(this.launchCounter += 1)}-${randomUUID().slice(0, 8)}`);
  }

  async status(): Promise<ProviderStatus> {
    try {
      const probe = await this.transport.probe();
      return {
        provider: this.name,
        ...(this.deps.launch ? { launch: this.deps.launch } : {}),
        available: probe.alive,
        ...(probe.version ? { version: probe.version } : {}),
        // The socket answering ping IS the capability surface: layout.apply is
        // the protocol's layout verb (there is no per-command discovery on
        // 0.7.1 — `api schema` is absent; HERDR-FINDINGS §3).
        capabilities: { socket: probe.alive, "layout.apply": probe.alive },
      };
    } catch {
      // An unreachable socket (herdr not running) = honestly unavailable.
      return { provider: this.name, available: false, capabilities: {}, ...(this.deps.launch ? { launch: this.deps.launch } : {}) };
    }
  }

  async liveness(): Promise<ProviderLiveness> {
    // Liveness is the multiplexer's OWN control socket answering ping.
    try {
      const probe = await this.transport.probe();
      return probe.alive
        ? { alive: true }
        : { alive: false, detail: "herdr control socket is not answering ping" };
    } catch (err) {
      return { alive: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  async ensureViewer(key: ViewerKey, pane: ComposedPane, stillCurrent?: () => Promise<boolean>): Promise<ViewerResult> {
    return this.deps.viewer?.ensure(key, pane, stillCurrent) ?? { ok: false, code: "viewer_unsupported", error: "This Herdr endpoint has no qualified viewer allocator." };
  }
  async lookupViewer(key: ViewerKey, pane: ComposedPane): Promise<ViewerResult> {
    return this.deps.viewer?.lookup(key, pane) ?? { ok: false, code: "viewer_not_provisioned", error: "No qualified viewer mapping." };
  }

  async followView(viewId: string, view: ComposedView | null, controls: FollowControls, stillCurrent: () => Promise<boolean>, membershipError?: string): Promise<OpenViewResult> {
    return this.deps.following?.follow(viewId, view, controls, stillCurrent, membershipError)
      ?? { provider: "herdr", ok: false, opened: [], absent: [], degraded: [], pages: 0,
        code: "follow_unsupported", error: "This endpoint has no qualified following allocator." };
  }

  endpointKey(): string {
    return this.deps.launch?.socketPath ? `herdr:${this.deps.launch.socketPath}` : "herdr:default";
  }

  async readInventory(): Promise<HerdrInventory> {
    const wsReply = await this.transport.request("workspace.list", {});
    const rawWs = wsReply["workspaces"];
    if (!Array.isArray(rawWs)) throw new Error("Herdr workspace.list returned no usable workspace array.");
    const workspaces: Array<{ workspace_id: string; label?: string }> = [];
    const tabsByWorkspace = new Map<string, Array<{ workspace_id: string; tab_id: string; label?: string }>>();
    const panesByWorkspace = new Map<string, Array<{ workspace_id?: string; tab_id: string; pane_id: string; label?: string }>>();
    for (const entry of rawWs) {
      if (!entry || typeof entry !== "object") throw new Error("Invalid workspace entry from Herdr.");
      const wid = (entry as Record<string, unknown>)["workspace_id"];
      if (typeof wid !== "string" || !wid) throw new Error("Workspace entry missing workspace_id.");
      const label = (entry as Record<string, unknown>)["label"];
      workspaces.push({ workspace_id: wid, ...(typeof label === "string" ? { label } : {}) });
      const tabReply = await this.transport.request("tab.list", { workspace_id: wid });
      const rawTabs = tabReply["tabs"];
      if (!Array.isArray(rawTabs)) throw new Error(`Herdr tab.list returned no usable tabs for ${wid}.`);
      const tabs = rawTabs.map(t => {
        const obj = t && typeof t === "object" ? t as Record<string, unknown> : null;
        if (!obj || typeof obj["tab_id"] !== "string" || !obj["tab_id"]) {
          throw new Error(`Invalid tab entry in workspace ${wid}.`);
        }
        return {
          workspace_id: typeof obj["workspace_id"] === "string" ? obj["workspace_id"] : wid,
          tab_id: obj["tab_id"],
          ...(typeof obj["label"] === "string" ? { label: obj["label"] } : {}),
        };
      });
      tabsByWorkspace.set(wid, tabs);
      const paneReply = await this.transport.request("pane.list", { workspace_id: wid });
      const rawPanes = paneReply["panes"];
      if (!Array.isArray(rawPanes)) throw new Error(`Herdr pane.list returned no usable panes for ${wid}.`);
      const panes = rawPanes.map(p => {
        const obj = p && typeof p === "object" ? p as Record<string, unknown> : null;
        if (!obj || typeof obj["pane_id"] !== "string" || !obj["pane_id"] || typeof obj["tab_id"] !== "string" || !obj["tab_id"]) {
          throw new Error(`Invalid pane entry in workspace ${wid}.`);
        }
        return {
          ...(typeof obj["workspace_id"] === "string" ? { workspace_id: obj["workspace_id"] } : {}),
          tab_id: obj["tab_id"],
          pane_id: obj["pane_id"],
          ...(typeof obj["label"] === "string" ? { label: obj["label"] } : {}),
        };
      });
      panesByWorkspace.set(wid, panes);
    }
    return { workspaces, tabsByWorkspace, panesByWorkspace };
  }

  async closeWorkspace(workspaceId: string): Promise<void> {
    await this.transport.request("workspace.close", { workspace_id: workspaceId });
  }

  async openView(view: ComposedView, options?: OpenViewOptions): Promise<OpenViewResult> {
    return (await this.openViewTracked(view, options, false)).result;
  }

  /**
   * An agent's own Open in Herdr: is its terminal already open in one of its rig's Herdr spaces (the rig's, a numbered copy of it, or the
   * agent's own)? Then that pane is focused, and nothing new opens. `view` is the agent's whole rig, so its pane is told apart from its
   * teammates' by label (focusSeatPane). Anything uncertain answers not focused, and the caller opens the agent alone.
   */
  async focusSeatAnywhere(view: ComposedView, seat: string): Promise<{ focused: boolean }> {
    const rigName = view.rigName ?? (view.id.startsWith("rig:") ? view.id.slice(4) : view.id);
    const rigId = view.id.startsWith("rig:") ? view.id.slice(4) : rigName;
    try { if (!(await this.transport.probe()).alive) return { focused: false }; } catch { return { focused: false }; }
    let list: unknown;
    try { list = (await this.transport.request("workspace.list", {}))["workspaces"]; } catch { return { focused: false }; }
    const copyOf = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(\\d+\\)$`);
    const copy = copyOf(rigName), kernelCopy = copyOf(KERNEL_SPACE_LABEL);
    // The kernel's default space (`rig terminal open saved:kernel`) shows its seats too, under their role names.
    const kernelSpace = (label: string) => rigName === "kernel" && (label === KERNEL_SPACE_LABEL || kernelCopy.test(label));
    // The agent's own space is the one labelled for exactly this agent (or a numbered copy of it), never another agent's whose name it
    // starts: dev.impl2 is never found in dev.impl's space.
    const lid = view.pages.flat().find((p) => p.seat === seat)?.label ?? "";
    const ownLabels = lid ? [`seat:${rigId}/${lid}`, `seat:${rigName}/${lid}`] : [];
    const own = (label: string) => ownLabels.some((o) => label === o || copyOf(o).test(label));
    const ours = (label: string) => label === rigName || copy.test(label) || own(label) || kernelSpace(label);
    const spaces = (Array.isArray(list) ? list : []).filter((w): w is Record<string, unknown> => !!w && typeof w === "object"
      && typeof (w as Record<string, unknown>)["workspace_id"] === "string" && typeof (w as Record<string, unknown>)["label"] === "string"
      && ours((w as Record<string, unknown>)["label"] as string));
    // Its rig's space first (where its teammates are), then the agent's own.
    spaces.sort((x, y) => Number(String(x["label"]).startsWith("seat:")) - Number(String(y["label"]).startsWith("seat:")));
    // In the agent's own space only it can be there, so its teammates' names can't make its pane ambiguous.
    const alone: ComposedView = { ...view, pages: view.pages.map((page) => page.filter((p) => p.seat === seat)).filter((page) => page.length > 0) };
    const byRole: ComposedView = { ...view, pages: view.pages.map((page) => page.map((p) => ({ ...p, label: KERNEL_ROLE_LABELS[p.label] ?? p.label }))) };
    for (const w of spaces) {
      const label = w["label"] as string;
      const seen = label.startsWith("seat:") ? alone : kernelSpace(label) ? byRole : view;
      if (await focusSeatPane(this.transport, w["workspace_id"] as string, seen, seat, [])) return { focused: true };
    }
    return { focused: false };
  }

  async openViewTracked(view: ComposedView, options?: OpenViewOptions, collectCreated = true): Promise<HerdrTrackedOpen> {
    const absent: AbsentSeat[] = [...view.absent];
    const degraded: DegradedSeat[] = [...view.degraded];
    const opened: string[] = [];

    // Gate on the socket being alive — the honest "herdr isn't running" refuse.
    // (No CLI-help "layout command" probe: the socket API is the layout surface.)
    const probe = await this.transport.probe();
    if (!probe.alive) {
      return {
        result: {
          provider: this.name,
          ok: false,
          opened,
          absent,
          degraded,
          pages: 0,
          error: "herdr control socket is not answering ping; is herdr running?",
          code: "herdr_unavailable",
        },
      };
    }

    const launchToken = this.newLaunchToken();
    const plan = planHerdrLayout(view, launchToken, this.tabPrefix);

    // Nothing to tile (an all-absent/degraded view) → no workspace side effect.
    if (plan.pages.length === 0) {
      return {
        result: {
          provider: this.name,
          ok: view.opened.length === 0,
          opened,
          absent,
          degraded,
          pages: 0,
        },
      };
    }

    const notes: string[] = [];
    if (options?.reuseLive) {
      const reused = await this.reuseLiveWorkspace(view, notes);
      if (reused) {
        if (options.focusSeat && await focusSeatPane(this.transport, reused.reusedWorkspace!.id, view, options.focusSeat, notes)) reused.focusedSeat = options.focusSeat;
        return { result: reused };
      }
    }

    // A fresh workspace per open (BR-5 fresh-on-relaunch, strongest form).
    // Herdr accepts a duplicate label, so a re-open would otherwise sit beside the earlier
    // view under the same name. The existing labels are read first: when this rig's view is
    // already open, the new workspace takes the next numbered suffix and the result says so.
    // An unreadable list keeps the plain label.
    // The labeled create is tried first. If herdr refuses it and a workspace with
    // that label already exists, retry once with a numbered suffix and say so;
    // otherwise fall back ONCE to a bare create before degrading.
    let workspaceId: string | null = null;
    let defaultTabId: string | null = null;
    let createErr: unknown = null;
    let label = plan.workspaceLabel;
    try {
      const open = extractWorkspaceLabels(await this.transport.request("workspace.list", {}));
      if (open.includes(label)) {
        let n = 2;
        while (open.includes(`${plan.workspaceLabel} (${n})`)) n++;
        label = `${plan.workspaceLabel} (${n})`;
      }
    } catch { /* unknown → the plain label */ }
    try {
      const created = await this.transport.request("workspace.create", { focus: false, label });
      workspaceId = extractWorkspaceId(created);
      defaultTabId = extractTabId(created);
      if (workspaceId != null && label !== plan.workspaceLabel) {
        notes.push(`A view named "${plan.workspaceLabel}" is already open, so this one is "${label}".`);
      }
    } catch (err) {
      createErr = err;
    }
    if (workspaceId == null) {
      let existing: string[] = [];
      try { existing = extractWorkspaceLabels(await this.transport.request("workspace.list", {})); } catch { /* unknown → bare fallback */ }
      if (existing.includes(plan.workspaceLabel)) {
        let n = 2;
        while (existing.includes(`${plan.workspaceLabel} (${n})`)) n++;
        const suffixed = `${plan.workspaceLabel} (${n})`;
        try {
          const created = await this.transport.request("workspace.create", { focus: false, label: suffixed });
          workspaceId = extractWorkspaceId(created);
          defaultTabId = extractTabId(created);
          if (workspaceId != null) {
            createErr = null;
            notes.push(`A workspace named "${plan.workspaceLabel}" already exists, so this one is "${suffixed}".`);
          }
        } catch (err) {
          createErr = createErr ?? err;
        }
      }
    }
    if (workspaceId == null) {
      try {
        const created = await this.transport.request("workspace.create", { focus: false });
        workspaceId = extractWorkspaceId(created);
        defaultTabId = extractTabId(created);
        if (workspaceId != null) notes.push(`herdr refused the workspace name "${plan.workspaceLabel}"; the workspace is unnamed.`);
        createErr = null;
      } catch (err) {
        createErr = createErr ?? err;
      }
    }
    if (workspaceId == null) {
      // No workspace → nothing can tile. Degrade every pane honestly.
      const reason = `herdr workspace.create failed: ${
        createErr instanceof Error
          ? createErr.message
          : createErr != null
            ? String(createErr)
            : "no workspace id in the response"
      }`;
      for (const page of view.pages) {
        for (const pane of page) {
          degraded.push({ seat: pane.seat, host: HERDR_SURFACE_HOST, reason });
        }
      }
      return {
        result: {
          provider: this.name,
          ok: view.opened.length === 0,
          opened,
          absent,
          degraded,
          pages: 0,
          error: reason,
          code: "herdr_workspace_failed",
        },
      };
    }

    const appliedTabIds: string[] = [];
    const collectedTabLabels: string[] = [];
    const collectedPaneIds: string[] = [];
    let paneIdsComplete = true;
    let firstPopulatedTabId: string | null = null;
    // The starting tab is known blank only if every page applied AND reported its tab id:
    // an id-less reply or a failed (possibly still effective) apply may have used it.
    let everyPageKnown = true;
    const resumeReports: ResumeReport[] = [];
    const unmatchedResume: string[] = [];
    const unkeptResume: string[] = [];
    for (let pageIndex = 0; pageIndex < plan.pages.length; pageIndex++) {
      const pagePlan = plan.pages[pageIndex]!;
      const pagePanes = view.pages[pageIndex]!;
      try {
        // ONE atomic layout.apply for the whole page (capture-verified shape).
        const applied = await this.transport.request("layout.apply", {
          workspace_id: workspaceId,
          tab_label: pagePlan.tabLabel,
          focus: true,
          root: pagePlan.root,
        });
        const tabId = extractTabId(applied);
        const appliedLayout = applied["layout"];
        const echoedPaneIds = appliedLayout && typeof appliedLayout === "object"
          ? appliedPaneIds(pagePlan.root, (appliedLayout as Record<string, unknown>)["root"])
          : null;
        // Without a tab id the page's panes can't be told apart from other tabs, so no check runs.
        const uncertain = new Set<string>();
        const pagePaneIds: string[] = [];
        const gone = tabId
          ? await exitedSeats(this.transport, workspaceId, tabId, pagePanes, pagePlan.blanks, notes, uncertain, pagePaneIds)
          : new Set<string>();
        if (!tabId || !echoedPaneIds || echoedPaneIds.length === 0 || uncertain.size > 0 || !sameIdSet(pagePaneIds, echoedPaneIds)) {
          paneIdsComplete = false;
        } else {
          collectedPaneIds.push(...pagePaneIds);
        }
        if (!tabId) {
          for (const pane of pagePanes) uncertain.add(pane.seat);
          if (!notes.includes(HERDR_PANES_UNCONFIRMED_NOTE)) notes.push(HERDR_PANES_UNCONFIRMED_NOTE);
        }
        resumeReports.push(...pageResumeReports(applied, pagePlan.root, pagePanes, new Set([...gone, ...uncertain]), unmatchedResume, this.deps.tileScriptDir, unkeptResume));
        if (tabId) {
          appliedTabIds.push(tabId);
          collectedTabLabels.push(pagePlan.tabLabel);
          if (pagePanes.some((pane) => !gone.has(pane.seat) && !uncertain.has(pane.seat))) firstPopulatedTabId ??= tabId;
        } else everyPageKnown = false;
        for (const pane of pagePanes) {
          if (gone.has(pane.seat)) degraded.push({ seat: pane.seat, host: HERDR_SURFACE_HOST, reason: HERDR_PANE_EXITED_REASON });
          else if (uncertain.has(pane.seat)) degraded.push({ seat: pane.seat, host: HERDR_SURFACE_HOST, code: "pane_unconfirmed", reason: HERDR_PANES_UNCONFIRMED_NOTE });
          else opened.push(pane.seat);
        }
      } catch (err) {
        everyPageKnown = false;
        paneIdsComplete = false;
        // The whole page failed to apply — degrade its seats honestly.
        for (const pane of pagePanes) {
          degraded.push({
            seat: pane.seat,
            host: HERDR_SURFACE_HOST,
            reason: `herdr layout.apply failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }

    // Land on a known populated tab, then remove the create's starting tab (#26) only when it is
    // known to be blank. When that is uncertain the tab is kept: closing it could remove seats.
    let defaultTabClosed = !defaultTabId || appliedTabIds.includes(defaultTabId);
    if (opened.length > 0 || degraded.some(seat => seat.code === "pane_unconfirmed")) {
      if (firstPopulatedTabId) {
        try { await this.transport.request("tab.focus", { tab_id: firstPopulatedTabId }); }
        catch (err) { notes.push(`herdr did not focus the first tab: ${err instanceof Error ? err.message : String(err)}`); }
      } else if (appliedTabIds.length === 0) {
        notes.push("herdr returned no tab id for any page, so no tab was focused explicitly.");
      }
      if (defaultTabId) {
        if (!everyPageKnown) {
          notes.push("The starting tab was kept because it could not be confirmed empty.");
        } else if (opened.length > 0 && !appliedTabIds.includes(defaultTabId)) {
          try {
            await this.transport.request("tab.close", { tab_id: defaultTabId });
            defaultTabClosed = true;
          }
          catch (err) { notes.push(`herdr kept the blank starting tab: ${err instanceof Error ? err.message : String(err)}`); }
        }
      }
    }

    // An agent's own open lands on its pane, once the view is on screen.
    let focusedSeat: string | undefined;
    // A seat that didn't open (absent or degraded) is already said; one that isn't in the view at all is said by focusSeatPane.
    const wanted = options?.focusSeat;
    if (wanted && (opened.includes(wanted) || !view.pages.flat().some((p) => p.seat === wanted))
      && await focusSeatPane(this.transport, workspaceId, view, wanted, notes)) focusedSeat = wanted;

    // After the view is on screen: Herdr needs a moment to detect each tile's agent before it takes the command.
    await reportResumeCommands(this.transport, resumeReports, unmatchedResume, this.deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), notes, unkeptResume);

    let created: HerdrCreatedIds | { incomplete: true } | undefined;
    if (
      collectCreated &&
      view.id.startsWith("rig:") &&
      (opened.length > 0 || degraded.some((d) => d.code === "pane_unconfirmed"))
    ) {
      let confirmed = false;
      if (
        opened.length > 0 &&
        everyPageKnown &&
        defaultTabClosed &&
        paneIdsComplete &&
        collectedPaneIds.length > 0 &&
        appliedTabIds.length === collectedTabLabels.length
      ) {
        try {
          const postTabList = await this.transport.request("tab.list", { workspace_id: workspaceId });
          const postPaneList = await this.transport.request("pane.list", { workspace_id: workspaceId });
          const rawTabs = Array.isArray(postTabList["tabs"]) ? postTabList["tabs"] : null;
          const rawPanes = Array.isArray(postPaneList["panes"]) ? postPaneList["panes"] : null;
          if (rawTabs && rawPanes) {
            const tabs = rawTabs.filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"));
            const panes = rawPanes.filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"));
            const liveTabIds = tabs.map(t => t["tab_id"]).filter((id): id is string => typeof id === "string" && id.length > 0);
            const livePaneIds = panes.map(p => p["pane_id"]).filter((id): id is string => typeof id === "string" && id.length > 0);
            const tabSetMatches = liveTabIds.length === tabs.length && sameIdSet(liveTabIds, appliedTabIds);
            const labelsMatch = tabSetMatches && appliedTabIds.every((id, idx) => {
              const tab = tabs.find(t => t["tab_id"] === id);
              return tab?.["label"] === collectedTabLabels[idx];
            });
            const paneSetMatches = livePaneIds.length === panes.length && sameIdSet(livePaneIds, collectedPaneIds);
            const panesInTabs = panes.every(p => typeof p["tab_id"] === "string" && appliedTabIds.includes(p["tab_id"] as string));
            confirmed = tabSetMatches && labelsMatch && paneSetMatches && panesInTabs;
          }
        } catch {
          confirmed = false;
        }
      }
      created = confirmed
        ? { endpoint: this.endpointKey(), workspaceId, tabIds: [...appliedTabIds], tabLabels: [...collectedTabLabels], paneIds: [...collectedPaneIds] }
        : { incomplete: true };
    }

    return {
      result: {
        provider: this.name,
        ok: opened.length > 0 || view.opened.length === 0,
        opened,
        absent,
        degraded,
        pages: plan.pages.length,
        ...(focusedSeat ? { focusedSeat } : {}),
        ...(notes.length ? { notes } : {}),
      },
      ...(created ? { created } : {}),
    };
  }

  /**
   * #3052: the same reuse as the CLI's `--window`. A workspace whose tabs still show every tile of this plan,
   * attached, is focused and returned instead of opening a numbered copy. Anything unconfirmed opens a new
   * workspace, as before, and the notes name the workspaces that were kept.
   */
  private async reuseLiveWorkspace(view: ComposedView, notes: string[]): Promise<OpenViewResult | null> {
    const readers = this.deps.liveWorkspace;
    if (!readers || !view.planId) return null;
    let found: LiveWorkspaceSearch;
    try {
      found = await findLiveHerdrWorkspace({ id: view.id, planId: view.planId, pages: view.pages, ...(view.spaceLabel ? { spaceLabel: view.spaceLabel } : {}) },
        { ...readers, serverArgs: view.localTmuxServer ?? [] });
    } catch (err) {
      notes.push(`Could not check existing Herdr workspaces (${err instanceof Error ? err.message : String(err)}); this open adds a new workspace and keeps the existing ones.`);
      return null;
    }
    const socket = this.deps.launch?.socketPath;
    const close = (id: string) => `${socket ? `env -u HERDR_SESSION HERDR_SOCKET_PATH=${shellQuote(socket)} herdr` : "herdr"} workspace close ${shellQuote(id)}`;
    for (const id of found.fixedSize) notes.push(fixedSizeWorkspaceNote(id, close(id)));
    for (const id of found.stale) if (!found.fixedSize.includes(id)) notes.push(`Workspace ${id} has an older or different plan for this view and was kept.`);
    for (const id of found.unconfirmed) if (!found.fixedSize.includes(id)) notes.push(`Workspace ${id} has this view, but its tiles' live attachments could not be confirmed, so it was kept.`);   // what this open does next is said once it's known
    if (!found.live) return null;
    const { workspace_id: id, tab_id: tabId } = found.live;
    // The reuse counts only when the reply names this exact tab and workspace; anything less is one more uncertain
    // branch: keep that workspace, say so, and open a fresh one (headless callers need the view, not the focus).
    let focused: unknown;
    try { focused = (await this.transport.request("tab.focus", { tab_id: tabId }))["tab"]; }
    catch (err) { focused = err instanceof Error ? err.message : String(err); }
    const tab = focused && typeof focused === "object" ? focused as Record<string, unknown> : null;
    if (tab?.["tab_id"] !== tabId || tab?.["workspace_id"] !== id) {
      notes.push(`Workspace ${id} already shows this view, but herdr did not confirm focusing its tab ${tabId}${typeof focused === "string" ? ` (${focused})` : ""}; it was kept.`);
      return null;
    }
    notes.push(`Workspace ${id} already shows this view with live attachments, so it was reused; its contents were kept and no new tiles were opened.`);
    return {
      provider: this.name, ok: true, opened: [], absent: [...view.absent], degraded: [...view.degraded], pages: 0,
      reusedWorkspace: { id, tabId, view: view.id }, notes,
    };
  }
}
