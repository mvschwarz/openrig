// OPR.0.4.6.02 C3 — the `rig terminal` command family (the TUI-1 opaque verb +
// the operator's terminal-provider-ride entry). The subcommands read
// the ONE canonical daemon composer (`/api/terminal/...`):
//
//   rig terminal open <view> [--provider herdr|cmux|rex|orca] [--json]
//   rig terminal views [--json]
//   rig terminal status [--provider herdr|cmux|rex] [--json]
//   rig terminal attach <session> [--read-only]
//
// `<view>` resolves daemon-side: a rig name (per-rig derived) | `mission:<id>` |
// `slice:<id>` (derived) | a saved-view id. The result is the ONE shared
// `{ opened, absent, degraded }` partition, carried byte-identically here and
// in the route JSON (arch Q3).
//
// Exit semantics (PRD / arch Q3): a partial open WITH NAMES is a SUCCESS with
// disclosure → exit 0; a ZERO-pane open (nothing tiled: unknown view, provider
// down, every seat absent/degraded) → non-zero. `views`/`status` are always
// exit 0 unless the daemon is unreachable.

import { Command, Option } from "commander";
import { DaemonClient, DaemonTimeoutError, terminalAuthHeaders } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { BULK_TERMINAL_OPEN_TIMEOUT_MS, BULK_TERMINAL_OPEN_UNCONFIRMED, openAllTerminalWindows, openTerminalWindow, type WindowDeps } from "../terminal-window.js";
import { openOrcaView } from "../terminal-orca.js";
import { assertLocalTmux, attachTmux, isLocalTmuxHost, readTmuxServerArgs, type TmuxAttachment } from "../tmux-attachment.js";
import { attentionLines, checkSeatAttention } from "../seat-attention.js";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

/** herdr-app's home, resolved the way herdr-app resolves it (as the TUI does). */
function herdrAppHome(env: NodeJS.ProcessEnv): string {
  return env["HERDR_APP_HOME"] || join(env["XDG_CONFIG_HOME"] || join(env["HOME"] || homedir(), ".config"), "herdr-app");
}

export interface TerminalDeps extends StatusDeps {
  windowDeps?: WindowDeps;
  attachTmux?: (target: TmuxAttachment) => Promise<number>;
  /** This process's environment (herdr-app context); injectable for tests. */
  env?: NodeJS.ProcessEnv;
  socketExists?: (path: string) => boolean;
}

/**
 * The herdr-app client a command addresses, or null when it doesn't use herdr-app: `--provider herdr-app` opens the
 * view in the herdr-app window you run it in. Inside a herdr-app terminal, plain `rig terminal open <view>` does the
 * same when that window is answering (its socket file is a hint; the window is asked before it is chosen). `--window`
 * selects the desktop window path, which can reuse a matching Herdr terminal.
 */
export function herdrAppClient(opts: { provider?: string; window?: boolean; appHome?: string }, deps: TerminalDeps):
  { appHome: string; ambient: boolean } | null {
  if (opts.window) return null;
  const env = deps.env ?? process.env;
  const named = opts.provider?.trim();
  const exists = deps.socketExists ?? existsSync;
  const ambient = !named
    && !!env["HC_TERMINAL_ID"] && !!env["HC_TERMINAL_SOCKET"] && exists(join(herdrAppHome(env), "herdr-app.sock"));
  if (named !== "herdr-app" && !ambient) return null;
  return { appHome: opts.appHome ? resolve(opts.appHome) : herdrAppHome(env), ambient };
}
export interface FollowControls {
  enabled: boolean; maxTiles?: number; graceMs?: number; focusRetentionMs?: number;
  pin?: string[]; unpin?: string[]; suppress?: string[]; unsuppress?: string[]; suppressionMs?: number;
}

export type OrcaFocusResult =
  | { state: "confirmed" }
  | { state: "skipped"; reason?: string }
  | { state: "unconfirmed"; reason: string };

/** The shared open-result shape, with optional local CLI placement details. */
export interface OpenViewResult {
  workspaceId?: string;
  orcaFocus?: OrcaFocusResult;
  following?: { id: string; enabled: boolean; state: "following" | "empty" | "retained" | "disabled";
    maxTiles: number; tiles: Array<{ key: string; seat: string; departedAt?: number; reason?: string }>;
    events: string[]; overflow: Array<{ key: string; seat: string; reason: string }>; nextAt?: number };
  provider: string;
  session?: string;
  ok: boolean;
  opened: string[];
  /** Opened seats on another host, with that host: complete when sent, so its absence (an older daemon) means unknown. */
  remote?: Array<{ seat: string; host: string }>;
  absent: { seat: string; host: string | null; reason: string }[];
  degraded: { seat: string; host: string; reason: string; code?: "pane_unconfirmed" }[];
  pages: number;
  error?: string;
  code?: string;
  notes?: string[];
  window?: { app: string; surface: string };
  space?: { id: string; label: string };
  reusedWorkspace?: { id: string; tabId: string; view: string };
  /** herdr-app placed the view in the daemon machine's herdr-core for a window elsewhere: started, never seen. */
  placement?: { mode: "core"; visibility: "unconfirmed"; core: { session: string; socket?: string }; viewId: string; host: string };
  /** On window failures, false means no desktop launch was attempted. */
  windowAttempted?: boolean;
}

export interface OpenAllRigResult {
  rig: string;
  rigId?: string;
  view: string;
  outcome: "opened" | "reused" | "absent" | "skipped" | "failed";
  opened: string[];
  absent: { seat: string; host: string | null; reason: string }[];
  degraded: { seat: string; host: string; reason: string; code?: "pane_unconfirmed" }[];
  skipped: { seat: string; reason: string }[];
  workspaceId?: string;
  code?: string;
  error?: string;
  notes?: string[];
  cleanup?: "closed" | "already_gone" | "unknown";
}

export interface OpenAllResult {
  ok: boolean;
  provider: string;
  session?: string;
  rigs: OpenAllRigResult[];
  window?: { app: string; surface: string };
  windowAttempted?: boolean;
  code?: string;
  error?: string;
  notes?: string[];
}

export interface CloseAllViewerResult {
  view: string;
  provider: "herdr" | "tmux";
  target: string;
  outcome: "closed" | "already_gone" | "kept" | "failed";
  reason?: string;
  code?: string;
}

export interface CloseAllResult {
  ok: boolean;
  viewers: CloseAllViewerResult[];
  code?: string;
  error?: string;
  notes?: string[];
}

// Opening applies pages through several bounded provider round trips; it is
// an operation, not a read that can share the client's five-second default.
const TERMINAL_OPEN_TIMEOUT_MS = 45_000;

async function withClient<T>(
  deps: TerminalDeps,
  fn: (client: DaemonClient) => Promise<T>,
): Promise<T | undefined> {
  const status = await getDaemonStatus(deps.lifecycleDeps);
  if (!daemonStatusGuard(status)) return undefined;
  const client = deps.clientFactory(getDaemonUrl(status));
  return fn(client);
}

/** Print a plain daemon response (views/status). JSON = compact; human = pretty. */
function printResult(json: boolean, body: unknown, status: number): void {
  console.log(json ? JSON.stringify(body) : JSON.stringify(body, null, 2));
  if (status >= 400) process.exitCode = status >= 500 ? 2 : 1;
}

/** Human-format the honest-partial open result (opened/absent/degraded, each named). */
function humanOpen(r: OpenViewResult, viaWindow: boolean): string {
  const lines: string[] = [];
  const tiled = r.opened.length;
  const target = r.session === undefined ? r.provider : `${r.provider} session ${JSON.stringify(r.session)}`;
  lines.push(
    r.code === "terminal_window_failed" && r.error
      ? r.error
      : r.ok && r.placement?.mode === "core"
        ? `Placed in herdr-core on ${r.placement.host} as view ${r.placement.viewId}. Any herdr-app connected to ${r.placement.host} shows it; OpenRig can't see that window.`
      : r.ok && r.reusedWorkspace
        ? `${viaWindow ? "Terminal window requested. " : ""}Reused ${target} ${r.provider === "rex" ? "session" : "workspace"} ${r.reusedWorkspace.id} for view ${JSON.stringify(r.reusedWorkspace.view)}.`
        : tiled > 0
          ? `${r.window ? "Terminal window requested. " : ""}Prepared ${tiled} tile(s) in ${target}${r.pages > 1 ? ` across ${r.pages} page(s)` : ""}.`
          : `No tiles ${r.degraded.some(d => d.code === "pane_unconfirmed") ? "confirmed" : "opened"} in ${target}.`,
  );
  if (r.window) lines.push(`  Terminal: ${r.window.app} (${r.window.surface}).`);
  if (r.space) lines.push(`  ${r.provider} session: ${JSON.stringify(r.space.label)} (${r.space.id}).`);
  if (r.error && r.code !== "terminal_window_failed") lines.push(`  provider: ${r.error}${r.code ? ` (${r.code})` : ""}`);
  if (r.following) {
    lines.push(`  Following: ${r.following.state}; tile limit ${r.following.maxTiles}.`);
    for (const tile of r.following.tiles) if (tile.reason) lines.push(`  ${tile.seat}: ${tile.reason}`);
    for (const hidden of r.following.overflow) lines.push(`  ${hidden.seat}: ${hidden.reason}`);
  }
  for (const seat of r.opened) lines.push(`  ● ${seat}`);
  for (const a of r.absent) lines.push(`  ○ ${a.seat} — absent: ${a.reason}`);
  for (const d of r.degraded) lines.push(`  ▲ ${d.seat} — ${d.code === "pane_unconfirmed" ? "unconfirmed" : "skipped"} (${d.host}): ${d.reason}`);
  if (r.orcaFocus) {
    const detail = "reason" in r.orcaFocus ? r.orcaFocus.reason : undefined;
    lines.push(`  First Orca tab switch: ${r.orcaFocus.state}.${detail ? ` ${detail}` : ""}`);
  }
  for (const n of r.notes ?? []) lines.push(`  note: ${n}`);
  return lines.join("\n");
}

/** Names the opened seats that need attention (a startup prompt, a sign-in, a failed start), so a held seat doesn't
 *  read as an open that failed for no reason. Local seats are checked on this daemon; a seat on another host, or one
 *  whose host the result doesn't say, is reported unchecked, never matched to a local seat of the same name. */
async function withHeldSeats(client: DaemonClient, r: OpenViewResult): Promise<OpenViewResult> {
  const seats = [...new Set([...r.opened, ...(r.following?.tiles.map(t => t.seat) ?? [])])];
  if (!Array.isArray(r.remote)) {
    // An older daemon names opened seats without saying which are remote: none can be checked locally by name.
    const lines = seats.length ? attentionLines({ attention: [], unknown: seats.map(seat => ({ seat, why: "the daemon didn't say which host each tile is on" })) }, "tile") : [];
    return lines.length ? { ...r, notes: [...(r.notes ?? []), ...lines] } : r;
  }
  const remote = new Map(r.remote.map(({ seat, host }) => [seat, host]));
  const check = await checkSeatAttention(client, seats.filter(seat => !remote.has(seat)));
  for (const [seat, host] of remote) check.unknown.push({ seat, why: `it's on host ${host}, which this daemon doesn't check` });
  const lines = attentionLines(check, "tile");
  return lines.length ? { ...r, notes: [...(r.notes ?? []), ...lines] } : r;
}

/** A successful existing-workspace selection also needs no new panes. */
function printOpen(json: boolean, r: OpenViewResult, status: number, viaWindow = false): void {
  if (json) {
    console.log(JSON.stringify(r));
  } else {
    console.log(humanOpen(r, viaWindow));
  }
  if (status >= 400 || (r.following ? !r.ok : r.opened.length === 0 && !(r.ok && r.reusedWorkspace))) {
    process.exitCode = status >= 500 ? 2 : 1;
  }
}

function printOpenAll(json: boolean, r: OpenAllResult, status: number): void {
  const rigs = r && typeof r === "object" && Array.isArray(r.rigs) ? r.rigs : null;
  const notes = r && typeof r === "object" && Array.isArray(r.notes) ? r.notes : [];
  if (json) {
    console.log(JSON.stringify(r));
  } else if (!rigs) {
    console.log((r && typeof r === "object" && typeof r.error === "string" && r.error) || "Daemon returned an invalid bulk terminal open response.");
    for (const n of notes) console.log(`  note: ${n}`);
  } else {
    const lines: string[] = [];
    const active = rigs.filter(rig => rig.outcome === "opened" || rig.outcome === "reused").length;
    lines.push(r.error
      ? r.error
      : `Bulk terminal open (${r.provider}): ${active} rig(s) opened/reused out of ${rigs.length}.`);
    // A rig by its name; its view (rig:<id>) too when another rig in this result has the same name.
    const named = (rig: OpenAllRigResult) => typeof rig.rig === "string" && rig.rig ? rig.rig : null;
    const label = (rig: OpenAllRigResult) => {
      const name = named(rig);
      if (!name) return rig.view;
      return rigs.filter(other => named(other) === name).length > 1 ? `${name} (${rig.view})` : name;
    };
    for (const rig of rigs) {
      const openedCount = Array.isArray(rig.opened) ? rig.opened.length : 0;
      lines.push(`  [${rig.outcome}] ${label(rig)}${openedCount ? ` (${openedCount} tiles)` : ""}${rig.error ? `: ${rig.error}` : ""}`);
      for (const a of Array.isArray(rig.absent) ? rig.absent : []) lines.push(`    ○ ${a.seat} — absent: ${a.reason}`);
      for (const d of Array.isArray(rig.degraded) ? rig.degraded : []) lines.push(`    ▲ ${d.seat} — ${d.code === "pane_unconfirmed" ? "unconfirmed" : "skipped"} (${d.host}): ${d.reason}`);
      for (const s of Array.isArray(rig.skipped) ? rig.skipped : []) lines.push(`    skipped ${s.seat}: ${s.reason}`);
      for (const n of Array.isArray(rig.notes) ? rig.notes : []) lines.push(`    note: ${n}`);
    }
    for (const n of notes) lines.push(`  note: ${n}`);
    console.log(lines.join("\n"));
  }
  // The daemon reports ok:true when some rig opened/reused, so a top-level ok:false (for example a
  // terminal_session_mismatch) is a hard failure even when returned rows say opened/reused; those rows stay in the output.
  if (status >= 400 || !rigs || !r.ok) {
    process.exitCode = status >= 500 ? 2 : 1;
  }
}

function printCloseAll(json: boolean, r: CloseAllResult, status: number): void {
  const viewers = r && typeof r === "object" && Array.isArray(r.viewers) ? r.viewers : null;
  const notes = r && typeof r === "object" && Array.isArray(r.notes) ? r.notes : [];
  if (json) {
    console.log(JSON.stringify(r));
  } else if (!viewers) {
    console.log((r && typeof r === "object" && typeof r.error === "string" && r.error) || "Daemon returned an invalid bulk terminal close response.");
    for (const n of notes) console.log(`  note: ${n}`);
  } else {
    const lines: string[] = [];
    if (r.error) lines.push(r.error);
    else if (viewers.length === 0) lines.push(notes[0] ?? "no OpenRig rig viewers recorded");
    else {
      for (const v of viewers) {
        lines.push(`  [${v.outcome}] ${v.view} (${v.provider}:${v.target})${v.reason ? ` — ${v.reason}` : ""}`);
      }
    }
    for (const n of notes) if (viewers.length > 0) lines.push(`  note: ${n}`);
    console.log(lines.join("\n"));
  }
  const anyFailed = !!viewers && viewers.some(v => v.outcome === "failed");
  if (status >= 400 || !viewers || !r.ok || anyFailed) {
    process.exitCode = status >= 500 ? 2 : 1;
  }
}

export function terminalCommand(depsOverride?: TerminalDeps): Command {
  const cmd = new Command("terminal").description(
    "Open the OpenRig view and agent conversations in terminal tiles",
  ).addHelpText("after", "\nThe OpenRig TUI and operator (after install, and whenever the person wants their agents):\n  rig terminal open saved:kernel --window\n  Opens the window itself on the daemon's desktop; an agent can run it from its shell.\n  Inside a herdr-app terminal, omit --window to open in that window.\n  Inside Rex it opens a Rex session and shows it in the Rex app; otherwise it uses herdr when installed, else the same layout in plain tmux.\n  Herdr needs a terminal the person can see; TUI navigation does not open one.\n  Over headless SSH, give the exact connection/attach command for a new terminal/tab.\n  Only if the window cannot open: rig tui --shared is the dashboard-only fallback.\n  On a desktop, the agent opens the view; it does not finish by printing a command to copy.\n");

  const getDeps = (): TerminalDeps =>
    depsOverride ?? {
      lifecycleDeps: realDeps(),
      clientFactory: (url: string) => new DaemonClient(url),
    };

  cmd
    .command("open")
    .argument("[view]", "a rig name, pod:<rig>/<pod>, seat:<rig>/<logical-id>, mission:<id>, slice:<id>, qitem:<id> (current local obligation owners), or a saved-view id")
    .description("Open a desktop terminal showing the view's live agents as interactive tiles")
    .option("--all", "Open one viewer per local rig in sorted rig-name order")
    .option("--provider <name>", "herdr, herdr-app, cmux, rex or orca: open in the running provider without a desktop window; herdr focuses a workspace that still shows this view with live attachments, otherwise each open adds a new workspace, and herdr-app opens a Rig view in the herdr-app window this runs in, which must be answering; with no window on the daemon's machine, it places the view in that machine's herdr-core, where a herdr-app connected to it shows it. orca is experimental and macOS-only. tmux requires --window. Inside Rex, the default opens in Rex")
    .option("--orca-workspace <selector>", "Existing local Orca workspace for --provider orca (defaults to the calling Orca terminal's workspace)")
    .addOption(new Option("--orca-reveal", "TUI: show the first verified new Orca tab").hideHelp())
    .option("--session <name>", "Herdr session on the daemon's host; --session default selects Herdr's default session")
    .option("--window", "Open a new desktop terminal tab/window (the default when --provider is omitted outside herdr-app); inside a herdr-app terminal --window still asks for a desktop window, and plain open reuses herdr-app")
    .option("--app-home <dir>", "herdr-app: the client to open in (default: herdr-app's own home, from HERDR_APP_HOME or ~/.config/herdr-app)")
    .option("--expected-plan <id>", "Open only if the view still matches this preview")
    .option("--follow", "Keep one qitem:<id>, slice:<id-or-name> or mission:<id> workspace following current obligation owners (Linux/macOS Herdr protocol 22)")
    .option("--no-follow", "Stop following and keep the existing workspace and tiles as a fixed layout")
    .option("--max-tiles <count>", "Following tile limit, 1–256; explicitly raise it to show more members", Number)
    .option("--pin <seats...>", "Retain these following tiles after they leave the task")
    .option("--unpin <seats...>", "Remove pins from these following tiles")
    .option("--suppress <seats...>", "Temporarily hide these following tiles; agents keep running")
    .option("--unsuppress <seats...>", "Show these following members again")
    .option("--suppression-ms <ms>", "Suppression duration, default 60000, at most 86400000", Number)
    .option("--grace-ms <ms>", "Departure grace, default 4000, at most 60000", Number)
    .option("--focus-retention-ms <ms>", "Extra focused-reading retention, default 12000, at most 300000", Number)
    .option("--json", "JSON output for agents")
    .action(async (view: string | undefined, opts: { all?: boolean; provider?: string; session?: string; json?: boolean; window?: boolean; expectedPlan?: string; appHome?: string; orcaWorkspace?: string; orcaReveal?: boolean;
      follow?: boolean; maxTiles?: number; pin?: string[]; unpin?: string[]; suppress?: string[]; unsuppress?: string[];
      suppressionMs?: number; graceMs?: number; focusRetentionMs?: number }) => {
      const deps = getDeps();
      const session = opts.session?.trim();
      const { maxTiles, pin, unpin, suppress, unsuppress, suppressionMs, graceMs, focusRetentionMs } = opts;
      const hasControls = [maxTiles, pin, unpin, suppress, unsuppress, suppressionMs, graceMs, focusRetentionMs].some(v => v !== undefined);
      const named = opts.provider?.trim();
      if (opts.orcaWorkspace !== undefined && named !== "orca") {
        printResult(opts.json ?? false, { ok: false, code: "invalid_arguments", error: "--orca-workspace requires --provider orca." }, 400);
        return;
      }
      if (opts.orcaReveal && (named !== "orca" || opts.all)) {
        printResult(opts.json ?? false, { ok: false, code: "invalid_arguments", error: "Showing an Orca tab requires --provider orca without --all." }, 400);
        return;
      }
      if (named === "orca" && !opts.all) {
        if (!view || opts.window || session !== undefined || opts.appHome !== undefined || opts.follow !== undefined || hasControls) {
          printResult(opts.json ?? false, { ok: false, provider: "orca", code: "invalid_arguments", error: "Use <view> --provider orca [--orca-workspace <selector>] without window, session, app-home or following options." }, 400);
          return;
        }
        await withClient(deps, async client => {
          printOpen(opts.json ?? false, await openOrcaView(client, view, opts.orcaWorkspace, deps.windowDeps, opts.expectedPlan, opts.orcaReveal), 200);
        });
        return;
      }
      if (opts.all) {
        const failBulk = (code: string, error: string, provider = opts.provider?.trim() ?? "herdr") => {
          printOpenAll(opts.json ?? false, { ok: false, provider, rigs: [], code, error }, 400);
        };
        if (view !== undefined) { failBulk("invalid_arguments", "--all cannot be combined with a <view> argument."); return; }
        if (opts.follow !== undefined || hasControls) { failBulk("invalid_arguments", "--all cannot be combined with --follow or following controls."); return; }
        if (opts.expectedPlan !== undefined) { failBulk("invalid_arguments", "--all cannot be combined with --expected-plan."); return; }
        if (opts.appHome !== undefined) { failBulk("invalid_arguments", "--all cannot be combined with --app-home."); return; }
        if (named && ["herdr-app", "cmux", "rex", "orca"].includes(named)) {
          failBulk("unsupported_provider", `--all supports herdr or tmux --window; ${named} is unsupported.`, named); return;
        }
        if (named === "tmux" && !opts.window) {
          failBulk("tmux_requires_window", "tmux requires --window with --all.", "tmux"); return;
        }
        await withClient(deps, async (client) => {
          if (opts.window || !named) {
            const res = await openAllTerminalWindows(client, named, deps.windowDeps, session);
            if (!opts.json && res.code === "terminal_window_failed" && res.error?.endsWith(BULK_TERMINAL_OPEN_UNCONFIRMED)) {
              // The unconfirmed-result warning goes to stderr, like --provider herdr, so redirecting stdout does not hide it.
              console.error([res.error, ...(res.notes ?? []).map(n => `  note: ${n}`)].join("\n"));
              process.exitCode = 1;
              return;
            }
            printOpenAll(opts.json ?? false, res, 200);
            return;
          }
          // Only herdr opens views; the daemon answers any other provider name at once with unknown_provider.
          const herdr = named === "herdr";
          let res: { status: number; data: OpenAllResult };
          try {
            res = await client.post<OpenAllResult>("/api/terminal/open-all",
              { provider: named, reuseLive: true, ...(session !== undefined ? { session } : {}) },
              { timeoutMs: herdr ? BULK_TERMINAL_OPEN_TIMEOUT_MS : TERMINAL_OPEN_TIMEOUT_MS, headers: terminalAuthHeaders() });
          } catch (err) {
            if (!herdr || !(err instanceof DaemonTimeoutError)) throw err;
            // No automatic retry: the daemon may still be opening views.
            if (!opts.json) { console.error(BULK_TERMINAL_OPEN_UNCONFIRMED); process.exitCode = 1; return; }
            res = { status: 200, data: { ok: false, provider: named, ...(session !== undefined ? { session } : {}), rigs: [],
              code: "bulk_open_outcome_unknown", error: BULK_TERMINAL_OPEN_UNCONFIRMED } };
          }
          printOpenAll(opts.json ?? false, res.data, res.status);
        });
        return;
      }
      if (!view) {
        printResult(opts.json ?? false, { ok: false, code: "view_required", error: "Provide <view> or pass --all." }, 400);
        return;
      }
      const following: FollowControls | undefined = opts.follow !== undefined || hasControls
        ? { enabled: opts.follow !== false, maxTiles, pin, unpin, suppress, unsuppress, suppressionMs, graceMs, focusRetentionMs } : undefined;
      const openWindow = following?.enabled !== false && (opts.window || !opts.provider);
      if (session !== undefined && named === "herdr-app" && !openWindow) {
        printResult(opts.json ?? false, { ok: false, provider: "herdr-app", code: "unsupported_terminal_session",
          error: "--session selects a Herdr session; use --provider herdr." }, 400);
        return;
      }
      const herdrApp = session === undefined ? herdrAppClient(opts, deps) : null;
      await withClient(deps, async (client) => {
        // An ambient herdr-app terminal does not claim --follow; only an explicit --provider herdr-app errors with follow_unsupported.
        let selectedHerdrApp = herdrApp?.ambient && following ? null : herdrApp;
        let ambientFallbackNote: string | undefined;
        if (selectedHerdrApp?.ambient) {
          const probe = await client.get<{
            available?: boolean;
            placement?: "core";
            launch?: { socketPath?: string };
            providers?: Array<{ status?: { available?: boolean; placement?: "core"; launch?: { socketPath?: string } } }>;
          }>(
            `/api/terminal/status?provider=herdr-app&appHome=${encodeURIComponent(selectedHerdrApp.appHome)}`,
            { headers: terminalAuthHeaders() },
          );
          const report = probe.data?.providers?.[0]?.status ?? probe.data;
          if (probe.status >= 400 || typeof report?.available !== "boolean") {
            const socketPath = report?.launch?.socketPath ?? join(selectedHerdrApp.appHome, "herdr-app.sock");
            ambientFallbackNote = `herdr-app's socket exists at ${socketPath} but the daemon could not confirm whether it is answering (HTTP ${probe.status}); opening a desktop window instead. Use --provider herdr-app to require it.`;
            console.error(ambientFallbackNote);
            selectedHerdrApp = null;
          } else if (!report.available || report.placement === "core") {
            // Core placement means no window answers here: this terminal's own window isn't the one to open in.
            const socketPath = report.launch?.socketPath ?? join(selectedHerdrApp.appHome, "herdr-app.sock");
            ambientFallbackNote = `herdr-app's socket exists at ${socketPath} but it isn't answering; opening a desktop window instead. Use --provider herdr-app to require it.`;
            console.error(ambientFallbackNote);
            selectedHerdrApp = null;
          }
        }
        if (selectedHerdrApp) {
          // herdr-app: a fresh Rig view in that client's own window, through the daemon. No desktop window.
          if (following) { printResult(opts.json ?? false, { ok: false, provider: "herdr-app", code: "follow_unsupported", error: "Following isn't available in herdr-app yet; open the view without --follow." }, 400); return; }
          const { appHome } = selectedHerdrApp;
          const res = await client.post<OpenViewResult>("/api/terminal/open", { view, provider: "herdr-app",
            herdrApp: { appHome },
            ...(opts.expectedPlan !== undefined ? { expectedPlan: opts.expectedPlan } : {}) }, { timeoutMs: TERMINAL_OPEN_TIMEOUT_MS });
          if (!Array.isArray(res.data?.opened)) { printResult(opts.json ?? false, res.data, res.status); return; }
          printOpen(opts.json ?? false, await withHeldSeats(client, res.data), res.status);
          return;
        }
        // Herdr's control socket can answer with no desktop client attached.
        // The default requests a desktop; an explicit provider reuses its workspace.
        // --window never selects herdr-app
        if (openWindow) {
          const windowProvider = opts.provider?.trim() === "herdr-app" ? undefined : opts.provider;
          const result = await openTerminalWindow(client, view, windowProvider, deps.windowDeps, opts.expectedPlan, session, following);
          const out = ambientFallbackNote ? { ...result, notes: [...(result.notes ?? []), ambientFallbackNote] } : result;
          printOpen(opts.json ?? false, await withHeldSeats(client, out), 200, true);
          return;
        }
        let expectedPlan = opts.expectedPlan;
        if (session !== undefined) {
          const preview = await client.get<{ session?: string; planId?: string; error?: string }>(`/api/terminal/preview?view=${encodeURIComponent(view)}&provider=${encodeURIComponent(opts.provider ?? "herdr")}&session=${encodeURIComponent(session)}`, { headers: terminalAuthHeaders() });
          if (preview.status >= 400 || preview.data.session !== session || typeof preview.data.planId !== "string") {
            printResult(opts.json ?? false, { error: preview.data.error ?? "The daemon did not confirm the requested Herdr session. Update the daemon before opening a named session.", code: "terminal_session_unconfirmed" }, preview.status >= 400 ? preview.status : 409); return;
          }
          if (expectedPlan !== undefined && expectedPlan !== preview.data.planId) {
            printResult(opts.json ?? false, { error: "The view or provider session changed since preview. Refresh the preview before opening.", code: "preview_changed" }, 409); return;
          }
          expectedPlan = preview.data.planId;
        }
        // Herdr and Rex focus a workspace or session that still shows this view live instead of adding a copy (#3052).
        const reuseLive = !following && ["herdr", "rex"].includes(opts.provider?.trim() ?? "");
        const body = { view, ...(opts.provider ? { provider: opts.provider } : {}), ...(session !== undefined ? { session } : {}), ...(expectedPlan !== undefined ? { expectedPlan } : {}), ...(reuseLive ? { reuseLive } : {}) };
        const res = await client.post<OpenViewResult>(following ? "/api/terminal/follow" : "/api/terminal/open",
          { ...body, ...following }, { timeoutMs: TERMINAL_OPEN_TIMEOUT_MS, ...(following ? { headers: terminalAuthHeaders() } : {}) });
        if (session !== undefined && res.status < 400 && res.data?.session !== session) {
          printResult(opts.json ?? false, { ...res.data, ok: false, code: "terminal_session_unconfirmed",
            error: "The open response did not confirm the requested Herdr session. Its outcome is unknown; inspect that session before retrying." }, 409); return;
        }
        if (!Array.isArray(res.data?.opened)) {
          printResult(opts.json ?? false, res.data, res.status);
          return;
        }
        printOpen(opts.json ?? false, await withHeldSeats(client, res.data), res.status);
      });
    });

  cmd
    .command("views")
    .description("List saved views + the rigs openable as derived views")
    .option("--json", "JSON output for agents")
    .action(async (opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.get<unknown>("/api/terminal/views", { headers: terminalAuthHeaders() });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("close")
    .argument("[view]", "Close a herdr-app Rig view (rv-…), or pass --all for OpenRig-owned rig viewers")
    .description("Close a herdr-app Rig view (rv-…) or OpenRig-recorded rig viewers (--all); seats keep running")
    .option("--all", "Close OpenRig-recorded rig viewers created by OpenRig")
    .option("--provider <name>", "Limit --all close to herdr or tmux")
    .option("--session <name>", "Herdr session on the daemon's host for --all close")
    .option("--app-home <dir>", "herdr-app home the view is in (default: herdr-app's own)")
    .option("--json", "JSON output for agents")
    .action(async (view: string | undefined, opts: { all?: boolean; provider?: string; session?: string; appHome?: string; json?: boolean }) => {
      const deps = getDeps();
      const env = deps.env ?? process.env;
      const trimmedProvider = opts.provider?.trim();
      if (opts.all) {
        if (view !== undefined) {
          printCloseAll(opts.json ?? false, { ok: false, viewers: [], code: "invalid_arguments", error: "--all cannot be combined with a <view> argument." }, 400);
          return;
        }
        if (opts.appHome !== undefined) {
          printCloseAll(opts.json ?? false, { ok: false, viewers: [], code: "invalid_arguments", error: "--all cannot be combined with --app-home." }, 400);
          return;
        }
        if (opts.provider !== undefined && !trimmedProvider) {
          printCloseAll(opts.json ?? false, { ok: false, viewers: [], code: "unknown_provider", error: "unknown provider '' — expected herdr or tmux" }, 400);
          return;
        }
        await withClient(deps, async (client) => {
          const res = await client.post<CloseAllResult>("/api/terminal/close-all",
            { ...(trimmedProvider ? { provider: trimmedProvider } : {}), ...(opts.session !== undefined ? { session: opts.session.trim() } : {}) },
            { timeoutMs: TERMINAL_OPEN_TIMEOUT_MS, headers: terminalAuthHeaders() });
          printCloseAll(opts.json ?? false, res.data, res.status);
        });
        return;
      }
      if (!view) {
        printResult(opts.json ?? false, { ok: false, code: "view_required", error: "Provide <view> or pass --all." }, 400);
        return;
      }
      if (opts.provider !== undefined && trimmedProvider !== "herdr-app") {
        const res: OpenViewResult = {
          provider: trimmedProvider || "herdr-app",
          ok: false,
          opened: [],
          absent: [],
          degraded: [],
          pages: 0,
          code: "close_unsupported",
          error: "Only herdr-app Rig views are closed by OpenRig; close other provider tabs in that provider.",
        };
        if (opts.json) { printResult(true, res, 400); return; }
        console.log(`Not closed: ${res.error}`);
        process.exitCode = 1;
        return;
      }
      if (opts.session !== undefined) {
        const res: OpenViewResult = {
          provider: "herdr-app",
          ok: false,
          opened: [],
          absent: [],
          degraded: [],
          pages: 0,
          code: "unsupported_terminal_session",
          error: "herdr-app selects its client by app home, not by session; pass --all --session <name> for Herdr bulk viewers.",
        };
        if (opts.json) { printResult(true, res, 400); return; }
        console.log(`Not closed: ${res.error}`);
        process.exitCode = 1;
        return;
      }
      await withClient(deps, async (client) => {
        const res = await client.post<OpenViewResult>("/api/terminal/close", { view, provider: "herdr-app",
          herdrApp: { appHome: opts.appHome ? resolve(opts.appHome) : herdrAppHome(env) } }, { timeoutMs: TERMINAL_OPEN_TIMEOUT_MS });
        if (opts.json) { printResult(true, res.data, res.status); return; }
        console.log(res.data?.ok ? `Closed Rig view ${view}.` : `Not closed: ${res.data?.error ?? `HTTP ${res.status}`}`);
        for (const note of res.data?.notes ?? []) console.log(`  ${note}`);
        if (res.status >= 400) process.exitCode = 1;
      });
    });

  cmd
    .command("status")
    .description("Show terminal provider availability + liveness (doctor)")
    .option("--provider <name>", "restrict to one provider (herdr / herdr-app / cmux / rex)")
    .option("--session <name>", "Inspect a named Herdr session on the daemon's host")
    .option("--app-home <dir>", "herdr-app: the client to inspect (default: herdr-app's own home)")
    .option("--json", "JSON output for agents")
    .action(async (opts: { provider?: string; session?: string; appHome?: string; json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        let path = opts.provider
          ? `/api/terminal/status?provider=${encodeURIComponent(opts.provider)}`
          : "/api/terminal/status";
        if (opts.provider === "herdr-app") path += `&appHome=${encodeURIComponent(opts.appHome ? resolve(opts.appHome) : herdrAppHome(deps.env ?? process.env))}`;
        const session = opts.session?.trim();
        if (session !== undefined) path += `${opts.provider ? "&" : "?"}session=${encodeURIComponent(session)}`;
        const res = await client.get<{ session?: string; error?: string }>(path, { headers: terminalAuthHeaders() });
        if (session !== undefined && res.status < 400 && res.data.session !== session) {
          printResult(opts.json ?? false, { error: "The daemon did not confirm the requested Herdr session. Update the daemon before inspecting a named session.", code: "terminal_session_unconfirmed" }, 409); return;
        }
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd.command("attach <session>")
    .description("Attach this terminal to a session on the selected daemon's tmux server")
    .option("--read-only", "View the session without sending input")
    .action(async (session: string, opts: { readOnly?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async client => {
        try {
          if (client.baseUrl && !isLocalTmuxHost(client.baseUrl)) {
            throw new Error("Terminal attachment uses local tmux; run this command on the selected daemon's machine.");
          }
          const response = await client.get<{ tmux?: { mode?: "inherit" | "isolated"; serverArgs?: unknown } }>("/api/terminal/status", { headers: terminalAuthHeaders() });
          if (response.status >= 400) throw new Error(`Cannot read the tmux server (HTTP ${response.status}).`);
          if (response.data.tmux?.serverArgs === undefined) {
            throw new Error("This daemon cannot report its tmux server. Update and restart it before using terminal attach.");
          }
          await assertLocalTmux(client, response.data.tmux.mode);
          process.exitCode = await (deps.attachTmux ?? attachTmux)({
            session, serverArgs: readTmuxServerArgs(response.data.tmux.serverArgs), readOnly: opts.readOnly ?? false,
          });
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          process.exitCode = 1;
        }
      });
    });

  return cmd;
}
