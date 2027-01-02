import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { configFileStamp } from "./config-file-stamp.js";
import type { StudioRuntimeOptions } from "./studio-runtime.js";
import type { StudioTeamListener } from "./studio-team-terminal.js";
import { funnelsReaching, previewSlotPorts, type ServedOrigins } from "./studio-origins.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { localSocketPath, type StudioEnvironment } from "./studio-environment.js";

export interface LocalStudioCompositionOptions {
  uiEntry: string;
  uiConfigFile: string;
  /** The UI's Files child uses uiPort + 1; keep that port separate from SDK/Core. */
  uiPort: number;
  sdkPort: number;
  sdkRoot: string;
  appsRoot: string;
  studioDir: string;
  daemonUrl: string;
  workspaceName: string;
  ownerName: string;
  /** The person's configured time zone (ui.timezone, studioOwnerTimeZone), written as owner.timeZone. Absent: none is written, and
   *  Studio and the Press use the machine's clock. */
  ownerTimeZone?: string;
  lead?: string;
  customer?: string;
  /** The press.enabled setting, read at every Studio start. false: the UI config says pressDuties: false. */
  pressEnabled?: boolean;
  roots: Record<string, string>;
  /** Root ids whose saves Studio keeps as Git versions (studio-host --versioned): only the writing folder Core made and put in
   *  Git (studioVersionedRoots). Absent or empty: no versioned roots. */
  versioned?: string[];
  /** The folders the person's teams work in (teamFolderRoots), as Files roots. Never saved in studio.json. */
  teamRoots?: readonly TeamFolder[];
  bearerToken: string | null;
  terminalBearerToken: string | null;
  /** The key this daemon carries an agent's drive, focus and annotations to Studio with (rig studio drive|focus|annotate): made once per
   *  daemon process, kept in memory, given only to the UI process. Absent: Studio takes no agent's request. */
  daemonKey?: string;
  /** The owner's Tailscale Serve addresses in front of the UI (studio-origins.ts); none when absent. */
  served?: ServedOrigins;
  environment: NodeJS.ProcessEnv;
  /** The vendored openrig-core plugin folder (<OpenRig home>/plugins/openrig-core), the copy Claude seats load: Studio's host runs
   *  bundled skills' scripts from it (the Press duties' digests). Absent: not vendored, and the children aren't told one. */
  corePluginDir?: string;
  /** Herdr in the browser (studio-team-terminal.ts studioTeamPlan): the team listener Core starts, when this computer has one. */
  team?: StudioTeamListener;
  signIn: {
    home: string;
    box: string; // Instance identifier, not a filesystem path.
    agentHome: string;
    codexHome: string;
    claudeConfigDir: string;
    /** "default" when the seats run Claude with its default home (no CLAUDE_CONFIG_DIR); unset when they set claudeConfigDir. */
    claudeAgentsEnv?: "default";
    tmuxSocket: string;
    tmuxTmpDir?: string;
    /** Absolute paths of the CLIs used by this instance's agents, never empty: Sign in does not search PATH, and an absent
     *  CLI at an absolute path turns off only its own sign-in. */
    claude: string;
    codex: string;
    /** Names (never values) of the provider credentials Core passes to seats; Accounts shows those providers signed in. */
    agentEnvTokens?: string[];
    gh: string;
    vercel: string;
    /** The folders those CLIs read (studio-signin-folders.ts), where Studio's GitHub and Vercel sign-in log in. */
    ghConfigDir: string;
    vercelDir: string;
  };
  onError: (error: Error) => void;
  /** A checked environment file (studio-environment.ts): its door goes to both the UI (studio-ui.json `door`) and the SDK
   *  (STUDIO_SERVER_HOOKS), and its settings into the UI's config. Absent: both are exactly the local Studio's. */
  environmentFile?: StudioEnvironment;
  /** Core's agent hooks for the SDK (the UI's server/agent-hooks.mjs), when Core may give them: the file is there and the workspace
   *  studio.json names no serverHooks of its own (the SDK reads studio.json's first). With an environment file that has a localSocket and
   *  an agentPort, the SDK gets these hooks instead of the bare door: the door decides every person's request as before, and an agent's
   *  app requests come from the UI over a socket beside the local socket (studioAgentApps). Absent: the SDK gets the door, as before. */
  agentHooksModule?: string;
}

/** The agent socket's file name, beside the local socket; another when the local socket already has that name. */
export const AGENT_APPS_SOCKET_NAME = "apps-agent.sock";
/** Where an agent's app requests reach the SDK (agent-hooks.mjs): a socket in the local socket's own folder, under a name that is never the
 *  local socket's or Files' (files.sock). Undefined when that path doesn't fit a socket (localSocketPath: at most 103 bytes). */
export function agentAppsSocket(localSocket: string): string | undefined {
  const name = path.basename(localSocket) === AGENT_APPS_SOCKET_NAME ? "apps-agent-2.sock" : AGENT_APPS_SOCKET_NAME;
  const at = path.join(path.dirname(localSocket), name);
  return localSocketPath(at) ?? undefined;
}
/** The SDK's agent hooks and their socket, when this Studio serves its apps to agents: an environment file (a door) with a localSocket and
 *  an agentPort, Core's agent hooks module, and a socket path that fits. Otherwise undefined, and the SDK gets the bare door. */
export function studioAgentApps(env: StudioEnvironment | undefined, hooks: string | undefined): { hooks: string; socket: string } | undefined {
  if (!env?.door || !env.localSocket || env.agentPort === undefined || !hooks) return undefined;
  const socket = agentAppsSocket(env.localSocket);
  return socket ? { hooks, socket } : undefined;
}

/** Shipped apps need the catalog's explicit keep selection as well as SDK activation. This is a new Studio's
 *  configuration only: an existing Studio keeps its own app list. */
export function localStudioInitialConfig(roots: Record<string, string>) {
  // A new Studio lists Files, Writing ("content", with its writing folder from Core: studio-startup.ts) and Terminal. It also
  // enables "accounts", an app with no page of its own whose required calls make the Studio SDK start the Sign-ins and 1Password
  // providers for Studio's own Sign-ins page. It's a shipped app the profile doesn't keep, so Studio's catalog doesn't list it.
  const kept = ["files", "content", "terminal"];
  return { apps: [...kept, "accounts"], profileKeep: kept, roots, chatSeats: [] };
}

/** A folder one of the person's teams works in, and that team's name. */
export interface TeamFolder { folder: string; team: string }

/** Studio's Files roots: the configured ones, then the folders the person's teams work in, each named after the folder ("bakery");
 *  a name already taken is the folder's and its team's ("bakery · starter"), then numbered. A folder a configured root already opens
 *  adds nothing. The owner's home folder is never added by itself: only the team folders and what was configured. */
export function studioFilesRoots(configured: Record<string, string>, teamRoots: readonly TeamFolder[] = []): Record<string, string> {
  const roots: Record<string, string> = { ...configured };
  const opened = (folder: string) => Object.values(configured).some(base => folder === base || folder.startsWith(base.endsWith(path.sep) ? base : base + path.sep));
  for (const { folder, team } of teamRoots) {
    if (opened(folder)) continue;
    const base = path.basename(folder) || folder;
    // A name of digits only would be listed before the configured roots (JavaScript orders integer keys first), and Studio's Press
    // folder follows the first root: it takes its team's name too.
    let name = Object.hasOwn(roots, base) || /^\d+$/.test(base) ? `${base} · ${team}` : base;
    for (let n = 2; Object.hasOwn(roots, name); n++) name = `${base} · ${team} ${n}`;
    roots[name] = folder;
  }
  return roots;
}

/** The UI config keys a UI re-reads from its file while it runs, by the capability that declares it. */
const UI_RELOADED_KEYS: Record<string, readonly string[]> = {
  "config-reload:lead": ["lead", "customer", "owner", "humanPrincipals"],
  "config-reload:roots": ["roots"],
};

/** How a running UI takes a change to its config file. No change needs nothing. A UI that declares `config-reload:lead`
 *  takes a change limited to the keys it re-reads in place; any other change, or a UI without it, restarts. Values are
 *  compared parsed, so key order and whitespace don't count. */
export function studioUiConfigChange(previous: Record<string, unknown>, next: Record<string, unknown>,
  capabilities: readonly string[]): "none" | "reload" | "restart" {
  const changed = Object.keys({ ...previous, ...next }).filter(key => !isDeepStrictEqual(previous[key], next[key]));
  if (!changed.length) return "none";
  const reloaded = new Set(capabilities.flatMap(capability => Object.hasOwn(UI_RELOADED_KEYS, capability) ? UI_RELOADED_KEYS[capability]! : []));
  return changed.every(key => reloaded.has(key)) ? "reload" : "restart";
}

/** The owner block Studio's UI reads: the person's name and, when known, their time zone (an IANA name). Studio's day labels and
 *  Press windows, and the digests skill's reminders, follow owner.timeZone; with none they use the machine's clock. The start and
 *  the identity refresh both build it here, so a refresh never drops the zone. */
export function studioOwner(name: string, timeZone?: string): { name: string; timeZone?: string } {
  return { name, ...(timeZone ? { timeZone } : {}) };
}

/** ok with a zone: the person configured one. ok without: none is configured, so none is written. Not ok: the settings can't be read. */
export type OwnerTimeZone = { ok: true; zone?: string } | { ok: false; reason: string };
/** The last answer the settings gave, by the config file's stamp and the environment value. Only a read that worked is kept. */
let ownerTimeZoneRead: { key: string; result: OwnerTimeZone } | undefined;
/** The failure last reported, so each one is reported once while it lasts. */
let ownerTimeZoneReported: string | undefined;

/** Studio's owner.timeZone: ui.timezone when the person configured it, in the environment or config.json, as the settings resolver
 *  gives it (an invalid environment value is reported by the resolver and falls back to a valid config.json value). The setting's
 *  built-in default isn't the person's choice, so it gives no zone: an unset machine keeps its own clock, as before. Settings that
 *  can't be read give no answer, never a guess, and the caller keeps what it has: a malformed or unreadable config.json, or one whose
 *  folder can't be searched (only a missing file is unset). A read that failed is tried again on the next call; the failure is
 *  reported once while it lasts. A read that worked is kept until config.json's stamp (size, time and content: configFileStamp) or
 *  the environment value changes, so the identity refresh every few seconds doesn't repeat the resolver's report of an invalid value. */
export function studioOwnerTimeZone(store: Pick<SettingsStore, "resolveOne" | "configPath"> = new SettingsStore()): OwnerTimeZone {
  const unread = (error: unknown): OwnerTimeZone => {
    const reason = error instanceof Error ? error.message : String(error);
    if (ownerTimeZoneReported !== reason) {
      console.warn(`[studio] the time zone for Studio's owner couldn't be read (${reason}); Studio keeps the zone it already has, if any`);
      ownerTimeZoneReported = reason;
    }
    return { ok: false, reason };
  };
  let key: string;
  try { key = JSON.stringify([store.configPath, configFileStamp(store.configPath), process.env.OPENRIG_UI_TIMEZONE ?? null]); }
  catch (error) { return unread(error); }
  if (ownerTimeZoneRead?.key === key) return ownerTimeZoneRead.result;
  try {
    const { value, source } = store.resolveOne("ui.timezone");
    const result: OwnerTimeZone = (source === "env" || source === "file") && typeof value === "string" && value ? { ok: true, zone: value } : { ok: true };
    ownerTimeZoneRead = { key, result };
    ownerTimeZoneReported = undefined;
    return result;
  } catch (error) {
    return unread(error);
  }
}

/** The UI config keys an environment file adds: its door, then each setting it names (host.mjs loadConfig reads each).
 *  Behind a door the shell Terminal is always off: the SDK serves it there only through a terminal socket, which Core doesn't run, so
 *  it would be listed and answer 503. noShell lists no Terminal and says plainly that a shell isn't available on this machine. */
export function environmentFileUiConfig(env: StudioEnvironment): Record<string, unknown> {
  return {
    door: env.door,
    ...(env.account ? { account: env.account } : {}),
    ...(env.machinePage ? { machinePage: env.machinePage } : {}),
    ...(env.network !== undefined ? { network: env.network } : {}),
    ...(env.signOut ? { signOut: env.signOut } : {}),
    ...(env.invite ? { invite: env.invite } : {}),
    ...(env.doorTimeoutMs !== undefined ? { doorTimeoutMs: env.doorTimeoutMs } : {}),
    ...(env.pressDuties !== undefined ? { pressDuties: env.pressDuties } : {}),
    ...(env.localSocket ? { localSocket: env.localSocket } : {}),
    ...(env.agentPort !== undefined ? { agentPort: env.agentPort } : {}),
    noShell: true,
  };
}

/** Builds instance configuration; it neither writes files nor changes an account or provider. */
export function localStudioComposition(options: LocalStudioCompositionOptions) {
  const uiUrl = `http://127.0.0.1:${options.uiPort}`;
  // Every address a browser reaches the UI at: the owner's Serve addresses, then the two loopback ones. One list, written
  // once: the UI checks a request's Host and Origin against it, and the SDK checks the UI's proxied writes and sockets
  // against it, so the two can't disagree about an address. There's no LAN address between them: the shared UI listens
  // on 127.0.0.1 only, so nothing on the LAN reaches it. When the UI can bind a LAN address, Core reads that bind and
  // lists it after Serve.
  const served = options.served ?? { origins: [], publicOrigins: [] };
  const loopback = [uiUrl, `http://localhost:${options.uiPort}`];
  // Without a door nothing in front of this Studio asks who a request comes from, and a door doesn't change this rule: a Funnel
  // address, which is the public internet, is never one the UI or the SDK takes, for the UI or for a preview slot. publicOrigins still names them,
  // for diagnosis.
  const admitted = (s: { origins: string[]; publicOrigins: string[] }) => s.origins.filter((origin) => !s.publicOrigins.includes(origin));
  // An environment file's own https origins (the addresses its door admits people at) come after Serve's; none without one.
  const doorOrigins = options.environmentFile?.origins ?? [];
  const origins = [...new Set([...admitted(served), ...doorOrigins, ...loopback])];
  const originList = origins.join(",");
  const loopbackList = loopback.join(",");
  const sdkUrl = `http://127.0.0.1:${options.sdkPort}`;
  // The SDK's own listener. Its loopback admission takes a loopback Host with no Origin as the owner, and a TCP forward lets an
  // internet visitor write that Host. So a funnel that may reach the SDK's port where Tailscale's marker can't be relied on closes
  // the SDK (STUDIO_FUNNEL_EXPOSED), as Studio closes itself.
  const sdkFunnels = funnelsReaching(served.funnel, options.sdkPort);
  const agentApps = studioAgentApps(options.environmentFile, options.agentHooksModule);
  const sdkExposed = sdkFunnels.length ? `Tailscale Funnel forwards ${sdkFunnels.map((p) => `${p.origin || "an address it can't read"} (${
    p.target === null ? "to a target Core can't read" : p.handler === "tcp" ? "a TCP forward" : "a Tailscale too old to mark it, or of unknown version"
  })`).join(", ")} to this Studio's SDK, and this Studio has no sign-in` : "";
  const uiConfig = {
    // The local owner's desk.
    port: options.uiPort, frontDoor: "desk", daemon: options.daemonUrl,
    bearerEnv: "OPENRIG_AUTH_BEARER_TOKEN", terminalBearerEnv: "OPENRIG_TERMINAL_BEARER_TOKEN",
    terminalWs: true, workspace: options.workspaceName, owner: studioOwner(options.ownerName, options.ownerTimeZone),
    ...(options.lead ? { lead: options.lead } : {}), ...(options.customer ? { customer: options.customer } : {}),
    agentRigs: "all", writes: true, appsRoot: options.appsRoot,
    ...(options.pressEnabled === false ? { pressDuties: false } : {}),
    roots: studioFilesRoots(options.roots, options.teamRoots),
    ...(options.versioned?.length ? { versioned: options.versioned } : {}),
    studioDir: options.studioDir, sdkRuntime: sdkUrl,
    // The UI reads these at start, so a change restarts it (studioUiConfigChange). publicOrigins: the funneled ones the owner set
    // up; they aren't in origins.
    origins, publicOrigins: served.publicOrigins,
    // What's funneled on this machine and how (studio-origins.ts FunnelFacts), only when something is: where Tailscale's Funnel
    // marker can't be relied on (a TCP forward, a tailscaled before 1.72 or of unknown version).
    ...(served.funnel ? { funnel: served.funnel } : {}),
    // Studio UI's preview slots: each slot's loopback origin first, then the owner's Serve address for it (never a funneled one). `origin` stays for a Studio UI that reads only that one (before previews.slots[].origins).
    // An environment file's previews names the slot ports itself; without one, Core places them beside the UI port.
    // A slot the environment file gives an https origin (a door's own name for it) opens there first.
    previews: (() => {
      const seeds = options.environmentFile?.previews ?? previewSlotPorts(options.uiPort).map((port) => ({ port }));
      const face = ({ port, origin }: { port: number; origin?: string }) => {
        const local = `http://127.0.0.1:${port}`;
        const all = [...(origin ? [origin] : []), local, ...admitted(served.slots?.[port] ?? { origins: [], publicOrigins: [] })];
        return { port, origin: all[0]!, origins: [...new Set(all)].slice(0, 4) };
      };
      const routes = Object.keys(served.slots ?? {}).map(Number).filter(port => !seeds.some(s => s.port === port)).map(port => face({ port }));
      return { slots: seeds.map(face), ...(routes.length ? { routes } : {}) };
    })(),
    // An environment file's door (a server hooks module the UI loads, as the SDK does, for every request and upgrade) and the
    // settings that go with it, as the UI reads them. Only with a file: without one, the UI's config is the local Studio's, key for key.
    ...(options.environmentFile ? environmentFileUiConfig(options.environmentFile) : {}),
    // Where the UI sends an agent's app requests (host.mjs agentAppsSocketOf), only when the SDK gets Core's agent hooks.
    ...(agentApps ? { agentAppsSocket: agentApps.socket } : {}),
  };
  // The UI's Files place reads files; the shipped SDK Files app supplies editing.
  const sdkConfig = { ...localStudioInitialConfig(options.roots), appsRoot: options.appsRoot, port: options.sdkPort };
  const runtime: StudioRuntimeOptions = {
    uiEntry: options.uiEntry, uiConfig: options.uiConfigFile, uiPort: options.uiPort,
    sdkEntry: path.join(options.sdkRoot, "tools/studio.mjs"), sdkPort: options.sdkPort,
    studioDir: options.studioDir,
    environment: { ...options.environment, OPENRIG_URL: options.daemonUrl, OPENRIG_CORE_PLUGIN_DIR: options.corePluginDir }, onError: options.onError,
    ...(options.team ? { team: options.team } : {}),
    uiEnvironment: {
      STUDIO_PROFILE: "", STUDIO_LOCAL_OWNER: undefined,
      OPENRIG_AUTH_BEARER_TOKEN: options.bearerToken ?? undefined,
      OPENRIG_TERMINAL_BEARER_TOKEN: options.terminalBearerToken ?? undefined,
      OPENRIG_STUDIO_DAEMON_KEY: options.daemonKey ?? undefined,
    },
    sdkEnvironment: {
      OPENRIG_AUTH_BEARER_TOKEN: undefined, OPENRIG_TERMINAL_BEARER_TOKEN: undefined, OPENRIG_STUDIO_DAEMON_KEY: undefined,
      STUDIO_PROFILE: "", STUDIO_LOCAL_OWNER: "1",
      // The apps' marks (annotations) are kept in a file in Studio's own data, so a person's and an agent's marks survive a restart;
      // without it the SDK keeps them in memory and its panel says they aren't saved. An operator who already names a file in Core's
      // environment keeps it (an upgrade never moves their marks out of sight).
      OPENRIG_STUDIO_ANNOTATIONS: options.environment.OPENRIG_STUDIO_ANNOTATIONS || path.join(options.studioDir, "data", "annotations.json"),
      // The hosts provider (Connections, live state) needs to know which daemon is this box's own.
      STUDIO_HOSTS_DAEMON: options.daemonUrl,
      // STUDIO_ALLOWED_ORIGINS, the SDK's own check on writes and sockets through the UI's proxy, gets the whole list.
      // SIGNIN_ORIGINS (the Apps' sign-in providers; the SDK ignores it on its loopback default) keeps the two loopback
      // origins: with STUDIO_LOCAL_OWNER=1 the Apps take only loopback there, and any other origin stops their sign-in and
      // hosts providers.
      STUDIO_ALLOWED_ORIGINS: originList, SIGNIN_ORIGINS: loopbackList,
      // The owner's tailnet Serve addresses, for the Apps' Origin checks on writes from a page opened by that name (local owner
      // only). Never a funneled one: the Apps can't tell Serve from Funnel by the URL, and a Funnel
      // name is the public internet. Always set, empty without Serve, so a stale value in Core's environment never reaches them.
      // An environment file's origins are added: the UI's door admits every request at them before it forwards an Apps write.
      STUDIO_LOCAL_SERVE_ORIGINS: [...new Set([...served.origins.filter((origin) => !served.publicOrigins.includes(origin) && !loopback.includes(origin)), ...doorOrigins])].join(","),
      // Why the SDK is closed to everyone, or empty when it isn't. Always set, so a stale value in Core's environment never reaches it.
      STUDIO_FUNNEL_EXPOSED: sdkExposed,
      // Herdr in the browser: the SDK serves /team/ from the team listener Core starts (studio-runtime.ts), when this computer has
      // Herdr and ttyd. Always set, empty without one, so the SDK's /team/ then says it isn't configured.
      STUDIO_TEAM_SOCKET: options.team?.socket ?? "",
      // An environment file's door is the SDK's server hooks module too (contract/server-hooks.md): one module admits every request
      // and upgrade on both the UI and the SDK. Only with a file; without one the SDK keeps its loopback gate, as before. When this
      // Studio serves its apps to agents, the SDK's hooks are Core's agent hooks, which load that same door (OPENRIG_STUDIO_DOOR) for
      // every person's request and add the agent socket (OPENRIG_STUDIO_AGENT_APPS_SOCKET) that only the UI sends on.
      ...(options.environmentFile ? { STUDIO_SERVER_HOOKS: agentApps ? agentApps.hooks : options.environmentFile.door } : {}),
      ...(agentApps ? { OPENRIG_STUDIO_DOOR: options.environmentFile!.door, OPENRIG_STUDIO_AGENT_APPS_SOCKET: agentApps.socket } : {}),
      SIGNIN_HOME: options.signIn.home, SIGNIN_MACHINE: options.signIn.box,
      SIGNIN_AGENT_HOME: options.signIn.agentHome, SIGNIN_CODEX_HOME: options.signIn.codexHome,
      SIGNIN_CLAUDE_CONFIG_DIR: options.signIn.claudeConfigDir, SIGNIN_TMUX_SOCKET: options.signIn.tmuxSocket,
      // How the seats run Claude: with CLAUDE_CONFIG_DIR set to that folder (unset here), or with Claude's default home
      // ("default", and the folder is then <agent home>/.claude). Sign-in must log Claude in the same way the seats run it.
      SIGNIN_CLAUDE_AGENTS_ENV: options.signIn.claudeAgentsEnv,
      ...(options.signIn.tmuxTmpDir !== undefined ? { TMUX_TMPDIR: options.signIn.tmuxTmpDir } : {}),
      SIGNIN_CLAUDE: options.signIn.claude, SIGNIN_CODEX: options.signIn.codex,
      // Always set, so a stale value in Core's own environment never reaches the SDK.
      SIGNIN_AGENT_ENV_TOKENS: (options.signIn.agentEnvTokens ?? []).join(","),
      SIGNIN_GH: options.signIn.gh, SIGNIN_GH_CONFIG_DIR: options.signIn.ghConfigDir,
      SIGNIN_VERCEL: options.signIn.vercel, SIGNIN_VERCEL_DIR: options.signIn.vercelDir,
      // Tailscale sign-in stays off unless the owner turns it on: SIGNIN_TAILSCALE (the CLI's path) and
      // SIGNIN_TAILSCALE_SINGLE_TENANT=1 in Core's own environment reach the SDK unchanged. Single-tenant is the owner's
      // statement that this machine is theirs alone; a tailscale CLI on the machine doesn't establish it.
    },
  };
  return { uiConfig, sdkConfig, runtime };
}
