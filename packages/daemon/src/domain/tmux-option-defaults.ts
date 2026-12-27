import { execFile } from "node:child_process";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { runAsyncSite } from "./sync-site-wrap.js";

export interface TmuxOptionDefaultsDeps {
  tmuxAdapter: TmuxAdapter;
  /**
   * OPR.0.4.6.02 S1 — reads the daemon's tmux option defaults at APPLY time.
   * Resolved fresh per call (from the SettingsStore in startup) so an
   * operator's `terminal.status_bar` flip applies to FUTURE launches only.
   * Defaults to `statusBar: false` (bar hidden) when omitted.
   */
  readTmuxOptionDefaults?: () => { statusBar: boolean };
  /**
   * OPR.0.4.6.02 S1 — platform selector for the server-scope `copy-command`
   * table. Defaults to `process.platform`; injectable for the scope tests.
   */
  platform?: NodeJS.Platform;
  /**
   * OPR.0.4.6.02 S1 — asynchronous `command -v <bin>` probe for the linux
   * copy-command fallback chain. Defaults to a bounded asynchronous shell probe; injectable
   * for deterministic tests.
   */
  hasCommand?: (bin: string) => boolean | Promise<boolean>;
}

/**
 * OPR.0.4.6.02 S1 — applies the daemon's tmux option defaults to a
 * FRESHLY-CREATED session. Shared by `NodeLauncher` (the launch path) and
 * `SuccessorSessionLauncher` (the fresh seat-handover successor path) so
 * every fresh operator/agent seat gets consistent mouse/status/clipboard
 * defaults (orch C1 scope ruling: fold fresh successors in via ONE helper).
 *
 * Scope discipline (guard b2): SESSION-scope options (`mouse`, `status`) are
 * applied ONLY to the just-created session name passed in — never a
 * pre-existing/discovered session — so the never-retro-flip rail (BR-1)
 * holds and a `terminal.status_bar` flip affects future launches only.
 * POSIX SERVER-scope options (`set-clipboard`, `copy-command`) are asserted ONCE
 * per daemon lifetime via the shared memo on this single instance; a daemon
 * RESTART re-asserts (a fresh applier). Callers MUST only invoke this after
 * a successful `createSession` on a freshly-created session. Native psmux has
 * one server per session: clipboard is applied to that exact fresh target,
 * never through the unscoped POSIX server API or its once-per-daemon memo.
 */
export class TmuxOptionDefaultsApplier {
  private tmuxAdapter: TmuxAdapter;
  private readTmuxOptionDefaults: () => { statusBar: boolean };
  private platform: NodeJS.Platform;
  private hasCommand: (bin: string) => boolean | Promise<boolean>;
  private serverDefaultsAsserted = false;

  constructor(deps: TmuxOptionDefaultsDeps) {
    this.tmuxAdapter = deps.tmuxAdapter;
    this.readTmuxOptionDefaults = deps.readTmuxOptionDefaults ?? (() => ({ statusBar: false }));
    this.platform = deps.platform ?? process.platform;
    this.hasCommand = deps.hasCommand ?? defaultHasCommand;
  }

  /**
   * Apply the option defaults to a JUST-CREATED session. `mouse` is always
   * on; the inner status bar follows the `terminal.status_bar` config key
   * (default off), read at apply time so a flip applies to FUTURE launches
   * only (this touches only `sessionName`). Then assert the server-scope
   * defaults once per daemon lifetime.
   *
   * Returns the list of non-fatal warnings (empty when all sets succeed) so
   * the caller can fold them into its own launch-warning channel. NEVER
   * throws for an option-set failure — a seat without mouse-scroll is
   * degraded, not dead (and a handover successor must not be handover-fatal
   * over a cosmetic option).
   */
  async applyToFreshSession(sessionName: string): Promise<string[]> {
    const { session, server } = await this.applyToFreshSessionByScope(sessionName);
    return [...session, ...server];
  }

  /**
   * #4372: the same apply, with its warnings split by what they are about: `session` for the options set on
   * `sessionName` alone, `server` for the server-scope defaults, which outlive that session. A launch that then
   * removes the session keeps the `server` ones: the memo means a later launch won't report them again.
   */
  async applyToFreshSessionByScope(sessionName: string): Promise<{ session: string[]; server: string[] }> {
    const warnings: string[] = [];

    const mouse = await this.tmuxAdapter.setSessionOption(sessionName, "mouse", "on");
    if (!mouse.ok) {
      warnings.push(`tmux "mouse" option not set for ${sessionName}: ${mouse.message}`);
    }

    let statusBar = false;
    try {
      statusBar = this.readTmuxOptionDefaults().statusBar === true;
    } catch {
      statusBar = false;
    }
    const status = await this.tmuxAdapter.setSessionOption(sessionName, "status", statusBar ? "on" : "off");
    if (!status.ok) {
      warnings.push(`tmux "status" option not set for ${sessionName}: ${status.message}`);
    }

    // Session scope: a global `detach-on-destroy off` must not retarget this seat's views.
    const detach = await this.tmuxAdapter.setSessionOption(sessionName, "detach-on-destroy", "on");
    if (!detach.ok) {
      warnings.push(`tmux "detach-on-destroy" option not set for ${sessionName}: ${detach.message}`);
    }

    if (this.platform === "win32") {
      // Set through `sessionName` on every launch (no memo), so a later launch reports it again: session scope.
      const clip = await this.tmuxAdapter.setNativeServerOption!(sessionName, "set-clipboard", "on");
      if (!clip.ok) warnings.push(`psmux "set-clipboard" server option not set for ${sessionName}: ${clip.message}`);
      return { session: warnings, server: [] };
    }
    const server: string[] = [];
    await this.ensureServerDefaults(server);
    return { session: warnings, server };
  }

  /**
   * Assert the SERVER-scope tmux defaults (`set-clipboard on`, `focus-events on` and
   * the per-platform `copy-command`) on the daemon's OWN tmux server, ONCE per
   * daemon lifetime. Written only through `setServerOption` (`set-option
   * -s`) — never a `-t` session target (guard b2 scope contract).
   *
   * Per-process memoization means a daemon RESTART re-asserts these (a fresh
   * applier instance): an operator's manual `copy-command` / `set-clipboard`
   * override does NOT survive a daemon restart — the named off-switch
   * follow-up is the customization path. Re-running is harmless (idempotent
   * set of the same values); the memo is an optimization, not a correctness
   * gate.
   */
  private async ensureServerDefaults(warnings: string[]): Promise<void> {
    if (this.serverDefaultsAsserted) return;
    // Set first so concurrent applies don't double-assert; either way the
    // sets are idempotent.
    this.serverDefaultsAsserted = true;

    const clip = await this.tmuxAdapter.setServerOption("set-clipboard", "on");
    if (!clip.ok) {
      warnings.push(`tmux "set-clipboard" server option not set: ${clip.message}`);
    }

    // A terminal's focus reaches tmux: under tmux's own `latest` rule the window follows the client that gains focus (a Herdr tile
    // clicked), and under terminal.sizing "lease" a focused tile takes a held Studio fit back (TerminalSessionBroker takesSize).
    const focus = await this.tmuxAdapter.setServerOption("focus-events", "on");
    if (!focus.ok) {
      warnings.push(`tmux "focus-events" server option not set: ${focus.message}`);
    }

    let copyCommand: string | null;
    try {
      copyCommand = await resolveCopyCommand(this.platform, this.hasCommand);
    } catch {
      this.serverDefaultsAsserted = false;
      warnings.push("Clipboard lookup interrupted (250 ms limit); copy-command left unchanged (OSC 52 if unset). Will retry on the next fresh session.");
      return;
    }
    if (copyCommand !== null) {
      const cc = await this.tmuxAdapter.setServerOption("copy-command", copyCommand);
      if (!cc.ok) {
        warnings.push(`tmux "copy-command" server option not set: ${cc.message}`);
      }
    }
  }
}

/**
 * OPR.0.4.6.02 S1 — the per-platform tmux `copy-command` table (arch rail
 * b). Ref: the tmux "Clipboard" wiki — `copy-command` is the shell command
 * tmux pipes a copy-mode selection into to reach the system clipboard.
 *  - darwin → `pbcopy`
 *  - linux  → `wl-copy` if present, else `xclip -selection clipboard -i`,
 *             else UNSET (null) — fall back to `set-clipboard on` OSC 52.
 *  - other  → UNSET (null).
 * Pure: platform + a `command -v` probe in, the command string (or null)
 * out. One table, no side effects — the applier decides whether to write.
 */
export async function resolveCopyCommand(
  platform: NodeJS.Platform,
  hasCommand: (bin: string) => boolean | Promise<boolean>,
): Promise<string | null> {
  if (platform === "darwin") return "pbcopy";
  if (platform === "linux") {
    if (await hasCommand("wl-copy")) return "wl-copy";
    if (await hasCommand("xclip")) return "xclip -selection clipboard -i";
    return null;
  }
  return null;
}

/**
 * OPR.0.4.6.02 S1 — default `command -v <bin>` probe (POSIX shell builtin).
 * Returns true when the binary resolves on PATH. A killed probe rejects so
 * the applier can warn and retry; other failures read as absent.
 */
async function defaultHasCommand(bin: string): Promise<boolean> {
  try {
    return await runAsyncSite("tmux_options.command_v", () => new Promise<boolean>((resolve, reject) => {
      execFile("/bin/sh", ["-c", 'command -v "$1"', "--", bin], {
        timeout: 250, killSignal: "SIGKILL", maxBuffer: 1024,
      }, error => error?.killed ? reject(error) : resolve(!error));
    }));
  } catch (error) {
    if ((error as { killed?: boolean } | null)?.killed) throw error;
    return false;
  }
}
