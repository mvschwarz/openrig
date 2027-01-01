import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { arrangeSessions, awaitPendingRenames, dropLeakedHolds, NativeSwitchError, psmuxPaneAddress, releaseHolds, switchHomeNames, type NativeSwitch } from "./psmux-switch.js";
import { mkdir as fsMkdir } from "node:fs/promises";
import { basename as pathBaseName, dirname as pathDirname, join as pathJoin, win32 } from "node:path";
import { promisify } from "node:util";
import { isProcessAlive } from "../domain/crash-cart-probes.js";
import { observeCodexConsoleReader } from "../domain/native-process-lineage.js";
import { readPlatformEnv } from "../domain/platform-env.js";
import { createPrivateTextFileAsync } from "../domain/private-text-file.js";
import { psmuxDataDir } from "../domain/tmux-server-selection.js";
import { bindNativeSessionName, isEncodedNativeSessionName, logicalNameFromNativeBinding, nativeSessionNameMayBeLegacy, resolveNativeSessionName, NATIVE_LOGICAL_SESSION_OPTION } from "../domain/terminal/native-session-name.js";
import { parentSessionEnvKeys } from "../domain/parent-session-env.js";
import { ADD_TYPE_IN_MEMORY_OPTIONS } from "../domain/windows-add-type-temp.js";
import { windowsCmdBridgeInvocation, windowsPosixBridgeInvocation } from "../domain/windows-cmd-bridge.js";
import { windowsPowerShell } from "../domain/windows-executables.js";
import { getOpenRigHome } from "../openrig-compat.js";
import { isTmuxCredentialEnvKey } from "./tmux-credential-env.js";
import { isPsmuxSessionAbsence, isSilentPsmuxAbsence } from "./tmux-diagnostics.js";
import { tmuxFormatLiteral, tmuxSessionNameFormat } from "./tmux-format.js";
import { exactTarget } from "./tmux-server.js";
import {
  classifyWriteError, defaultTmuxFileOps, escapeTmuxCommandSeparator, isNoServerError,
  isTmuxTransportAbsentError, PANE_FORMAT, parseLines, parsePaneLine, shellQuote, TmuxAdapter,
  type ArgvExecFn, type ExecFn, type SessionProbe, type StopPhase, type TmuxFileOps, type TmuxPane, type TmuxResult,
  type TmuxShellCommandOptions,
  type ClosingPane,
} from "./tmux.js";
import { hasOnlyWindowsTerminalResponseDraft, powershellQuote } from "./windows-launch.js";
import { isWindowsPrivateEnvironmentName, psmuxPrivateEnvironmentLine, writeWindowsPrivateConfig, type PrivateConfig } from "./windows-private-config.js";
import { windowsScopedLaunch } from "./windows-scoped-launch.js";

const execFileAsync = promisify(execFile);

/** psmux has no file-valued -e: session values persist through a private config file it sources. */
export interface PsmuxFileOps extends TmuxFileOps {
  privateConfig(content: string): Promise<PrivateConfig>;
}

export function defaultPsmuxFileOps(): PsmuxFileOps {
  const base = defaultTmuxFileOps();
  return {
    ...base,
    privateConfig: writeWindowsPrivateConfig,
    // Staged payloads and launch scripts are readable only by the daemon's user (a Windows ACL, not a POSIX mode).
    writeFile: async (p, content, options) => {
      if (process.platform !== "win32") return base.writeFile(p, content, options);
      await fsMkdir(pathDirname(p), { recursive: true, mode: 0o700 });
      await createPrivateTextFileAsync(p, content);
    },
  };
}

const SCOPED_TARGET = /^psmux:[A-Za-z0-9_-]+:[%$@]\d+$/;
/** Codex 0.177.3 took 28.3 s for 61,283 characters. Allow about four times that per character. */
const CONSOLE_INPUT_MS_PER_CHARACTER = 2;
const UNCONFIRMED_CODEX_READER = "Typed into the Codex pane on the existing Windows path; OpenRig couldn't confirm which process read the input.";
const CONSOLE_INPUT = () => pathJoin(import.meta.dirname, "../../assets/windows-console-input.ps1");
const CONSOLE_INTERRUPT = () => pathJoin(import.meta.dirname, "../../assets/windows-console-interrupt.ps1");

/** This OpenRig home's names for its psmux switch holds. */
const switchHomes = () => switchHomeNames(getOpenRigHome());

// 3 s: about 40 times the slowest whole psmux command measured beside four others (72 ms), and 60 passes of an idle
// psmux server's loop (it waits 50 ms for a request), where a rename psmux answered before making it lands.
const settleRenames = () => new Promise<void>(resolve => setTimeout(resolve, 3000));

/**
 * The native Windows multiplexer (psmux). It speaks tmux's commands, but runs one server per session, so
 * pane (`%N`) and session (`$N`) ids are local to that session: they travel as `psmux:<base64url name>:<id>`,
 * and a command is routed to its server by its first target. Session names that Windows can't use as a
 * server's pipe name are bound to an encoded physical name with a marker option on that session.
 * Launch environments travel in private files (a bootstrap script and a sourced config), never in argv.
 */
export class PsmuxAdapter extends TmuxAdapter {
  private readonly nativeFileOps: PsmuxFileOps;
  private readonly nativeExec?: ArgvExecFn;

  constructor(exec: ExecFn, fileOps: PsmuxFileOps = defaultPsmuxFileOps(), argvExec?: ArgvExecFn, serverArgs: readonly string[] = []) {
    super(exec, fileOps, argvExec, serverArgs);
    this.nativeFileOps = fileOps;
    this.nativeExec = argvExec;
  }

  /** psmux pane ids are scoped to their session, so a listing of every pane is ambiguous. */
  override get supportsPaneProcessBatch(): boolean { return false; }

  override get isNativeWindows(): boolean { return process.platform === "win32"; }

  /** Daemon start, before any switch recovery: drops what a crashed switch left holding a psmux server that ended or
   * was replaced. */
  async dropLeakedSwitchHolds(): Promise<void> {
    const registry = psmuxDataDir(process.env);
    if (registry) await dropLeakedHolds(registry, isProcessAlive, switchHomes());
  }

  /** Before a recovery reads the sessions of the switch whose staging session is `staging`: waits while its holds
   * say a rename may still land. */
  async awaitSwitchRenames(staging: string): Promise<void> {
    const registry = psmuxDataDir(process.env);
    // Without a known data folder the exchange refuses before it holds anything or renames.
    if (registry) await awaitPendingRenames(registry, staging, switchHomes(), settleRenames);
  }

  /** Releases the psmux holds of the switch whose staging session is `staging`, which its recovery settled without
   * the exchange. */
  async releaseSwitchHolds(staging: string) {
    try {
      const registry = psmuxDataDir(process.env);
      if (registry) await releaseHolds(registry, staging, switchHomes());
      return { ok: true as const };
    } catch (error) {
      return { ok: false as const, message: (error as Error).message };
    }
  }

  /** psmux gives each session its own server. Exchange detached sessions, never
   * bare pane numbers (both servers normally call their first pane %1). */
  async arrangeSwitch(pair: NativeSwitch, direction: "commit" | "rollback" | "finish") {
    try {
      const guard = this.deliveryGuard;
      const fresh = this.freshManaged.get(pair.staging);
      if (direction === "commit" && (fresh?.nodeId !== pair.node || fresh.pane !== pair.nextPane))
        throw new Error("The staging pane no longer belongs to this launch.");
      const result = await arrangeSessions(pair, direction, {
        check: (temporary) => {
          if (guard && (!guard.ownsLifecycle(pair.node) || guard.maybeTarget(pair.staging) || guard.maybeTarget(temporary)))
            throw new Error("Missing switch lease or another seat owns a temporary session.");
          guard?.checkInput(pair.node);
        },
        exists: name => this.nativeSessionExists(name),
        env: (name, key) => this.getSessionEnv(name, key),
        run: argv => this.nativeRaw(["tmux", ...argv]),
        address: (name, pane) => this.paneAddress(name, pane),
        // psmux commands run in the daemon's environment, and so find their data folder in it.
        registry: psmuxDataDir(process.env),
        owners: switchHomes(),
        settle: settleRenames,
      });
      if (result.retiring) this.freshManaged.set(pair.staging, { nodeId: pair.node, pane: result.retiring });
      return { ok: true as const, pane: result.current };
    } catch (error) {
      // Only the exchange sends renames; a refusal before it changed nothing.
      return { ok: false as const, message: (error as Error).message, renamed: error instanceof NativeSwitchError && error.renamed };
    }
  }

  private async nativeRaw(argv: string[], env?: Readonly<Record<string, string | undefined>>): Promise<string> {
    if (!this.nativeExec || (env && !this.nativeExec.supportsEnvironment)) throw new Error("Native session-name mapping requires argv transport");
    const targeted = this.serverArgs.length ? [argv[0]!, ...this.serverArgs, ...argv.slice(1)] : argv;
    return env ? this.nativeExec(targeted, { env }) : this.nativeExec(targeted);
  }

  /** Session-name APIs must not parse a logical colon as a window separator. */
  protected override async runNamedSession(argv: string[], name: string, legacy?: string, pane = false, windowIndex?: number): Promise<string> {
    if (!name.includes(":")) return this.run(argv, legacy);
    const flag = argv.indexOf("-t");
    if (flag < 1) throw new Error("Named session command lacks target");
    // Compatibility APIs also accept explicit scoped addresses. Only the
    // actual target operand can select that path, never an option value.
    if (SCOPED_TARGET.test(argv[flag + 1] ?? "")) return this.run(argv, legacy);
    const physical = await this.nativeBoundName(name), selected = [...argv];
    selected[flag + 1] = `=${physical}${pane ? ":" + (windowIndex ?? "") : ""}`;
    return this.nativeRaw(selected);
  }

  private async nativeSessionExists(physical: string): Promise<boolean> {
    try { await this.nativeRaw(["tmux", "has-session", "-t", `=${physical}`]); return true; }
    catch (error) {
      if (isPsmuxSessionAbsence(error)) return false;
      throw error;
    }
  }

  private async nativeLegacyName(logical: string): Promise<boolean> {
    if (!nativeSessionNameMayBeLegacy(logical) || !await this.nativeSessionExists(logical)) return false;
    return !(await this.nativeRaw(["tmux", "show-options", "-qv", "-t", `=${logical}:`, NATIVE_LOGICAL_SESSION_OPTION])).trim();
  }

  private async nativeBoundName(logical: string): Promise<string> {
    return resolveNativeSessionName(logical, {
      exists: name => this.nativeSessionExists(name),
      marker: async name => (await this.nativeRaw(["tmux", "show-options", "-qv", "-t", `=${name}:`, NATIVE_LOGICAL_SESSION_OPTION])).trim(),
    });
  }

  protected override async observedSessionName(physical: string): Promise<string> {
    if (!isEncodedNativeSessionName(physical)) return physical;
    const marker = (await this.nativeRaw(["tmux", "show-options", "-qv", "-t", `=${physical}:`, NATIVE_LOGICAL_SESSION_OPTION])).trim();
    return logicalNameFromNativeBinding(physical, marker) ?? physical;
  }

  private async nativeBoundTarget(target: string): Promise<string> {
    const scoped = /^psmux:([A-Za-z0-9_-]+):([%$@]\d+)$/.exec(target);
    if (scoped) {
      const logical = Buffer.from(scoped[1]!, "base64url").toString("utf8");
      const physical = await this.nativeBoundName(logical);
      return `psmux:${Buffer.from(physical).toString("base64url")}:${scoped[2]}`;
    }
    if (/^[%@$]\d+$/.test(target)) return target;
    const exact = target.startsWith("=") ? "=" : "", body = target.slice(exact.length);
    const separator = body.indexOf(":"), logical = separator < 0 ? body : body.slice(0, separator);
    if (!logical) return target;
    return exact + await this.nativeBoundName(logical) + (separator < 0 ? "" : body.slice(separator));
  }

  /** Bind a mapped session name, map its target to the physical session, and route the command to that
   *  session's server. `scope` routes a buffer command to the server of the pane it serves. */
  protected override async run(argv: string[], legacy?: string, scope?: string, env?: Readonly<Record<string, string | undefined>>): Promise<string> {
    let createdBinding: ReturnType<typeof bindNativeSessionName> | undefined;
    if (argv[1] === "new-session") {
      const nameFlag = argv.indexOf("-s"), logical = argv[nameFlag + 1];
      if (nameFlag > 1 && logical) {
        const binding = bindNativeSessionName(logical);
        if (binding.marker) {
          if (await this.nativeLegacyName(logical) || await this.nativeSessionExists(binding.physical)) throw new Error("duplicate session: mapped native name is already occupied; existing session was not modified");
          const format = argv[argv.indexOf("-F") + 1];
          if (!argv.includes("-P") || !["#{pane_id}", "#{session_id} #{session_created}"].includes(format ?? "")) throw new Error("Mapped session creation requires an explicit creation receipt");
          createdBinding = binding; argv = [...argv]; argv[nameFlag + 1] = binding.physical; legacy = undefined;
        } else {
          const formatted = tmuxSessionNameFormat(logical);
          if (formatted !== logical) { argv = [...argv]; argv[nameFlag + 1] = formatted; legacy = undefined; }
        }
      }
    }
    // Only the command's first target operand can carry routing metadata.
    // Option values, key payloads and child argv are literal user data even
    // when their bytes happen to equal a scoped pane identifier.
    const end = argv.indexOf("--");
    const targetOption = argv[1] === "detach-client" ? "-s" : "-t";
    const targetFlag = argv.findIndex((arg, index) => index > 1 && (end < 0 || index < end) && arg === targetOption);
    const targetIndex = targetFlag < 0 ? -1 : targetFlag + 1;
    if (targetIndex > 0 && argv[targetIndex]) {
      const mapped = await this.nativeBoundTarget(argv[targetIndex]!);
      if (mapped !== argv[targetIndex]) { argv = [...argv]; argv[targetIndex] = mapped; legacy = undefined; }
    }
    if (scope) scope = await this.nativeBoundTarget(scope);
    const scopedArg = targetIndex > 0 && SCOPED_TARGET.test(argv[targetIndex] ?? "") ? argv[targetIndex] : undefined;
    const scoped = scopedArg ?? scope;
    if (scoped) {
      const [, encoded, pane] = scoped.split(":");
      const session = scoped.startsWith("psmux:") ? Buffer.from(encoded!, "base64url").toString("utf8") : scoped;
      // psmux selects the server AND the initial target from the first -t.
      // Some client commands (notably send-keys) consume the later -t and
      // omit it from their control request. Carry the immutable pane/window
      // in the first target too; session-only routing would hit its active pane.
      const target = scopedArg && pane!.startsWith("%") ? `=${session}:.${pane}`
        : scopedArg && pane!.startsWith("@") ? `=${session}:${pane}` : `=${session}`;
      argv = [argv[0]!, "-t", target, ...argv.slice(1).map((a, index) => scopedArg && index + 1 === targetIndex ? pane! : a)];
      legacy = undefined;
    }
    if (createdBinding?.marker) {
      const output = await this.nativeRaw(argv, env), receipt = output.trim();
      const sessionReceipt = /^(\$\d+) (\d+)$/.exec(receipt);
      if (!/^%\d+$/.test(receipt) && !sessionReceipt) throw new Error("Mapped native session creation was not confirmed; session retained");
      const target = `=${createdBinding.physical}:`;
      const condition = sessionReceipt
        ? `#{&&:#{==:#{session_id},${sessionReceipt[1]}},#{==:#{session_created},${sessionReceipt[2]}}}`
        : `#{==:#{pane_id},${receipt}}`;
      const refused = `openrig-name-binding-refused-${randomUUID()}`;
      const bound = await this.nativeRaw(["tmux", "if-shell", "-F", "-t", target, condition,
        `set-option -t ${shellQuote(target)} ${NATIVE_LOGICAL_SESSION_OPTION} ${createdBinding.marker}`, `display-message -p ${refused}`]);
      if (bound.includes(refused)) throw new Error("Mapped native session identity changed before binding; session retained");
      await this.nativeBoundName(createdBinding.logical);
      return output;
    }
    if (env) {
      if (!this.nativeExec?.supportsEnvironment) throw new Error("Native process environment transport unavailable");
      return this.nativeRaw(argv, env);
    }
    return super.run(argv, legacy);
  }

  protected override async resolvedSessionName(name: string): Promise<string> { return this.nativeBoundName(name); }

  protected override runResolved(argv: string[]): Promise<string> { return this.nativeRaw(argv); }

  protected override paneAddress(session: string, pane: string): string {
    return psmuxPaneAddress(session, pane);
  }

  /** psmux's kill-session doesn't end a session named `=name:` (it reports the session still present); `=name` does. */
  protected override sessionStopTarget(name: string): string { return `=${name}`; }

  protected override nativePaneId(pane: string): string {
    return pane.startsWith("psmux:") ? pane.slice(pane.lastIndexOf(":") + 1) : pane;
  }

  override sessionIdAddress(pane: string, sessionId: string): string {
    return pane.startsWith("psmux:") ? `${pane.slice(0, pane.lastIndexOf(":") + 1)}${sessionId}` : sessionId;
  }

  protected override switchClientArgv(client: string, target: string): string[] {
    // Keep the actual routing operand before a literal client name that may
    // itself be "-t". Native routing must not interpret that value as a flag.
    return ["tmux", "switch-client", "-t", target, "-c", client];
  }

  /** The Windows launch boundary: a private bootstrap script carries the selected environment, never argv. */
  protected override async nativeScopedLaunch(shell: string, command: string, selected: Record<string, string | undefined>,
    staged?: (file: string, recoveryEnv?: Record<string, string>) => void): Promise<string[]> {
    const file = this.fileOps.tmpName();
    const key = `OPENRIG_LAUNCH_RECOVERY_${randomUUID().replace(/-/g, "")}`;
    const launch = windowsScopedLaunch(shell, command, selected, file, false, key);
    await this.fileOps.writeFile(file, launch.content, { mode: 0o600, flag: "wx" });
    const recoveryEnv = Object.fromEntries(Object.entries(selected).filter((entry): entry is [string, string] => entry[1] !== undefined));
    if (launch.recovery) recoveryEnv[launch.recovery.key] = launch.recovery.value;
    staged?.(file, recoveryEnv);
    return ["--", ...launch.argv];
  }

  /** These assignments enter the private transport, not literal psmux -e. Identifier names use its versioned
   *  protocol; other representable Windows names use private source-file persistence for later recovery. */
  protected override launchTransportEnv(seatEnv: Record<string, string>, scoped: boolean): [string, string][] {
    return Object.entries(seatEnv).filter(([key]) => !(this.isNativeWindows && scoped) || isWindowsPrivateEnvironmentName(key));
  }

  protected override runEnvironmentCommand(argv: string[], _legacy?: string, _startServer = false, scopedLaunch = false): Promise<string> {
    return this.runStockPrivateEnvironmentCommand(argv, scopedLaunch);
  }

  /** Stock psmux has no file-valued -e. Supply the first child through a private
   * bootstrap, then persist session values through its existing source-file API. */
  private async runStockPrivateEnvironmentCommand(argv: string[], protectedLaunch: boolean): Promise<string> {
    const entries: Record<string, string> = {}, rewritten: string[] = [];
    let command: string[] = [];
    for (let index = 0; index < argv.length; index++) {
      const arg = argv[index]!;
      if (arg === "--") { command = argv.slice(index); break; }
      if (arg !== "-e") { rewritten.push(arg); continue; }
      const assignment = argv[++index] ?? "", separator = assignment.indexOf("=");
      const key = assignment.slice(0, separator), value = assignment.slice(separator + 1);
      if (separator < 1 || !isWindowsPrivateEnvironmentName(key) || value.includes("\0")) throw new Error("Invalid environment assignment");
      entries[key] = value;
    }
    if (!Object.keys(entries).length) return this.run(argv);
    const creating = argv[1] === "new-session";
    const targetIndex = rewritten.indexOf(creating ? "-s" : "-t");
    const target = rewritten[targetIndex + 1];
    if (targetIndex < 0 || !target) throw new Error("Native environment command lacks its exact target");
    let bootstrap: string | undefined;
    if (!protectedLaunch) {
      // A respawn's legacy raw command is the last argument after its options.
      let userCommand = "";
      if (!creating && !command.length) {
        const previous = rewritten.at(-2);
        if (previous !== "-t" && previous !== "-c" && rewritten.length > 2) userCommand = rewritten.pop()!;
      }
      let shell = await this.getDefaultShell();
      if (!shell && (await this.startServer()).ok) shell = await this.getDefaultShell();
      if (!shell) throw new Error("Default shell unavailable for private environment launch");
      if (command.length) throw new Error("Unrecognized native command boundary for private environment launch");
      bootstrap = this.fileOps.tmpName();
      const recoveryKey = `OPENRIG_LAUNCH_RECOVERY_${randomUUID().replace(/-/g, "")}`;
      const launch = windowsScopedLaunch(shell, userCommand, entries, bootstrap, true, recoveryKey);
      await this.fileOps.writeFile(bootstrap, launch.content, { mode: 0o600, flag: "wx" });
      if (launch.recovery) entries[launch.recovery.key] = launch.recovery.value;
      command = ["--", ...launch.argv];
    }
    const config = await this.nativeFileOps.privateConfig(Object.entries(entries).map(([key, value]) => psmuxPrivateEnvironmentLine(key, value)).join(""));
    try {
      // Keep the control client's binary/config/registry selection pinned to
      // the daemon. The private bootstrap separately supplies the child's full
      // selected environment, including its own PATH and home settings.
      const creationEnv = Object.fromEntries(Object.entries(entries).filter(([key]) =>
        !/^(?:PSMUX_.*|TMUX(?:_.*)?|TERM(?:_.*)?|SHELL|PATH|PATHEXT|SYSTEMROOT|WINDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(key)));
      const output = await this.run([...rewritten, ...command], undefined, undefined,
        creating && this.nativeExec?.supportsEnvironment ? creationEnv : undefined);
      const persistArgv = ["tmux", "source-file", "-t", creating ? exactTarget(target) : target, config.path];
      if (creating) await this.runNamedSession(persistArgv, target); else await this.run(persistArgv);
      await config.dispose().catch(() => {});
      return output;
    } catch (error) {
      await this.discardUnstartedScopedBootstrap(bootstrap, error, creating);
      // A command may have launched. Never repeat it or expose values in argv.
      throw error;
    }
  }

  protected override async startServerOnce(): Promise<TmuxResult> {
    if (!this.isNativeWindows) return super.startServerOnce();
    try {
      if (await this.getDefaultShell()) return { ok: true };
      // psmux hides its warm standby unless exit-empty is disabled there.
      // A queued command is routed to that standby before it has a session.
      await this.run(["tmux", "start-server", ";", "set-option", "-g", "exit-empty", "off"]);
      return await this.getDefaultShell()
        ? { ok: true }
        : { ok: false, code: "tmux_unavailable", message: "The native terminal server did not become available." };
    } catch (error) {
      return { ok: false, code: "tmux_unavailable", message: `Terminal server unavailable: ${(error as Error).message}` };
    }
  }

  protected override newProbeSession(name: string, cwd?: string): Promise<string> {
    const argv = ["tmux", "new-session", "-d", "-P", "-F", "#{session_id} #{session_created}", "-s", name];
    if (cwd != null) argv.push("-c", cwd);
    return this.run(argv);
  }

  /** Native session ids are local to one server and are not psmux client selectors. Select its physical
   *  server, check the full create receipt, then kill SELF inside that conditional, as the stop path does. */
  protected override async removeCreatedSession(name: string, created: { id: string; at: string }): Promise<TmuxResult> {
    try {
      const physical = await this.nativeBoundName(name);
      const same = `#{&&:#{==:#{session_name},${tmuxFormatLiteral(physical)}},#{==:#{session_created},${created.at}}}`;
      const out = await this.nativeRaw(["tmux", "-t", "=" + physical, "if-shell", "-F", `#{&&:${same},#{==:#{session_id},${created.id}}}`, "kill-session", "display-message -p kept"]);
      if (out.includes("kept")) return { ok: false, code: "guard_target_changed", message: `its id ${created.id} no longer names it (it may already be gone); nothing was killed.` };
      return { ok: true };
    } catch (err) {
      return classifyWriteError(err);
    }
  }

  protected override newDetachedCommandSession(name: string, command: readonly string[]): Promise<string> {
    const mapped = !!bindNativeSessionName(name).marker;
    // Ordinary native names are already format-escaped; do not reinterpret
    // an escape backslash as a new logical name requiring another binding.
    const argv = ["tmux", "new-session", "-d", "-P", "-F", "#{session_id} #{session_created}",
      "-s", mapped ? name : escapeTmuxCommandSeparator(tmuxSessionNameFormat(name)), "--", ...command.map(escapeTmuxCommandSeparator)];
    return mapped ? this.run(argv) : this.nativeRaw(argv);
  }

  override async listPanes(target: string, allWindows = false, literalSessionName = false, windowIndex?: number): Promise<TmuxPane[]> {
    const namedTarget = target.includes(":") && target.startsWith("=") ? target : `=${target}`;
    const exact = literalSessionName ? `=${target}:${windowIndex ?? ""}` : target.startsWith("psmux:") || /^[%$@]\d+$/.test(target) ? target
      : namedTarget.includes(":") ? namedTarget : `${namedTarget}:`;
    try {
      const format = `#{session_name}|${PANE_FORMAT}`;
      const argv = ["tmux", "list-panes", ...(allWindows ? ["-s"] : []), "-t", exact, "-F", format];
      const output = literalSessionName ? await this.runNamedSession(argv, target, undefined, true, windowIndex) : await this.run(argv);
      const rows = parseLines(output, line => {
        const separator = line.indexOf("|");
        if (separator <= 0) return null;
        const session = line.slice(0, separator);
        const pane = parsePaneLine(line.slice(separator + 1));
        if (!pane || !/^%\d+$/.test(pane.id)) return null;
        // psmux has one server per session: %1 is NOT globally unique.
        // Persist its scope with the immutable pane id, never its mutable index.
        return { pane, session };
      });
      const names = new Map<string, Promise<string>>();
      return await Promise.all(rows.map(async ({ pane, session }) => {
        if (!names.has(session)) names.set(session, this.observedSessionName(session));
        return { ...pane, id: this.paneAddress(await names.get(session)!, pane.id) };
      }));
    } catch (err) {
      if (isNoServerError(err) || isTmuxTransportAbsentError(err)) return [];
      throw err;
    }
  }

  override async probeSession(name: string): Promise<SessionProbe> {
    try { return await super.probeSession(name); }
    catch (error) {
      if (isSilentPsmuxAbsence(error)) return { state: "absent" };
      throw error;
    }
  }

  /** Launch-only repair of a recognised terminal reply, before accepting seat work. */
  async prepareWindowsCodexComposer(target: string): Promise<TmuxResult> {
    if (!this.isNativeWindows) return { ok: true };
    // The terminal's OSC colour replies may arrive after the first ready screen.
    // Stay inside launch's input guard while observing this bounded startup window.
    let responseDraft = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const content = await this.capturePaneScreen(target);
      if (content && hasOnlyWindowsTerminalResponseDraft(content)) { responseDraft = true; break; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!responseDraft) return { ok: true };
    const result = await this.sendKeys(target, ["C-u"]);
    if (!result.ok) return result;
    // ConPTY capture can precede the TUI redraw. Observe one write's result;
    // never repeat the clearing key against a possibly changed user draft.
    for (let attempt = 0; attempt < 10; attempt++) {
      const after = await this.capturePaneScreen(target);
      if (after && !hasOnlyWindowsTerminalResponseDraft(after)) return { ok: true };
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { ok: false, code: "native_composer_unverified", message: "Native startup terminal response removal unverified." };
  }

  private async paneRuntime(target: string): Promise<string> {
    return (await this.getPaneCommand(target) ?? "").replace(/\.exe$/i, "").toLowerCase();
  }

  /** ConPTY removes bracketed-paste delimiters on its pipe. Console input records preserve the delimiters
   *  and raw LF for the receiving editor, so a bracketed paste to anything but PowerShell goes that way. */
  protected override async deliverNativeText(target: string, path: string, bracketed: boolean, beforeWrite: () => void, onDispatch: () => void,
    policy?: { beforePaste: () => Promise<void>; afterPaste: () => Promise<void> }, length = 0): Promise<TmuxResult | null> {
    if (!this.isNativeWindows || !bracketed) return null;
    const windowsCommand = win32.basename(await this.paneRuntime(target));
    // A seat launched as another agent gets main's ordinary paste, without the Codex lookup: a Codex tool or MCP server
    // in its pane isn't its reader, and psmux may show that server's name as the pane's. A terminal or human seat is a
    // person's shell, where Codex may be started by hand. An unset or unreadable runtime is treated as before.
    const runtime = await this.getSessionEnv(target, "OPENRIG_RUNTIME").catch(() => undefined);
    const otherAgent = !!runtime && !["codex", "terminal", "human"].includes(runtime);
    const windowsCodex = otherAgent ? null : await observeCodexConsoleReader({ target, tmux: this });
    // No Codex found isn't a shell found: the lookup also comes back empty when a process can't be read or Codex was
    // started by a bare name. A pane showing Codex then gets main's Codex mode, chosen by its name, with nothing to
    // watch, and the result says so. So does a seat launched as Codex whose pane shows `node`, as Codex's npm wrapper does.
    // Any other pane takes main's path.
    const unconfirmedCodex = !windowsCodex && !otherAgent && (["codex", "codex-code-mode-host"].includes(windowsCommand)
      || (runtime === "codex" && windowsCommand === "node"));
    if (!windowsCodex && !unconfirmedCodex && (!windowsCommand || ["pwsh", "powershell"].includes(windowsCommand))) return null;
    const codexMode = !!windowsCodex || unconfirmedCodex;
    const pid = await this.getPanePid(target);
    // The helper checks that the process it watches started when the Codex found did: Windows reuses PIDs.
    const watchedStart = windowsCodex?.process.startedAt;
    if (!pid || (windowsCodex && (pid !== windowsCodex.panePid || !watchedStart))) throw new Error("Windows pane process unavailable; no payload submitted");
    if (policy) await policy.beforePaste();
    beforeWrite();
    try {
      await execFileAsync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", CONSOLE_INPUT(),
        "-TargetPid", String(pid), ...(windowsCodex && watchedStart ? ["-WatchPid", String(windowsCodex.process.pid), "-WatchStartedAt", watchedStart] : []),
        "-PayloadFile", path,
        "-Mode", codexMode ? "codex" : "bracketed"], { windowsHide: true, timeout: 15000 + (codexMode ? length * CONSOLE_INPUT_MS_PER_CHARACTER : 0) });
    } catch (error) {
      const failure = error as { stderr?: string; code?: number };
      const phase = /failed at (read|compile|attach|open|write|drain|exited);/.exec(String(failure.stderr ?? ""))?.[1];
      const inputIssued = failure.code !== 2;
      return { ok: false, code: "unknown", inputIssued,
        message: `Windows console delivery failed${phase ? ` at ${phase}` : ""}; ${inputIssued ? "payload consumption unverified" : "no payload submitted"}` };
    }
    onDispatch();
    if (policy) await policy.afterPaste();
    return unconfirmedCodex ? { ok: true, warnings: [UNCONFIRMED_CODEX_READER] } : { ok: true };
  }

  /** Launch through a private script the pane's own shell (PowerShell, cmd or a POSIX shell) reads and removes. */
  protected override async sendShellCommandUnchecked(target: string, command: string, beforeInput: (() => void) | undefined,
    options: TmuxShellCommandOptions, observedPane: string): Promise<TmuxResult> {
    const paneShell = pathBaseName(await this.getPaneCommand(observedPane) ?? "").toLowerCase().replace(/\.exe$/, "").replace(/^-/, "");
    const posix = ["bash", "sh", "dash", "zsh", "ksh"].includes(paneShell);
    if (!["pwsh", "powershell", "cmd"].includes(paneShell) && !posix) {
      return { ok: false, code: "unsupported_windows_pane", message: "Native launch requires a PowerShell, cmd or supported POSIX pane shell; no command was typed." };
    }
    const script = this.fileOps.tmpName();
    let invocation: string;
    try {
      invocation = paneShell === "cmd" ? windowsCmdBridgeInvocation(script)
        : posix ? windowsPosixBridgeInvocation(script)
        : `& ([scriptblock]::Create([IO.File]::ReadAllText(${powershellQuote(script)})))`;
    } catch (error) { return { ok: false, code: "unsupported_windows_launch", message: (error as Error).message }; }
    if (Buffer.byteLength(invocation, "utf8") > 512) {
      return { ok: false, code: "launch_path_too_long", message: "Temporary launch-script path exceeds the safe terminal input bound" };
    }
    let created = false;
    try {
      // A bridge runs in a separate PowerShell process. Its default exit code
      // reflects script evaluation, so explicitly return the launch's child status.
      const exit = paneShell === "cmd" || posix ? "if ($?) { exit $LASTEXITCODE }; exit 1\n" : "";
      await this.fileOps.writeFile(script, `Remove-Item -LiteralPath ${powershellQuote(script)}\n${command}\n${exit}`, { mode: 0o600, flag: "wx" });
      created = true;
      // The exact line about to be typed, reported as the base adapter does, so a caller can tell this launch's own echo
      // from a frame the pane kept from before it.
      options.onInvocation?.(invocation);
      const prompt = await this.launchPrompt(observedPane);
      const text = await this.guardedInput(target, (pane, check) => this.sendTextUnchecked(pane, invocation,
        () => { check(); beforeInput?.(); }, paneShell !== "cmd"));
      if (!text.ok) return text;
      // The actual consumer deletes the script. Successful paste alone is not consumption.
      const enter = await (beforeInput
        ? this.guardedInput(target, pane => { beforeInput(); return this.sendKeysUnchecked(pane, ["Enter"]); })
        : this.sendKeys(target, ["Enter"])).catch(classifyWriteError);
      if (!enter.ok) return this.withdrawInvocation(target, observedPane, prompt, invocation, enter, beforeInput);
      created = false;
      this.stagedLaunches.set(target, { path: script, typed: invocation, read: false });
      return enter;
    } catch (error) {
      return classifyWriteError(error);
    } finally {
      if (created) { try { await this.fileOps.unlink(script); } catch { /* preserve original failure */ } }
    }
  }

  /** Codex's composer clear goes through console input: ConPTY does not deliver C-u to it as a key. */
  protected override async sendKeysUnchecked(target: string, keys: string[]): Promise<TmuxResult> {
    if (!this.isNativeWindows || keys.length !== 1 || keys[0] !== "C-u"
      || !["codex", "codex-code-mode-host"].includes(await this.paneRuntime(target))) return super.sendKeysUnchecked(target, keys);
    const pid = await this.getPanePid(target);
    if (!pid) return { ok: false, code: "guard_target_unknown", message: "Native console process unavailable; no key sent." };
    try {
      await execFileAsync(windowsPowerShell(),
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", CONSOLE_INPUT(), "-TargetPid", String(pid), "-Mode", "codex-clear"], { windowsHide: true, timeout: 15000 });
    } catch { return { ok: false, code: "native_key_unverified", message: "Native console key delivery unverified." }; }
    return { ok: true };
  }

  /** psmux doesn't accept `$N` as a selector. Select its server once, check identity inside that connection,
   *  then kill SELF without resolving a name again. Each native session has its own server: no sibling view
   *  can switch. A guarded stop also holds the server it was read from (pid and start time), as the POSIX
   *  path does: a replacement server reuses `$N` ids, so the id alone can name another terminal. */
  protected override async killSessionUnchecked(name: string, beforeEffect?: () => void | Promise<void>, phase?: (value: StopPhase) => void,
    server?: { pid: string; start: string }, onlyPane?: string): Promise<TmuxResult> {
    let sessionName: string;
    let id: string;
    try {
      const scoped = /^psmux:([A-Za-z0-9_-]+):(\$\d+)$/.exec(name);
      sessionName = scoped ? Buffer.from(scoped[1]!, "base64url").toString("utf8") : name.replace(/^=/, "");
      id = scoped?.[2] ?? (await this.runNamedSession(["tmux", "display-message", "-p", "-t", `=${sessionName}:`, "#{session_id}"], sessionName, undefined, true)).trim();
      if (!/^\$\d+$/.test(id)) return { ok: false, code: "guard_target_unknown", message: "Native session identity unavailable; nothing killed." };
    } catch (error) { return classifyWriteError(error); }
    await beforeEffect?.();
    phase?.("kill_attempted");
    try {
      const sameSession = `#{==:#{session_id},${id}}`;
      const sameServer = server ? `#{&&:${sameSession},#{&&:#{==:#{pid},${server.pid}},#{==:#{start_time},${server.start}}}}` : sameSession;
      // As on POSIX, `onlyPane` also holds the session to that sole pane in its only window.
      const condition = onlyPane
        ? `#{&&:${sameServer},#{&&:#{==:#{pane_id},${onlyPane}},#{&&:#{==:#{session_windows},1},#{==:#{window_panes},1}}}}`
        : sameServer;
      const conditional = ["tmux", "if-shell", "-F", condition, "kill-session", "display-message -p kept"];
      const out = sessionName.includes(":")
        ? await this.nativeRaw(["tmux", "-t", "=" + await this.nativeBoundName(sessionName), ...conditional.slice(1)])
        : await this.run(conditional, undefined, sessionName);
      if (out.includes("kept")) return { ok: false, code: "guard_target_changed", message: "Native server identity changed; nothing killed." };
      if ((await this.probeSession(sessionName)).state !== "absent") return { ok: false, code: "kill_unverified", message: "Native session disappearance unverified." };
      this.freshProbes.delete(name); this.freshManaged.delete(name);
      return { ok: true };
    } catch (error) { return classifyWriteError(error); }
  }

  /** Windows has no signals: TERM asks the process tree to close unless `closing` opts into Ctrl+Break, KILL forces it. */
  override async signalPid(pid: number, signal: "TERM" | "HUP" | "KILL", closing?: ClosingPane): Promise<TmuxResult> {
    if (!this.isNativeWindows) return super.signalPid(pid, signal);
    if (!Number.isInteger(pid) || pid <= 1) return { ok: false, code: "invalid_pid", message: `Refusing to signal pid ${pid}.` };
    if (signal === "TERM" && closing) {
      if (!Number.isInteger(closing.panePid) || closing.panePid <= 1) {
        return { ok: false, code: "invalid_pid", message: `Refusing to signal pid ${pid} in pane pid ${closing.panePid}.` };
      }
      const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'\ntry {\n${ADD_TYPE_IN_MEMORY_OPTIONS}\n`
        + `& ${powershellQuote(CONSOLE_INTERRUPT())} -AddTypeArgs $openrigAddTypeArgs -PanePid ${closing.panePid} -TargetPid ${pid} -CallerPid ${process.pid} `
        + `-PaneStartedAt ${powershellQuote(closing.paneStartedAt)} -TargetStartedAt ${powershellQuote(closing.targetStartedAt)}\nexit $LASTEXITCODE\n`
        // The helper reports its own failures, so this one means it never ran, e.g. a policy blocks scripts.
        + "} catch { [Console]::Error.WriteLine('Windows console interrupt refused: its helper did not start.'); exit 2 }";
      try {
        await execFileAsync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, timeout: 15000 });
        return { ok: true };
      } catch (err) {
        const failure = err as { code?: number | string; syscall?: string; stderr?: string };
        // Exit 2 means the helper refused before sending.
        return failure.code === 2 || failure.syscall?.startsWith("spawn")
          ? { ok: false, code: "console_interrupt_refused", message: failure.stderr?.trim() || "Console interrupt refused." }
          : { ok: false, code: "signal_unknown", message: "Ctrl+Break delivery was not confirmed." };
      }
    }
    try {
      await this.exec(`taskkill /PID ${pid} /T${signal === "KILL" ? " /F" : ""}`);
      return { ok: true };
    } catch (err) {
      return classifyWriteError(err);
    }
  }

  /** A launch metadata read. Callers must never put credential values in terminal input. Windows names are
   *  case-insensitive, and psmux prints a value's own CR. */
  override async getSessionEnv(session: string, key: string): Promise<string | undefined> {
    if (!isWindowsPrivateEnvironmentName(key)) throw new Error("Invalid session environment key.");
    const target = exactTarget(session);
    try {
      const delimiter = key.startsWith("-") ? ["--"] : [];
      const output = await this.runNamedSession(["tmux", "show-environment", "-t", target, ...delimiter, key], session,
        `tmux show-environment -t ${shellQuote(target)} ${delimiter.length ? "-- " : ""}${shellQuote(key)}`);
      // The protocol adds one LF; a preceding CR belongs to the value.
      const body = output.endsWith("\n") ? output.slice(0, -1) : output;
      if (body.includes("\n")) {
        // Older psmux ignores the selector and returns the whole environment.
        // A missing-key query must prove selector support before interpreting
        // a multiline response as one value. Never log either response.
        const probe = `OPENRIG_SELECTOR_PROBE_${randomUUID().replace(/-/g, "")}`;
        let selective = false;
        try { await this.runNamedSession(["tmux", "show-environment", "-t", target, probe], session); }
        catch (error) { selective = error instanceof Error && error.message.includes(`unknown variable: ${probe}`); }
        if (!selective) throw new Error("Native environment selectors are not qualified");
      }
      if (body.startsWith("-") && readPlatformEnv({ [body.slice(1)]: "removed" }, key, "win32") !== undefined) return undefined;
      const separator = body.indexOf("=");
      const selected = separator < 0 ? undefined : readPlatformEnv({ [body.slice(0, separator)]: body.slice(separator + 1) }, key, "win32");
      if (selected === undefined) throw new Error("Unexpected session environment response");
      return selected;
    } catch (error) {
      if (error instanceof Error && error.message.includes(`unknown variable: ${key}`)) return undefined;
      throw new Error("Cannot read the session's launch environment.");
    }
  }

  /** Set one variable for later panes through a private config file; never value argv. */
  override async setSessionEnv(session: string, key: string, value: string): Promise<void> {
    if (!isWindowsPrivateEnvironmentName(key)) throw new Error("Invalid session environment key.");
    const config = await this.nativeFileOps.privateConfig(psmuxPrivateEnvironmentLine(key, value));
    // Keep the file after any uncertain call; never fall back to value argv.
    await this.runNamedSession(["tmux", "source-file", "-t", exactTarget(session), config.path], session);
    await config.dispose().catch(() => { console.warn(`Native environment config cleanup failed: ${config.path}`); });
  }

  override async unsetSessionEnv(session: string, key: string, opts?: { beforeWrite?: () => void }): Promise<void> {
    if (!isWindowsPrivateEnvironmentName(key)) throw new Error("Invalid session environment key.");
    const target = exactTarget(session);
    const parents = parentSessionEnvKeys(await this.globalEnvironment()).filter(name => process.platform === "win32" ? name.toUpperCase() === key.toUpperCase() : name === key);
    // A member's permission-policy override is identity, not ordinary configuration - it must never fall back to
    // a value seeded on the server globally.
    const flag = isTmuxCredentialEnvKey(key) || key === "OPENRIG_PERMISSION_POLICY" || parents.length ? "-r" : "-u";
    opts?.beforeWrite?.();
    for (const name of new Set([key, ...parents])) {
      const delimiter = name.startsWith("-") ? ["--"] : [];
      await this.runNamedSession(["tmux", "set-environment", "-t", target, flag, ...delimiter, name], session,
        `tmux set-environment -t ${shellQuote(target)} ${flag} ${delimiter.length ? "-- " : ""}${shellQuote(name)}`);
    }
  }

  /** A multiline native listing is ambiguous, so presence is read with exact selectors. */
  override async hasSessionEnv(sessionName: string, varName: string): Promise<boolean | null> {
    try { return ((await this.getSessionEnv(sessionName, varName)) ?? "").trim().length > 0; }
    catch { return null; }
  }

  override async hasSessionEnvBatch(sessionName: string, varNames: readonly string[]): Promise<Record<string, boolean | null>> {
    return Object.fromEntries(await Promise.all([...new Set(varNames)].map(async name => [name, await this.hasSessionEnv(sessionName, name)] as const)));
  }

  /** psmux server scope is selected by its owning session target; each session has a separate server.
   *  Call only for a freshly created target. */
  async setNativeServerOption(sessionName: string, option: string, value: string): Promise<TmuxResult> {
    const exact = exactTarget(sessionName);
    try {
      await this.runNamedSession(["tmux", "set-option", "-s", "-t", exact, option, value], sessionName,
        `tmux set-option -s -t ${shellQuote(exact)} ${shellQuote(option)} ${shellQuote(value)}`, true);
      return { ok: true };
    } catch (err) { return classifyWriteError(err); }
  }

  /** Cross-session listings expose duplicate local `%N` ids: callers read each pane. */
  override async readAllPaneProcesses(): Promise<null> { return null; }
}
