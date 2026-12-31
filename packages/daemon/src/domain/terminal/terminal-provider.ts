import type { ViewerKey, ViewerResult } from "./herdr-viewer.js";
import type { TaskMembership } from "./task-terminal-view.js";
import type { FollowControls, FollowingStatus } from "./terminal-follow-policy.js";
// OPR.0.4.6.02 C2 — the TerminalProvider abstraction (the CORE seam of the
// terminal-provider ride).
//
// A provider renders an ALREADY-COMPOSED view into its own surface model
// (herdr workspace/tab/pane; cmux workspace/surface). It NEVER composes the
// pane command itself — pane-command composition lives entirely in
// `view-composer.ts`, which emits provider-neutral `ComposedPane.paneCommand`
// strings. The provider's only job is placement + labeling + liveness. This
// split keeps the composition rules (local vs ssh vs http honest-degrade,
// read-only `-r`, paging) in one pure, testable place regardless of which
// provider paints the tiles.
//
// The one shared result shape is `{ opened, absent, degraded }` (BR-6
// honest-partial): a view that can only partially render says so explicitly —
// never a silent omission.

/**
 * A single provider-neutral pane, fully composed. `paneCommand` is the exact
 * shell command the provider runs inside the pane (e.g. `tmux attach -t 's'`
 * or `ssh host tmux attach -r -t 's'`). Providers may use the optional runtime
 * metadata when rendering their surface.
 */
export interface ComposedPane {
  /** Canonical session name of the seat this pane attaches to. */
  seat: string;
  /** Runtime recorded for a live seat, when available. */
  runtime?: string;
  /** Human pane label — `<agent> · <slice>` per AC-7. */
  label: string;
  /** The seat's pod in its rig, when known. */
  pod?: string;
  /** Provider-neutral shell command; a provider may wrap it using runtime metadata. */
  paneCommand: string;
  /** Short, one-shot attach for a person's manual recovery instructions. */
  recoveryCommand?: string;
  /** The same local attach as an argv, for a provider that reruns it without a shell (a Herdr restart). Absent for an ssh tile. */
  attachArgv?: string[];
  /** True when the attach is view-only (`tmux attach -r`) — cross-rig / saved read-only. */
  readOnly: boolean;
  /** Structured host id of a remote (ssh) tile; absent for a local seat. The seat name alone doesn't say which host. */
  host?: string;
}

/** A seat that could not be tiled because it has no live/attachable session. Named, never dropped. */
export interface AbsentSeat {
  seat: string;
  /** Structured host id when the seat is remote; null for a local seat. */
  host: string | null;
  reason: string;
}

/** A seat that is honestly degraded (e.g. an http-registered host that tiles cannot reach over ssh). */
export interface DegradedSeat {
  seat: string;
  /** The provider accepted the layout but could not confirm this seat's pane. */
  code?: "pane_unconfirmed";
  /** Structured host id (degrade is always host-driven). */
  host: string;
  reason: string;
}

/**
 * A fully-composed view: the provider-neutral output of `composeView`.
 * `opened` is the flat tiled set; `pages` is that same set chunked into
 * fixed-size grids (one provider tab/workspace per page).
 */
export interface ViewDescriptor { kind: "following" | "fixed"; name: string }

export interface ComposedView {
  id: string;
  /** Human rig name for display; identity and reuse remain bound to id. */
  rigName?: string;
  /** Explicit daemon server for local viewer creation as well as its attached seats. */
  localTmuxServer?: readonly string[];
  task?: TaskMembership;
  viewDescriptor?: ViewDescriptor;
  /** Service-provided preview fingerprint, attached after composition for provider labels. */
  planId?: string;
  opened: ComposedPane[];
  absent: AbsentSeat[];
  degraded: DegradedSeat[];
  /** `opened` chunked into ≤ PANES_PER_PAGE grids; a provider renders one tab per page. */
  pages: ComposedPane[][];
  /** Fixed columns for a composed layout; omitted views use the provider's auto-grid. */
  columns?: number;
  /** A person-facing name for the view's space and tabs (the default kernel view). */
  spaceLabel?: string;
}

/** Provider availability + version + capability map (from a version-adaptive probe). */
export interface ProviderStatus {
  provider: string;
  available: boolean;
  /** Provider version when the probe could determine it; omitted when unknown. */
  version?: string;
  capabilities: Record<string, boolean>;
  /** Herdr endpoint the local desktop client must attach to. */
  launch?: { socketPath: string; session?: string };
  /** herdr-app: the herdr-core this daemon starts and ends viewers in. The app at that home must run on the same core:
   *  terminal addresses are per core. */
  core?: { session: string; socket?: string };
  /** herdr-app: explicit statement of the shared herdr-core assumption between daemon and app window. */
  assumption?: string;
  /** herdr-app: no window answers on this machine and its herdr-core does, so an open places the view in that core for a
   *  herdr-app elsewhere (`available` then means a view can be placed, not that a window is here). */
  placement?: "core";
  /** herdr-app core placement: this daemon's machine, which a connected herdr-app shows the view from. */
  host?: string;
  /** herdr-app: count of viewer starts whose hc run outcome was unknown and are still being tracked for cleanup, or "unknown" when the journal could not be read. */
  pendingStarts?: number | "unknown";
  /** The provider server's identity, so a caller can tell whether it talks to the same server (Rex). */
  server?: { instanceId: string };
}

/** Liveness of the provider surface itself (herdr: `herdr status`; NOT a daemon ping). */
export interface ProviderLiveness {
  alive: boolean;
  /** Optional honest detail (why not alive / probe note). */
  detail?: string;
}

/**
 * The result of rendering a composed view. `opened` lists the seats that were
 * actually placed into panes; `absent`/`degraded` carry forward the composer's
 * honest-partial classification (a provider may add its own degrades, e.g. a
 * pane that failed to render). `pages` is the number of grid pages painted.
 */
export interface OpenViewResult {
  /** Stable provider workspace of an explicitly following task. */
  workspaceId?: string;
  following?: FollowingStatus;
  provider: string;
  task?: TaskMembership;
  viewDescriptor?: ViewDescriptor;
  /** Explicitly selected provider session, when the request names one. */
  session?: string;
  ok: boolean;
  opened: string[];
  /** Opened seats on another host, with that host: `opened` names them by seat alone. Always the complete list when
   *  this service sends it (empty when every opened seat is local), so its absence means provenance is unknown. */
  remote?: Array<{ seat: string; host: string }>;
  absent: AbsentSeat[];
  degraded: DegradedSeat[];
  pages: number;
  /** Present only on a hard provider failure (surface unreachable, layout apply refused). */
  error?: string;
  code?: string;
  /** Plain-language facts about how the open was done that the user should know
   *  (e.g. a suffixed workspace name, or a focus step the provider refused). */
  notes?: string[];
  /** The provider space the view opened in (a Rex session), for a caller that shows it. */
  space?: { id: string; label: string };
  /** herdr-app placed the view in this machine's herdr-core for a window elsewhere: `ok` and `opened` mean its viewers
   *  started, never that a window shows them. */
  placement?: { mode: "core"; visibility: "unconfirmed"; core: { session: string; socket?: string }; viewId: string; host: string };
  /** An existing workspace that still showed this view live was focused instead of opening tiles (`opened` is empty). */
  reusedWorkspace?: { id: string; tabId: string; view: string };
  /** The seat whose pane was focused, when the open asked for one (focusSeat) and the provider confirmed it. */
  focusedSeat?: string;
}

/** How an open may treat a view that is already on screen. */
export interface OpenViewOptions {
  /** Reuse a workspace that still shows every tile of this view, attached, instead of opening a copy. */
  reuseLive?: boolean;
  /** After the view is on screen, focus this seat's pane (its canonical session name): an agent's own "Open in Herdr". */
  focusSeat?: string;
}

/**
 * The provider contract. Three methods only:
 *  - `status()`   — availability + version + capabilities (version-adaptive probe).
 *  - `liveness()` — is the provider surface itself up right now.
 *  - `openView()` — render an already-composed view into the provider surface.
 *
 * Pane-command composition is deliberately NOT part of this interface.
 */
export interface TerminalProvider {
  readonly name: string;
  /** Panes per page this provider lays out; the composer uses PANES_PER_PAGE when absent. */
  readonly panesPerPage?: number;
  /** Its local writable tiles pin their seat at the seat's own size instead of sizing it (`pinnedTileAttachArgv`). */
  readonly pinsWritableSeats?: boolean;
  /** It pages a view by pod (the composer's podTabs): the fewest pages, each pod kept whole where that costs no page. */
  readonly packsPods?: boolean;
  status(): Promise<ProviderStatus>;
  liveness(): Promise<ProviderLiveness>;
  openView(view: ComposedView, options?: OpenViewOptions): Promise<OpenViewResult>;
  ensureViewer?(key: ViewerKey, pane: ComposedPane, stillCurrent?: () => Promise<boolean>): Promise<ViewerResult>;
  lookupViewer?(key: ViewerKey, pane: ComposedPane): Promise<ViewerResult>;
  followView?(viewId: string, view: ComposedView | null, controls: FollowControls, stillCurrent: () => Promise<boolean>, membershipError?: string): Promise<OpenViewResult>;
}
