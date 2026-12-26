import { release } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { terminalAuthHeaders, type DaemonClient } from "./client.js";
import type { OpenViewResult, OrcaFocusResult } from "./commands/terminal.js";
import { defaultWindowDeps, type WindowDeps } from "./terminal-window.js";
import { isLocalTmuxHost } from "./tmux-attachment.js";

interface OrcaReply<T> { ok: boolean; _meta?: { runtimeId?: string }; result?: T }
interface Workspace { id: string; hostId?: string; identity?: { key?: string; executionHostId?: string } }
interface Terminal {
  handle: string; tabId: string; worktreeId: string; connected?: boolean; orphaned?: boolean;
  executionHostId?: string; hostPlatform?: string; incarnationId?: string;
}
interface OrcaStatus { app?: { running?: boolean; desktopWindowStatus?: string }; runtime?: { reachable?: boolean } }
interface Tile { seat: string; paneCommand: string; host?: string }
interface Preview {
  planId?: string;
  composed: { pages: Tile[][]; columns?: number; absent: OpenViewResult["absent"]; degraded: OpenViewResult["degraded"] };
}

const OPEN_TIMEOUT_MS = 15_000;
// Orca 1.4.263's command help/CLI skill document this runtime pin. The website's --host local is not
// accepted by status or worktree show in that version; never fall back to an ambient paired runtime.
const LOCAL_RUNTIME_ARGS = ["--environment", "local"] as const;
const hasLocalRuntimeFlag = (help: string) => /^\s+--environment\b/m.test(help);
/** Hosts the experimental provider supports. Windows and WSL2 are not; WSL reports itself as linux. */
const ORCA_PLATFORMS: readonly string[] = ["darwin", "linux"];
export function orcaHostSupported(platform: string, env: NodeJS.ProcessEnv, kernel = release()): boolean {
  return ORCA_PLATFORMS.includes(platform)
    && !(platform === "linux" && (env.WSL_DISTRO_NAME || env.WSL_INTEROP || /microsoft/i.test(kernel)));
}

export type OrcaDeps = Pick<WindowDeps, "platform" | "env" | "exec">;
class OrcaProtocolError extends Error {}
class OrcaLocalSelectorError extends Error {}

function rejectedLocalSelector(text: string, fixedStatusArgs: boolean): boolean {
  if (/\b(?:unknown|unrecognized|unsupported|invalid) (?:flag|option)\s+['"`]?--environment\b/i.test(text)) return true;
  if (!fixedStatusArgs) return false;
  try { return (JSON.parse(text) as { error?: { code?: string } } | null)?.error?.code === "invalid_argument"; }
  catch { return false; }
}

/** Check the documented CLI, not a guessed minimum version. */
async function supportsTerminalCommand(deps: OrcaDeps, orca: string, verb: string, ...flags: string[]): Promise<boolean> {
  try {
    const help = await deps.exec(orca, ["terminal", verb, "--help"], 4_000);
    const usage = help.split(/\r?\n/).find(line => line.startsWith("Usage:") && line.includes(` terminal ${verb} `));
    return !!usage && [...flags, "--json"].every(flag => usage.includes(flag)) && hasLocalRuntimeFlag(help);
  } catch { return false; }
}

async function missingTerminalCommand(deps: OrcaDeps, orca: string, split: boolean): Promise<string | undefined> {
  const commands = [
    ["create", "--worktree", "--title", "--command"],
    ["show", "--terminal"],
    ...(split ? [["split", "--terminal", "--direction", "--command"]] : []),
  ];
  const supported = await Promise.all(commands.map(([verb, ...flags]) => supportsTerminalCommand(deps, orca, verb!, ...flags)));
  const missing = commands[supported.indexOf(false)];
  return missing && `terminal ${missing[0]}`;
}

/** CLI-local: the daemon only composes the view. It cannot launch terminals in an Orca profile. */
export async function openOrcaView(client: DaemonClient, view: string, selector?: string, deps: OrcaDeps = defaultWindowDeps(), expectedPlan?: string, reveal = false): Promise<OpenViewResult> {
  const result: OpenViewResult = { provider: "orca", ok: false, opened: [], remote: [], absent: [], degraded: [], pages: 0,
    ...(reveal ? { orcaFocus: { state: "skipped" } } : {}) };
  const fail = (code: string, error: string) => ({ ...result, code, error });
  if (!orcaHostSupported(deps.platform, deps.env)) return fail("orca_unsupported_platform", "The experimental Orca provider supports macOS and Linux only.");
  const env = deps.env;
  const caller = env.ORCA_WORKSPACE_ID?.trim() || env.ORCA_WORKTREE_ID?.trim();
  const callerHandle = env.ORCA_TERMINAL_HANDLE;
  if (reveal && (selector !== undefined || !expectedPlan?.trim() || !caller || env.TERM_PROGRAM?.toLowerCase() !== "orca"
    || env.TMUX || env.TMUX_PANE || !/^term_[\w-]+$/.test(callerHandle ?? ""))) {
    return fail("invalid_arguments", "Showing an Orca tab requires a confirmed preview and a direct Orca terminal in the destination workspace.");
  }
  const orca = env.ORCA_CLI_COMMAND?.trim() || (env.ORCA_DEV_REPO_ROOT ? "orca-dev" : "orca");
  // The calling Orca terminal's workspace stays the default even after the shell changes directory.
  const target = selector === undefined ? (caller?.startsWith("folder:") ? caller : caller && `id:${caller}`) : selector.trim();
  if (!target) return fail("orca_workspace_required", "Run inside an Orca terminal or pass --orca-workspace <selector>.");

  // The preview includes shell commands. Require the selected local daemon's identity, not merely a loopback URL.
  if (!isLocalTmuxHost(client.baseUrl) || !await client.isLocalInstance()) {
    return fail("orca_local_daemon_required", "Open Orca views on the machine running this OpenRig instance, using its OpenRig home.");
  }
  const readPreview = () => client.get<Preview | OpenViewResult>(`/api/terminal/preview?view=${encodeURIComponent(view)}&provider=herdr`, { headers: terminalAuthHeaders() });
  const preview = await readPreview();
  if (preview.status >= 400 || !preview.data || !("composed" in preview.data)) {
    return fail("orca_preview_failed", (preview.data as OpenViewResult | undefined)?.error ?? "The daemon did not return a terminal view.");
  }
  // The TUI binds the same provider-neutral preview before projecting its local-only Orca layout.
  if (expectedPlan !== undefined && (!preview.data.planId || expectedPlan !== preview.data.planId)) {
    return fail("preview_changed", "The terminal view changed since preview or the daemon did not confirm its plan. Refresh the preview before opening.");
  }
  const { composed } = preview.data;
  result.absent.push(...composed.absent);
  result.degraded.push(...composed.degraded);
  const pages = composed.pages.map(page => page.filter(pane => {
    if (!pane.host) return true;
    result.degraded.push({ seat: pane.seat, host: pane.host, reason: "The experimental Orca provider does not open remote seats." });
    return false;
  })).filter(page => page.length > 0);
  if (!pages.length) return fail("orca_no_local_tiles", "No local conversations are attachable.");
  const tiles = pages.flat();

  let runtimeId: string | undefined;
  let interrupted = false;
  async function call<T>(args: string[], timeoutMs = 4_000): Promise<T> {
    const fixedStatusArgs = args[0] === "status";
    let text: string;
    try {
      text = await deps.exec(orca, [...args, ...LOCAL_RUNTIME_ARGS, "--json"], timeoutMs);
    } catch (error) {
      const { stdout, stderr } = (error ?? {}) as { stdout?: string; stderr?: string };
      if ([stdout, stderr].some(value => typeof value === "string" && rejectedLocalSelector(value, fixedStatusArgs))) {
        throw new OrcaLocalSelectorError();
      }
      throw error;
    }
    const reply = JSON.parse(text) as OrcaReply<T>;
    if (reply?.ok === false && rejectedLocalSelector(text, fixedStatusArgs)) throw new OrcaLocalSelectorError();
    const actual = reply?._meta?.runtimeId;
    if (runtimeId && actual !== runtimeId) {
      interrupted = true;
      throw new Error("Orca runtime changed or could not be confirmed");
    }
    if (!reply?.ok || !reply.result) throw new Error("Orca reply unconfirmed");
    if (typeof actual !== "string" || !actual) throw new OrcaProtocolError("Orca did not identify the responding runtime");
    runtimeId = actual;
    return reply.result;
  }
  const upgrade = "Update Orca and register its CLI again (tested with Orca 1.4.263).";
  const localSelectorUnavailable = () => fail("orca_capability_unavailable", `The Orca CLI does not support the required local runtime selector (\`--environment local\`). ${upgrade}`);
  let status: OrcaStatus;
  try {
    if (!hasLocalRuntimeFlag(await deps.exec(orca, ["status", "--help"], 4_000))) return localSelectorUnavailable();
    status = await call<OrcaStatus>(["status"]);
  } catch (error) {
    if (error instanceof OrcaLocalSelectorError) return localSelectorUnavailable();
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "EACCES" || code === "ENOEXEC") {
      return fail("orca_cli_unavailable", "The Orca CLI could not be launched. Register it in Orca Settings and make it available on PATH.");
    }
    if (error instanceof OrcaProtocolError || error instanceof SyntaxError) return fail("orca_capability_unavailable", `The Orca CLI did not return usable runtime identity metadata. ${upgrade}`);
    return fail("orca_unavailable", "The local Orca desktop did not answer. Open Orca before retrying.");
  }
  if (!status.app?.running || !status.runtime?.reachable) return fail("orca_unavailable", "The local Orca desktop did not answer. Open Orca before retrying.");
  if (!status.app.desktopWindowStatus) return fail("orca_capability_unavailable", `The Orca CLI did not report desktop window availability. ${upgrade}`);
  if (status.app.desktopWindowStatus !== "available") return fail("orca_unavailable", "The local Orca desktop has no available window. Open one before retrying.");
  let workspace: Workspace | undefined;
  try { ({ worktree: workspace } = await call<{ worktree?: Workspace }>(["worktree", "show", "--worktree", target])); }
  catch (error) {
    if (error instanceof OrcaLocalSelectorError) return localSelectorUnavailable();
    return fail("orca_workspace_unavailable", "Orca could not resolve the destination workspace. Pass an exact selector from `orca worktree ps --json`.");
  }
  const workspaceId = workspace?.id;
  const identity = workspace?.identity;
  const host = identity?.executionHostId ?? workspace?.hostId;
  if (!workspaceId || host !== "local" || (workspace?.hostId !== undefined && workspace.hostId !== "local")) {
    return fail("orca_workspace_not_local", "The destination must be an existing local Orca workspace.");
  }
  const missing = await missingTerminalCommand(deps, orca, pages.some(page => page.length > 1));
  if (missing) return fail("orca_capability_unavailable", `The Orca CLI did not confirm JSON support for \`orca ${missing}\` with the required options, including \`--environment local\`. ${upgrade}`);
  // Pin the confirmed identity for writes. Non-Git projects may have a canonical id but no Git identity key.
  const exact = workspaceId.startsWith("folder:") ? workspaceId : identity?.key ? `identity:${identity.key}` : `id:${workspaceId}`;
  // Titles are only for display and recovery, never used to choose a pane or workspace.
  const label = `OpenRig: ${view.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 100)}`;
  const confirmed = new Map<Tile, Terminal>();
  const notes: string[] = [];
  async function connectedTerminal(handle: string, tabId?: string): Promise<Terminal | undefined> {
    // Inspect only attachment identity and connection, never terminal output.
    const { terminal } = await call<{ terminal: Terminal }>(["terminal", "show", "--terminal", handle]);
    if (terminal.handle !== handle || terminal.worktreeId !== workspaceId || !terminal.tabId || (tabId !== undefined && terminal.tabId !== tabId)
      || (terminal.executionHostId !== undefined && terminal.executionHostId !== "local")) throw new Error("Orca pane identity changed");
    return terminal.connected === true && terminal.orphaned === false ? terminal : undefined;
  }
  const canSwitch = reveal && await supportsTerminalCommand(deps, orca, "switch", "--terminal");
  const origin = reveal && callerHandle ? await connectedTerminal(callerHandle).catch(() => undefined) : undefined;
  if (interrupted) return fail("orca_workspace_unavailable", "The local Orca runtime changed during preflight. Refresh the preview before opening.");

  async function focusFirstTab(): Promise<OrcaFocusResult> {
    const skip = (reason: string): OrcaFocusResult => ({ state: "skipped", reason });
    if (interrupted || confirmed.size !== tiles.length) return skip("Not all planned local panes could be confirmed.");
    if (!canSwitch) return skip("The Orca CLI did not confirm local terminal switch support.");
    if (origin?.executionHostId !== "local") return skip("The calling Orca terminal could not be confirmed in this workspace.");
    const firstTile = tiles[0]!;
    const firstTab = confirmed.get(firstTile)!;
    // The plan may have changed while the tabs were opening. Keep the tabs but do not focus an old plan.
    const current = await readPreview().catch(() => undefined);
    if (!current?.data || current.status >= 400 || !("composed" in current.data) || current.data.planId !== expectedPlan) {
      return skip("The preview plan changed or could not be reconfirmed. The tabs were left in place.");
    }
    // Earlier pages may have disconnected while later pages were opening. These are read-only checks.
    const stillConnected = async (pane: Terminal) => {
      const live = await connectedTerminal(pane.handle, pane.tabId).catch(() => undefined);
      return live?.executionHostId === "local" && live.incarnationId === pane.incarnationId;
    };
    let reconfirmed = true;
    // Leave the first tab and caller checks until last, closest to navigation.
    for (const tile of [...tiles.slice(1), firstTile]) {
      const pane = confirmed.get(tile)!;
      if (!await stillConnected(pane)) {
        confirmed.delete(tile);
        result.degraded.push({ seat: tile.seat, host: "local", code: "pane_unconfirmed",
          reason: `Orca pane ${pane.handle} was no longer confirmed before switching tabs. Check the Orca workspace.` });
        reconfirmed = false;
      }
    }
    if (!reconfirmed) return skip("Not all planned local panes could be reconfirmed.");
    if (!await stillConnected(origin)) return skip("The calling Orca terminal was no longer confirmed.");
    type Focus = Pick<Terminal, "handle" | "tabId" | "worktreeId"> & { navigated: boolean };
    const reply = await call<{ focus?: Focus }>(["terminal", "switch", "--terminal", firstTab.handle], OPEN_TIMEOUT_MS).catch(() => undefined);
    const focus = reply?.focus;
    if (focus?.navigated === true && focus.handle === firstTab.handle && focus.tabId === firstTab.tabId && focus.worktreeId === workspaceId) {
      return { state: "confirmed" };
    }
    // Navigation may have landed. Keep the placement result; never retry the switch.
    return { state: "unconfirmed", reason: "Check the Orca tab bar; no switch was retried." };
  }
  const createdTabs = new Set<string>();
  const createdHandles = new Set<string>();
  for (const [pageIndex, page] of pages.entries()) {
    const title = pages.length === 1 ? label : `${label} (${pageIndex + 1}/${pages.length})`;
    const handles = new Map<number, string>();
    let tabId: string | undefined;
    const columns = Math.min(page.length, composed.columns || Math.ceil(Math.sqrt(page.length)));
    const indices = page.map((_, index) => index);
    // Establish rows first; splitting each row then keeps the columns within that row.
    const order = [...indices.filter(i => i % columns === 0), ...indices.filter(i => i % columns !== 0)];
    for (const index of order) {
      const pane = page[index]!;
      if (interrupted) {
        result.degraded.push({ seat: pane.seat, host: "local", reason: "Not attempted after an unconfirmed Orca operation." });
        continue;
      }
      // Preserve the composer's command, endpoint and read-only policy without inheriting a tmux client.
      const command = `exec /usr/bin/env -u TMUX -u TMUX_PANE ${pane.paneCommand}`;
      try {
        let handle: string;
        if (index === 0) {
          const { terminal } = await call<{ terminal: Terminal }>(["terminal", "create", "--worktree", exact, "--title", title, "--command", command], OPEN_TIMEOUT_MS);
          if (terminal.worktreeId !== workspaceId || !terminal.tabId || (terminal.executionHostId !== undefined && terminal.executionHostId !== "local")
            || (terminal.hostPlatform !== undefined && terminal.hostPlatform !== deps.platform)
            || (reveal && (terminal.tabId === origin?.tabId || createdTabs.has(terminal.tabId)))) throw new Error("Orca tab unconfirmed");
          ({ tabId, handle } = terminal);
          if (reveal) createdTabs.add(tabId);
        } else {
          const across = index % columns !== 0;
          const anchor = handles.get(index - (across ? 1 : columns));
          if (!anchor) throw new Error("Orca split anchor unconfirmed");
          // Orca names the divider: vertical puts the new pane to the right, horizontal puts it below.
          const { split } = await call<{ split: Pick<Terminal, "handle" | "tabId"> }>(["terminal", "split", "--terminal", anchor, "--direction", across ? "vertical" : "horizontal", "--command", command], OPEN_TIMEOUT_MS);
          if (split.tabId !== tabId) throw new Error("Orca split unconfirmed");
          handle = split.handle;
        }
        if (!/^term_[\w-]+$/.test(handle) || (reveal ? handle === callerHandle || createdHandles.has(handle) : [...handles.values()].includes(handle))) {
          throw new Error("Orca terminal handle unconfirmed");
        }
        if (reveal) createdHandles.add(handle);
        handles.set(index, handle);
      } catch {
        interrupted = true;
        result.degraded.push({ seat: pane.seat, host: "local", code: "pane_unconfirmed", reason: "Orca did not confirm this tab or split; it may still have been created." });
        notes.push(`Inspect the Orca workspace for ${JSON.stringify(title)} before retrying. No command was retried.`);
      }
    }
    for (const [index, handle] of handles) {
      const pane = page[index]!;
      try {
        let terminal = await connectedTerminal(handle, tabId);
        if (!terminal) {
          // Splitting can remount an existing pane; allow its renderer to reconnect. Only retry the read.
          await wait(250);
          terminal = await connectedTerminal(handle, tabId);
        }
        if (!terminal) throw new Error("Orca pane not connected");
        confirmed.set(pane, terminal);
      } catch {
        // The TUI stops writing after a failed confirmation. Still read the other panes already created.
        if (reveal) interrupted = true;
        result.degraded.push({ seat: pane.seat, host: "local", code: "pane_unconfirmed", reason: `Orca did not confirm a connected pane for ${handle}; inspect ${JSON.stringify(title)} before retrying.` });
      }
    }
  }
  if (reveal) result.orcaFocus = await focusFirstTab();
  result.opened = tiles.filter(pane => confirmed.has(pane)).map(pane => pane.seat);
  result.pages = pages.filter(page => page.some(pane => confirmed.has(pane))).length;
  result.ok = result.opened.length > 0;
  result.workspaceId = workspaceId;
  if (result.ok && !reveal) notes.push("Connected Orca panes were confirmed. Check them in Orca to verify the seat view.");
  if (notes.length) result.notes = notes;
  return result.ok ? result : fail(interrupted ? "orca_outcome_unknown" : "orca_panes_unconfirmed", "No connected Orca panes could be confirmed.");
}
