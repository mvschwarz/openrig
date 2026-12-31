import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { helperCwd } from "../helper-cwd.js";
import type { DaemonClient, TerminalOpenResult } from "../daemon-client.js";
import { inOrcaTerminal, orcaDaemonMayBeLocal } from "./orca.js";

function orcaOpenDetails(result: TerminalOpenResult): string[] {
  if (result.provider !== "orca") return [];
  const tabCount = result.pages === 1 ? "1 tab" : `${result.pages} tabs`;
  const focus = result.orcaFocus;
  return [
    `Orca workspace: ${result.workspaceId ? JSON.stringify(result.workspaceId) : "not confirmed"} — ${result.pages
      ? `${tabCount} with confirmed panes` : "no tabs confirmed"}.`,
    `Orca pane connection: ${result.opened.length} confirmed.`,
    `First Orca tab switch: ${focus?.state ?? "not reported"}.${focus?.reason ? ` ${focus.reason}` : ""}`,
    "Agent attachment: not verified by OpenRig. Check the seat view in Orca.",
  ];
}

export function terminalWindowNotice(view: string, result: TerminalOpenResult): string {
  const core = result.ok && result.placement?.mode === "core" ? result.placement : null;
  return [
    `Terminal view requested: ${view}`,
    ...(core ? [`Placed in herdr-core on ${core.host} as view ${core.viewId}. Any herdr-app connected to ${core.host} shows it; OpenRig can't see that window.`] : []),
    ...(result.ok && result.reusedWorkspace ? [`Reused Herdr workspace ${result.reusedWorkspace.id}; existing contents were kept.`] : []),
    ...(result.provider === "orca" ? orcaOpenDetails(result)
      : [`${result.opened.length} tiles prepared; ${result.absent.length} absent; ${result.degraded.length} degraded.`]),
    ...(result.error ? [result.error] : []),
    ...result.absent.map(member => `Absent: ${member.seat} — ${member.reason}`),
    ...result.degraded.map(member => `${member.code === "pane_unconfirmed" ? "Unconfirmed" : "Skipped"}: ${member.seat} — ${member.reason}`),
    ...(result.notes ?? []),
  ].join("\n");
}

// herdr-core marks each of its terminals with HC_TERMINAL_ID / HC_TERMINAL_SOCKET; herdr-app's home decides its socket.
const HERDR_APP_KEYS = ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SESSION", "HC_SOCKET", "HERDR_APP_HOME", "XDG_CONFIG_HOME"];
const MARKER_KEYS = ["TERM_PROGRAM", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH", "HERDR_SESSION", "REX_SESSION", "REX_BLOCK", "REX_SERVER", "REX_BIN_DIR", ...HERDR_APP_KEYS];

/** herdr-app's home, resolved the way herdr-app resolves it. */
export function herdrAppHome(env: NodeJS.ProcessEnv): string {
  return env["HERDR_APP_HOME"] || join(env["XDG_CONFIG_HOME"] || join(env["HOME"] || process.env["HOME"] || homedir(), ".config"), "herdr-app");
}

/** A terminal herdr-core runs, with a herdr-app window serving that home on this machine. The socket file is a hint
 *  only: the daemon opens nothing unless the window answers. */
export function inHerdrApp(env: NodeJS.ProcessEnv, exists: (path: string) => boolean = existsSync): boolean {
  return !!env["HC_TERMINAL_ID"] && !!env["HC_TERMINAL_SOCKET"] && exists(join(herdrAppHome(env), "herdr-app.sock"));
}

/** A terminal herdr-core runs with no herdr-app window serving that home on this machine: a window elsewhere, connected
 *  to this machine's core, may be showing it. Nothing about that window is inferred from the markers. */
export function inHerdrCoreOnly(env: NodeJS.ProcessEnv, exists: (path: string) => boolean = existsSync): boolean {
  return !!env["HC_TERMINAL_ID"] && !!env["HC_TERMINAL_SOCKET"] && !exists(join(herdrAppHome(env), "herdr-app.sock"));
}

/** Where a terminal view opens from this TUI, so a preview's plan matches the open. `placement: "core"`: there's no window
 *  here, so the daemon places the view in this machine's herdr-core. */
export type WindowTarget = { provider: "rex" | "herdr" | "cmux" } | { provider: "herdr-app"; appHome: string; placement?: "core" } | { provider: "orca" };

const herdrAppTarget = (env: NodeJS.ProcessEnv): WindowTarget => ({
  provider: "herdr-app", appHome: herdrAppHome(env),
});

const inHerdrPane = (env: NodeJS.ProcessEnv): boolean => env["HERDR_ENV"] === "1" && !!env["HERDR_PANE_ID"] && !!env["HERDR_SOCKET_PATH"];

/** Herdr's own markers, as the CLI's launcher reads them. */
function inHerdr(env: NodeJS.ProcessEnv): boolean {
  return env["TERM_PROGRAM"] === "herdr" || inHerdrPane(env);
}

/** Rex's markers, as the CLI's launcher reads them; inside a Herdr pane, Herdr keeps the view. */
export function inRex(env: NodeJS.ProcessEnv): boolean {
  return !inHerdrPane(env) && (env["TERM_PROGRAM"] === "rex"
    || (env["TERM_PROGRAM"] !== "herdr" && !!env["REX_SESSION"] && !!env["REX_BLOCK"] && !!env["REX_SERVER"]));
}

/** cmux's markers on a terminal it runs: its socket and the surface. The daemon's own environment drops both, so a shared
 *  TUI is never read as running in cmux. A Herdr or Rex inside cmux keeps the view. A tmux server started inside cmux keeps
 *  the markers too, so a TUI in that tmux opens in cmux even when the tmux is attached from another terminal. */
export function inCmux(env: NodeJS.ProcessEnv): boolean {
  return !!env["CMUX_SOCKET_PATH"] && !!env["CMUX_SURFACE_ID"] && !inHerdr(env) && !inRex(env);
}

/** Said with cmux_unavailable from inside cmux, where "install cmux" can't be the fix; cmux's default socket mode refuses
 *  outside clients such as the daemon. */
const CMUX_SOCKET_HINT = 'This TUI runs inside cmux, so cmux is installed; its socket is most likely refusing OpenRig. In cmux Settings > Automation, select "Automation mode" for Socket Control Mode, then try again. `rig doctor` checks this setting.';

/**
 * The Herdr or Rex markers of the tmux client that was active last: a hint for which one the person is viewing, normally the
 * client whose key started this. tmux only counts keys a client types, so a key sent with `send-keys` or by a
 * control-mode client marks no one, and the client found may belong to a different viewer. A shared TUI runs in the
 * daemon's tmux server, so its own environment never carries the markers; they are on the attached client. Linux only
 * (the client's environment is read from /proc). Undefined when there's no single last-active Herdr or Rex client: no
 * client, more than one active in the same second, a client that can't be read or is in neither, or any failure. The
 * child then keeps today's detection.
 */
export async function viewerTerminalEnv(): Promise<NodeJS.ProcessEnv | undefined> {
  const pane = process.env["TMUX"] && process.env["TMUX_PANE"];
  if (!pane || process.platform !== "linux") return undefined;
  try {
    const listed = (await promisify(execFile)("tmux", ["list-clients", "-t", pane, "-F", "#{client_activity} #{client_pid} #{client_control_mode}"],
      { encoding: "utf8", timeout: 1000 })).stdout;
    const clients = listed.trim().split("\n").flatMap(line => {
      const [activity, pid, control] = line.split(" ");
      return activity && pid && control !== "1" ? [{ activity: Number(activity), pid: Number(pid) }] : [];
    });
    const newest = Math.max(...clients.map(client => client.activity));
    const latest = clients.filter(client => client.activity === newest);
    if (latest.length !== 1) return undefined;
    const env = Object.fromEntries((await readFile(`/proc/${latest[0]!.pid}/environ`, "utf8")).split("\0").flatMap(entry => {
      const at = entry.indexOf("=");
      return at > 0 ? [[entry.slice(0, at), entry.slice(at + 1)]] : [];
    }));
    const core = inHerdrApp(env) || inHerdrCoreOnly(env);
    // A herdr-core client's app home comes from its own HOME when it sets neither HERDR_APP_HOME nor XDG_CONFIG_HOME, and
    // HOME isn't a marker: carry the home it resolved, so the open targets this client's app rather than the TUI's.
    return inHerdr(env) || inRex(env) || core
      ? { ...Object.fromEntries(MARKER_KEYS.flatMap(key => env[key] === undefined ? [] : [[key, env[key]]])), ...(core ? { HERDR_APP_HOME: herdrAppHome(env) } : {}) }
      : undefined;
  } catch { return undefined; }
}

/** The viewer markers the window opener is given, or undefined when this TUI's own environment decides. */
async function viewedFrom(viewer: () => Promise<NodeJS.ProcessEnv | undefined>): Promise<NodeJS.ProcessEnv | undefined> {
  return inHerdr(process.env) || inRex(process.env) || inCmux(process.env) || inHerdrApp(process.env) || inHerdrCoreOnly(process.env) || inOrcaTerminal(process.env)
    ? undefined : await viewer();
}

/**
 * The provider a terminal action uses from this TUI, for its preview and its open alike: Rex or cmux around this TUI;
 * else herdr-app when this TUI runs in a herdr-core terminal with a herdr-app window on this machine, or in a herdr-core
 * terminal with no window here (the daemon places the view in this machine's core, for a herdr-app connected to it).
 * A direct macOS or Linux Orca terminal opens in its own workspace through the CLI.
 * A shared TUI does the same for the herdr-core terminal of the client viewing it. Else Herdr. `--provider herdr-app` opens the view in the herdr-app window you
 * run it in. Inside a herdr-app terminal, plain `rig terminal open <view>` does the same when that window is answering.
 * `--window` always asks for a new desktop window.
 */
export async function windowTarget(viewer: () => Promise<NodeJS.ProcessEnv | undefined> = viewerTerminalEnv): Promise<WindowTarget> {
  if (inRex(process.env)) return { provider: "rex" };
  if (inCmux(process.env)) return { provider: "cmux" };
  if (!inHerdrPane(process.env) && inHerdrApp(process.env)) return herdrAppTarget(process.env);
  if (!inHerdrPane(process.env) && inHerdrCoreOnly(process.env)) return { provider: "herdr-app", appHome: herdrAppHome(process.env), placement: "core" };
  if (!inHerdrPane(process.env) && inOrcaTerminal(process.env)) return { provider: "orca" };
  const viewed = await viewedFrom(viewer);
  if (viewed && inRex(viewed)) return { provider: "rex" };
  if (viewed && !inHerdrPane(viewed) && inHerdrApp(viewed)) return herdrAppTarget(viewed);
  if (viewed && !inHerdrPane(viewed) && inHerdrCoreOnly(viewed)) return { provider: "herdr-app", appHome: herdrAppHome(viewed), placement: "core" };
  return { provider: "herdr" };
}

/** The provider the terminal action will use from this TUI, so a preview's plan matches the open. */
export async function windowProvider(viewer: () => Promise<NodeJS.ProcessEnv | undefined> = viewerTerminalEnv): Promise<WindowTarget["provider"]> {
  return (await windowTarget(viewer)).provider;
}

/** Bind a direct Topology open to a fresh plan; never replace a plan the user already previewed. */
export async function topologyTerminalPlan(client: Pick<DaemonClient, "baseUrl" | "previewOrcaTerminal">, view: string,
  provider: WindowTarget["provider"], expectedPlan?: string): Promise<string | undefined> {
  if (provider !== "orca" || expectedPlan !== undefined || !orcaDaemonMayBeLocal(client.baseUrl)) return expectedPlan;
  const planId = (await client.previewOrcaTerminal(view))?.planId;
  if (typeof planId !== "string" || !planId.trim()) throw new Error("The daemon did not confirm a terminal preview plan for Orca.");
  return planId;
}

/** Reuse the installed CLI, preserving this TUI's daemon. In cmux or Orca, request that provider explicitly instead
 *  of `--window`. An unconfirmed provider open is never retried as a desktop window. */
export async function openTerminalInWindow(view: string, endpoint: string, cliEntry?: string, expectedPlan?: string, onUnavailable?: () => void,
  viewer: () => Promise<NodeJS.ProcessEnv | undefined> = viewerTerminalEnv): Promise<TerminalOpenResult> {
  // Carry the viewer environment only when this TUI has no terminal provider of its own.
  const viewed = await viewedFrom(viewer);
  const base = { ...process.env };
  if (viewed) for (const key of MARKER_KEYS) delete base[key];
  const cmux = inCmux(process.env);
  const target = await windowTarget(viewer);
  if (target.provider === "orca" && !orcaDaemonMayBeLocal(endpoint)) {
    onUnavailable?.(); // Passive recovery: no CLI or other terminal app was launched.
    throw new Error("Orca can only open views from a local OpenRig daemon. Use the preview for manual attach commands.");
  }
  // herdr-app opens in that client's own window, through the daemon: no desktop window, no display needed.
  const placement = target.provider === "herdr-app"
    ? ["--provider", "herdr-app", "--app-home", target.appHome]
    : target.provider === "orca" ? ["--provider", "orca", "--orca-reveal"]
      : cmux ? ["--provider", "cmux"] : ["--window"];
  const args = ["terminal", "open", ...placement, "--json", ...(expectedPlan !== undefined ? ["--expected-plan", expectedPlan] : []), "--", view];
  let stdout: string;
  let executionError: string | undefined;
  try {
    ({ stdout } = await promisify(execFile)(cliEntry ? process.execPath : "rig", cliEntry ? [cliEntry, ...args] : args, {
      cwd: helperCwd(), env: { ...base, ...viewed, OPENRIG_URL: endpoint }, timeout: 180_000, maxBuffer: 1024 * 1024, encoding: "utf8",
    }));
  } catch (error) {
    const failure = error as Error & { stdout?: string };
    if (!failure.stdout?.trim()) throw new Error(`${failure.message}. Inspect any new terminal before retrying; the window outcome is unconfirmed.`);
    executionError = failure.message;
    stdout = failure.stdout;
  }
  let result: TerminalOpenResult & { window?: { app: string; surface: string }; windowAttempted?: boolean };
  try { result = JSON.parse(stdout); }
  catch { throw new Error("The terminal command returned no readable result. Inspect any new terminal before retrying."); }
  if (!result || typeof result !== "object") throw new Error("The terminal command returned no view result. Inspect any new terminal before retrying.");
  if (!Array.isArray(result.opened) || !Array.isArray(result.absent) || !Array.isArray(result.degraded)) {
    throw new Error(result.error ?? "The terminal command returned no view result. Inspect any new terminal before retrying.");
  }
  if (executionError || (!result.opened.length && !(result.ok && result.reusedWorkspace))) {
    // Only a definite pre-launch failure can reveal passive recovery; unknown outcomes stay put.
    if (!result.window && !result.opened.length && ((result.code === "terminal_window_failed" && result.windowAttempted === false)
      || (target.provider === "orca" && result.code === "orca_local_daemon_required"))) onUnavailable?.();
    throw new Error([result.error ?? executionError ?? "No terminals were confirmed open.",
      ...orcaOpenDetails(result),
      ...(cmux && result.code === "cmux_unavailable" ? [CMUX_SOCKET_HINT] : []), ...(result.notes ?? []),
      ...result.absent.map(member => `Absent: ${member.seat} — ${member.reason}`),
      ...result.degraded.map(member => `${member.code === "pane_unconfirmed" ? "Unconfirmed" : "Skipped"}: ${member.seat} — ${member.reason}`),
      ...(result.window ? [`Terminal: ${result.window.app} (${result.window.surface})`] : []),
    ].join("\n"));
  }
  return result;
}
