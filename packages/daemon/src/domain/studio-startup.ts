import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { localStudioComposition, localStudioInitialConfig, type LocalStudioCompositionOptions } from "./studio-local-composition.js";
import { prepareStudioWorkspace, type StudioWorkspaceExplanation } from "./studio-workspace.js";
import { startStudioRuntime, type StudioRuntime } from "./studio-runtime.js";
import { studioTeamPlan } from "./studio-team-terminal.js";
import { NO_SERVED_ORIGINS, previewOriginPorts, previewSlotPorts, type ServedOrigins } from "./studio-origins.js";
import { studioMovedLine } from "./operator-guidance-notice.js";
import type { AppDeps } from "../server.js";
import { agentPortRefusal, type StudioEnvironment } from "./studio-environment.js";

type StudioEntry = NonNullable<AppDeps["studioEntry"]>;

export interface PackagedStudio {
  sdkRoot: string;
  uiEntry: string;
  releaseDescriptor: string;
}

/** The build places the pinned payload beside daemon assets. No download or user checkout. */
export async function packagedStudio(root: string): Promise<PackagedStudio | null> {
  let text: string;
  try { text = await fs.readFile(path.join(root, "payload.json"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  const payload = JSON.parse(text) as PackagedStudio;
  return {
    sdkRoot: path.resolve(root, payload.sdkRoot), uiEntry: path.resolve(root, payload.uiEntry),
    releaseDescriptor: path.resolve(root, payload.releaseDescriptor),
  };
}

/** When Core runs Studio, the two paths it starts the UI with, for every seat's launch environment: the UI folder (the one holding
 *  server/host.mjs) and its config file. A skill that checks its work with Studio's own rules (the Press's digests) reads these before
 *  scanning the process list, which a sandboxed seat may not see. Empty with Studio off or no packaged Studio. */
export async function studioSeatEnvironment(enabled: boolean, openrigHome: string,
  payloadRoot = fileURLToPath(new URL("../../assets/studio/", import.meta.url)), env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  if (!enabled) return {};
  let payload: PackagedStudio | null;
  try { payload = await packagedStudio(payloadRoot); } catch { return {}; }
  if (!payload) return {};
  const studioDir = env.OPENRIG_STUDIO_DIR || path.join(openrigHome, "studio");
  return { OPENRIG_STUDIO_UI_DIR: path.dirname(path.dirname(payload.uiEntry)), OPENRIG_STUDIO_UI_CONFIG: path.join(studioDir, ".runtime/core/studio-ui.json") };
}

/** What the payload's UI says it can do: `openrig.capabilities` in the package.json nearest its entry. A missing,
 *  unreadable or malformed package.json, or no such field, says nothing, so Core treats the UI as every UI before it. */
export async function studioUiCapabilities(uiEntry: string): Promise<string[]> {
  for (let dir = path.dirname(uiEntry); ; dir = path.dirname(dir)) {
    try {
      const declared = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"))?.openrig?.capabilities;
      return Array.isArray(declared) ? declared.filter(name => typeof name === "string") : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(dir) === dir) return [];
    }
  }
}

/** Replaces the UI's config file whole: written beside it, then renamed over it, so a UI re-reading it never sees half a file. */
export async function writeStudioUiConfig(file: string, config: unknown): Promise<void> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, JSON.stringify(config, null, 2) + "\n");
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

/** Where Studio's ports are chosen: below the machine's ephemeral range (macOS and Windows hand out 49152-65535 by default, Linux
 *  32768-60999), where outgoing connections take their local ports. Studio's SDK runs its children at fixed steps from its port
 *  (the runtime at + 1, its providers and seat terminal from + 2), and on a Mac handing out ephemeral ports in sequence those
 *  steps were taken by connections at start. */
export const STUDIO_PORT_RANGE = { low: 20000, high: 32000 } as const;

/** A loopback port held while Studio's ports are chosen. */
export interface HeldPort { port: number; close(): Promise<void> }
const holdLoopback = (port: number): Promise<HeldPort> => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => resolve({ port: (server.address() as net.AddressInfo).port,
    close: () => new Promise<void>(done => server.close(() => done())) }));
});

/** The children Studio's SDK and UI run after their port: the SDK steps over a port it finds served, so its pair keeps this far
 *  from the UI's, whose children aren't serving yet when the SDK chooses. */
const CHILD_SPAN = 64;
const randomStudioPort = () => STUDIO_PORT_RANGE.low + Math.floor(Math.random() * (STUDIO_PORT_RANGE.high - STUDIO_PORT_RANGE.low - CHILD_SPAN));

// Reserve UI + its Files port together while choosing, and the SDK's port + its runtime port (port + 1), which Studio's SDK
// binds and refuses to start without, each pair in STUDIO_PORT_RANGE. A saved UI port is kept while both ports of its pair are
// free, so the browser's address stays. When either is taken (an install from before this range saved its port where
// outgoing connections take theirs), the UI moves once to a fresh pair and `moved` names the port it left, so the start never
// fails on it. A later bind race is a startup failure, never a probe of somebody else's helper.
// A fixed UI port (an environment file's `port`: a stable, declared endpoint a fixed tunnel or proxy points at) is never moved: taken,
// it throws StudioStaysOff and Studio stays off saying so, where a saved port would move. Only that port is held for the UI (its Files
// child is on a private socket now, not port + 1), and the SDK's pair is chosen away from it.
// An environment file's agent port (`avoid`), which the UI listens on beside its own, is kept out of the ports and children chosen here: a
// pick near it is passed over, and a saved UI port whose children would reach it moves once, as a taken one does.
// `slots`: the environment file's preview slot ports, Studio's own listeners too: no pair takes one, and a saved port whose pair would is
// moved like a taken one. (Its fixed port is never a preview port: readStudioEnvironment refuses that.)
export async function helperPorts(preferred?: number, open: (port: number) => Promise<HeldPort> = holdLoopback,
  pick: () => number = randomStudioPort, fixed?: number, avoid?: number, slots: readonly number[] = []): Promise<{ ui: number; sdk: number; moved?: number }> {
  const clearOfSlots = (port: number): boolean => !slots.includes(port) && !slots.includes(port + 1);
  const held: HeldPort[] = [];
  const listen = async (port: number): Promise<number> => { const at = await open(port); held.push(at); return at.port; };
  const free = async (port: number): Promise<boolean> => {
    try { await listen(port); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error; return false; }
  };
  const pair = async (away?: number): Promise<number> => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const first = pick();
      if (away !== undefined && Math.abs(first - away) < CHILD_SPAN) continue;
      if (avoid !== undefined && Math.abs(first - avoid) < CHILD_SPAN) continue;
      if (!clearOfSlots(first)) continue;
      if (await free(first) && await free(first + 1)) return first;
    }
    throw new Error("Could not allocate Studio's ports");
  };
  try {
    if (fixed !== undefined) {
      if (avoid.includes(fixed)) throw new StudioStaysOff(`Studio's configured port ${fixed} belongs to a preview origin. Choose another Studio port; that origin cannot be reassigned`);
      if (!(await free(fixed))) throw new StudioStaysOff(`Studio's port ${fixed} (the environment file's port) is in use by another program, so Studio stays off. Free that port, or choose another in the environment file`);
      return { ui: fixed, sdk: await pair(fixed) };
    }
    if (preferred !== undefined) {
      const clear = (avoid === undefined || avoid < preferred || avoid >= preferred + CHILD_SPAN) && clearOfSlots(preferred);
      if (clear && await free(preferred) && await free(preferred + 1)) return { ui: preferred, sdk: await pair(preferred) };
      const ui = await pair();
      return { ui, sdk: await pair(ui), moved: preferred };
    }
    const ui = await pair();
    return { ui, sdk: await pair(ui) };
  } finally {
    await Promise.all(held.map(at => at.close()));
  }
}

export interface ManagedStudioOptions extends Omit<LocalStudioCompositionOptions,
  "uiEntry" | "uiConfigFile" | "uiPort" | "sdkPort" | "sdkRoot" | "appsRoot" | "served" | "agentHooksModule"> {
  payload: PackagedStudio;
  coreVersion: string;
  /** The owner's Serve addresses in front of the UI's port, read once that port is chosen. Absent: loopback only. */
  servedOrigins?: (uiPort: number) => Promise<ServedOrigins>;
  /** Where a NEW Studio's writing folder goes (studio/data/writing). Absent: no writing folder is made. */
  writingRoot?: string;
  /** Puts a folder in its own Git repository; injectable for tests. Default: `git init --quiet <folder>`. */
  gitInit?: (folder: string) => Promise<void>;
  /** A checked environment file (studio.environment_file, readStudioEnvironment): an admission door in front of the UI, and the
   *  settings that go with it. Absent: the local Studio, exactly as without one. */
  environmentFile?: StudioEnvironment;
  signal?: AbortSignal;
}

const defaultGitInit = (folder: string) => new Promise<void>((resolve, reject) => {
  execFile("git", ["init", "--quiet", folder], { timeout: 10_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    (error) => (error ? reject(error) : resolve()));
});

const exists = (p: string) => fs.access(p).then(() => true, () => false);

/** A NEW Studio's writing folder (Writing in 0.8.0). Core makes it beside media when no studio.json exists yet, that is when the SDK
 *  is about to create the Studio, and puts it in its own Git repository so each save is a version under the person who made it.
 *  An existing Studio keeps its own roots: nothing is made or added there. Git missing, or an init that fails, leaves the folder
 *  unversioned, and Studio still starts and saves there; the note says why it has no history. A repository is only ever made in
 *  the folder itself, never above it. */
export async function prepareNewStudioWriting(studioDir: string, writingRoot: string, gitInit = defaultGitInit): Promise<{
  created: boolean; versioned: boolean; note?: string;
}> {
  if (await exists(path.join(studioDir, "studio.json"))) return { created: false, versioned: false };
  await fs.mkdir(writingRoot, { recursive: true });
  if (await exists(path.join(writingRoot, ".git"))) return { created: true, versioned: true };
  try { await gitInit(writingRoot); } catch (error) {
    const why = (error as NodeJS.ErrnoException).code === "ENOENT" ? "Git isn't installed" : `git init failed: ${(error as Error).message}`;
    return { created: true, versioned: false, note: `Writing's folder ${writingRoot} keeps no version history (${why}); saving works.` };
  }
  return (await exists(path.join(writingRoot, ".git")))
    ? { created: true, versioned: true }
    : { created: true, versioned: false, note: `Writing's folder ${writingRoot} keeps no version history (git init made no repository there); saving works.` };
}

/** The roots Studio versions: "writing" only while it is the folder Core made for this Studio and that folder holds its own Git
 *  repository. A writing root the person points elsewhere (their own repository, say) is never versioned by Core. */
export async function studioVersionedRoots(roots: Record<string, string> | undefined, writingRoot: string | undefined): Promise<string[]> {
  const at = roots?.writing;
  if (!writingRoot || !at || path.resolve(at) !== path.resolve(writingRoot)) return [];
  return (await exists(path.join(writingRoot, ".git"))) ? ["writing"] : [];
}

/** The workspace could not be prepared; `notice` (what Core already changed), `reason` and `command` are what the person is shown. */
export class StudioWorkspaceNotReady extends Error {
  readonly reason: string;
  readonly command?: string;
  readonly notice?: string;
  constructor(prepared: unknown, explanation: StudioWorkspaceExplanation, notice?: string) {
    super(`Studio workspace is not ready: ${JSON.stringify(prepared)}`);
    this.reason = explanation.reason;
    if (explanation.command) this.command = explanation.command;
    if (notice) this.notice = notice;
  }
}

/** Prepares instance state using the SDK executor, then starts the two owned trees. `notice` says what Core changed to get
 *  there; `served` is the Serve addresses it composed, so Core can tell when the owner's configuration moves on. */
/** The Apps this start launched: its package version, or the selected SDK generation receipt for a distribution without package.json.
 *  Unknown or inconsistent metadata stays unknown; a later link change does not change the captured answer. */
export async function launchedApps(appsRoot: string, workspace?: string): Promise<{ version: string | null; root: string | null }> {
  let root: string | null = null;
  try { root = await fs.realpath(appsRoot); } catch { return { version: null, root: null }; }
  const result = (v: unknown) => ({ version: typeof v === "string" && /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(v) ? v : null, root });
  try { return result(JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"))?.version); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return result(null); }
  // Distributed Apps need not include package.json. The SDK records the exact installed component in the selected generation.
  if (!workspace) return result(null);
  try {
    const state = path.join(workspace, ".studio-release");
    const generation = await fs.realpath(path.join(state, "current"));
    const releases = await fs.realpath(path.join(state, "releases"));
    if (!generation.startsWith(releases + path.sep) || root !== path.join(generation, "studioApps")) return result(null);
    const receipt = JSON.parse(await fs.readFile(path.join(generation, "installed.json"), "utf8"));
    const component = receipt.descriptor?.components?.studioApps, installed = receipt.local?.studioApps;
    if (receipt.schema !== "openrig.installed-release/v0" || component?.name !== "@openrig/studio-apps"
      || installed?.version !== component.version || !/^[a-f0-9]{64}$/.test(component.artifact?.sha256 ?? "")
      || installed?.artifact?.sha256 !== component.artifact.sha256) return result(null);
    return result(installed.version);
  } catch { return result(null); }
}

/** Where a person opens Studio: its UI's loopback page on this computer. */
export function studioAddress(uiUrl: string): string {
  return uiUrl;
}

/** Studio doesn't start because of how admission in front of it is set up: an environment file (studio.environment_file) that
 *  can't be read or fails a check (studio-environment.ts), its fixed port taken, or a workspace `studio.json` that names SDK server
 *  hooks. Studio stays off rather than run without the admission the person set up; the reason says what to change. */
export class StudioStaysOff extends Error {
  constructor(message: string, readonly command?: string) { super(message); }
}

/** A workspace studio.json that names a server hooks module: the refusal, or none. Core's managed Studio takes its server hooks
 *  from the checked environment file (its door, given to the SDK as STUDIO_SERVER_HOOKS and loaded by the UI the same way), so a
 *  studio.json serverHooks is accepted only when it is that same module (`door`, a real path). Any other, or one with no environment
 *  file, was never checked: Studio stays off rather than run an unchecked admission (the SDK reads studio.json's before Core's). */
export async function serverHooksRefusal(studioJson: string, serverHooks: unknown, door?: string): Promise<StudioStaysOff | undefined> {
  // Behind a door, any serverHooks value but the door itself is refused, an empty or false one too: the SDK reads studio.json's
  // serverHooks before Core's STUDIO_SERVER_HOOKS (config?.serverHooks ?? env), so "", false or 0 would put the SDK on local-owner admission.
  if (serverHooks === undefined || serverHooks === null) return undefined;
  if (!door && (typeof serverHooks !== "string" || !serverHooks.trim())) return undefined;
  if (door && typeof serverHooks === "string" && serverHooks.trim()) {
    const named = path.resolve(path.dirname(studioJson), serverHooks.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
    if (await fs.realpath(named).then(real => real === door, () => false)) return undefined;
  }
  return new StudioStaysOff(`This Studio's studio.json (${studioJson}) names a server hooks module (serverHooks: ${serverHooks}) that isn't the door in studio.environment_file, so Studio stays off rather than run an admission Core hasn't checked. Name it as the environment file's door, or remove serverHooks from that file`);
}

/** Core's agent hooks for the SDK (agent-hooks.mjs, beside the UI's host.mjs), for a Studio behind a door with a local socket and an agent
 *  port: the SDK loads them in place of the bare door, and agents on this machine open the apps through them. `none` for any other
 *  Studio (nothing changes); `why` when such a Studio can't have them: its studio.json names serverHooks (the SDK reads those first) or
 *  the file isn't there. Agents then find no apps to open; people are unaffected either way. */
export async function studioAgentHooks(door: StudioEnvironment | undefined, serverHooks: unknown, uiEntry: string,
  present: (file: string) => Promise<boolean> = exists): Promise<{ none: true } | { module: string } | { why: string }> {
  if (!door?.localSocket || door.agentPort === undefined) return { none: true };
  if (typeof serverHooks === "string" && serverHooks.trim()) return { why: "studio.json names serverHooks, which the SDK loads in place of Core's agent hooks" };
  const file = path.join(path.dirname(uiEntry), "agent-hooks.mjs");
  return await present(file) ? { module: file } : { why: `Core's agent hooks (${file}) aren't there` };
}

/** Core's health entry for a ready Studio: `url` is where a person opens it (studioAddress), and `upstream` is the running UI's own
 *  loopback address. Only a ready entry names them, so a starting, failed or stopping one never points at an address that may be gone. */
export function studioReadyEntry(uiUrl: string, launched: { mode: "local" | "door"; apps: { version: string | null } }): StudioEntry {
  return { state: "ready", url: studioAddress(uiUrl), upstream: uiUrl, ...launched };
}

export async function startManagedStudio(options: ManagedStudioOptions): Promise<StudioRuntime & { notice?: string; movedFrom?: number; served: ServedOrigins; apps: { version: string | null; root: string | null }; door: boolean }> {
  options.signal?.throwIfAborted();
  const runtimeDir = path.join(options.studioDir, ".runtime/core");
  await fs.mkdir(runtimeDir, { recursive: true });
  const initialConfigFile = path.join(runtimeDir, "initial-studio.json");
  const uiConfigFile = path.join(runtimeDir, "studio-ui.json");
  let preferred: number | undefined;
  // A port the environment file declares wins (helperPorts' fixed port), so the saved one isn't read: a declared 65535, saved by the
  // last start, would otherwise fail the saved pair's check (its partner port would be 65536) and keep Studio off.
  if (options.environmentFile?.port === undefined) try {
    const saved = JSON.parse(await fs.readFile(uiConfigFile, "utf8")) as { port?: unknown };
    if (!Number.isInteger(saved.port) || Number(saved.port) < 1 || Number(saved.port) > 65535) {
      throw new Error("Saved Studio UI port is not usable; inspect the existing runtime config.");
    }
    // Only a declared port can have saved 65535 (a chosen pair stays clear of the top), and its partner would be 65536: with that
    // declaration gone, it's no saved port, and a new pair is chosen.
    if (Number(saved.port) !== 65535) preferred = Number(saved.port);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // Keep the browser origin through daemon restarts while its pair is free; a taken pair moves the UI once (helperPorts), and
  // the person is told the new address.
  const door = options.environmentFile;
  const ownedPreviewPorts = previewOriginPorts(path.join(options.studioDir, "data", "studio-ui", "preview-origins.json"), true);
  const ports = await helperPorts(preferred, undefined, undefined, door?.port, door?.agentPort, [...ownedPreviewPorts, ...(door?.previews ?? []).map((slot) => slot.port)]);
  // The agent port beside a declared UI port may still be one of the UI's default preview slots, or a port a preview already owns: said
  // here, before anything starts.
  const agentClash = door ? agentPortRefusal(door, { ui: ports.ui, sdk: ports.sdk,
    previews: [...ownedPreviewPorts, ...(door.previews ?? previewSlotPorts(ports.ui).map((port) => ({ port }))).map((s) => s.port)] }) : undefined;
  if (agentClash) throw agentClash;
  const moved = ports.moved !== undefined ? studioMovedLine(`http://127.0.0.1:${ports.ui}`) : undefined;
  if (moved) console.log(`[studio] ${moved} (its saved port ${ports.moved} was in use)`);
  // A new Studio also gets its writing folder among its roots; an existing one keeps the roots it has.
  let seedRoots = options.roots;
  if (options.writingRoot) {
    const writing = await prepareNewStudioWriting(options.studioDir, options.writingRoot, options.gitInit);
    if (writing.created) seedRoots = { ...options.roots, writing: options.writingRoot };
    if (writing.note) console.warn(`[studio] ${writing.note}`);
  }
  // This is only the create seed. The SDK owns studio.json and preserves existing settings/extensions.
  await fs.writeFile(initialConfigFile, JSON.stringify(localStudioInitialConfig(seedRoots)) + "\n");
  const prepared = await prepareStudioWorkspace({
    sdkRoot: options.payload.sdkRoot, workspace: options.studioDir,
    releaseDescriptor: options.payload.releaseDescriptor, initialConfigFile,
    coreVersion: options.coreVersion,
    environment: { ...options.environment, OPENRIG_AUTH_BEARER_TOKEN: undefined, OPENRIG_TERMINAL_BEARER_TOKEN: undefined },
    signal: options.signal,
  });
  // A rollback happened whether or not the preparation after it succeeded; the person is told either way.
  const { rolledBack } = prepared;
  const notice = [rolledBack ? `Rolled Studio back from ${rolledBack.from} to ${rolledBack.to}, the kept release this Core ships.` : undefined, moved]
    .filter(Boolean).join(" ") || undefined;
  if (rolledBack) console.log(`[studio] rolled Studio back from ${rolledBack.from} to ${rolledBack.to}, the kept release this Core ships`);
  if (prepared.outcome !== "done" && prepared.outcome !== "noop") {
    throw new StudioWorkspaceNotReady(prepared, prepared.explanation ?? { reason: "Studio workspace is not ready." }, notice);
  }
  try {
    // Preserve SDK authority and the preflight label; an unmet runtime requirement is advisory, not a refusal.
    const advisory = {
      plan: prepared.plan?.runtime !== undefined ? { runtime: prepared.plan.runtime, explanation: prepared.plan.explanation } : undefined,
      runtime: prepared.runtime, preflightRuntimeAdvisory: prepared.preflightRuntimeAdvisory,
    };
    if (Object.values(advisory).some(value => value !== undefined)) {
      console.info("[studio] runtime advisory", JSON.stringify(advisory));
    }
    options.signal?.throwIfAborted();
    const studioJson = path.join(options.studioDir, "studio.json");
    const config = JSON.parse(await fs.readFile(studioJson, "utf8")) as {
      appsRoot: string; roots?: Record<string, string>; serverHooks?: unknown;
    };
    // A server hooks module named in studio.json that isn't the environment file's door: never start this Studio without it.
    const hooksRefusal = await serverHooksRefusal(studioJson, config.serverHooks, door?.door);
    if (hooksRefusal) throw hooksRefusal;
    const sdkRoot = await fs.realpath(path.join(options.studioDir, ".studio-release/current/studioSdk"));
    // A read that fails here starts Studio on loopback alone; Core's later check adds the Serve addresses once it can read them.
    const served = options.servedOrigins ? await options.servedOrigins(ports.ui).catch(() => NO_SERVED_ORIGINS) : NO_SERVED_ORIGINS;
    // Herdr in the browser (/team/): the listener Core starts beside the SDK when this computer has Herdr and ttyd.
    const team = await studioTeamPlan({ sdkRoot, studioDir: options.studioDir, environment: options.environment });
    if ("absent" in team) console.info(`[studio] Herdr in the browser: ${team.absent}`);
    const agentHooks = await studioAgentHooks(door, config.serverHooks, options.payload.uiEntry);
    const agentHooksModule = "module" in agentHooks ? agentHooks.module : undefined;
    const composition = localStudioComposition({ ...options, uiEntry: options.payload.uiEntry, uiConfigFile,
      ...(agentHooksModule ? { agentHooksModule } : {}),
      ...("listener" in team ? { team: team.listener } : {}),
      uiPort: ports.ui, sdkPort: ports.sdk, sdkRoot, appsRoot: config.appsRoot,
      roots: config.roots ?? seedRoots, versioned: await studioVersionedRoots(config.roots ?? seedRoots, options.writingRoot), served });
    const noAgentApps = "why" in agentHooks ? agentHooks.why
      : agentHooksModule && !("agentAppsSocket" in composition.uiConfig) ? "the agent socket beside the local socket would be longer than a socket path can be" : undefined;
    if (noAgentApps) console.info(`[studio] agents on this machine find no apps to open: ${noAgentApps}`);
    await writeStudioUiConfig(uiConfigFile, composition.uiConfig);
    const apps = await launchedApps(config.appsRoot, options.studioDir);
    const runtime = await startStudioRuntime({ ...composition.runtime, signal: options.signal });
    return Object.assign(runtime, { served, apps, door: !!door }, notice ? { notice } : {}, ports.moved !== undefined ? { movedFrom: ports.moved } : {});
  } catch (error) {
    // Studio's own start failing after a rollback still says Core rolled it back; the error keeps its class and cleanup.
    if (notice && error instanceof Error) Object.assign(error, { notice });
    throw error;
  }
}

/** A rollback stays news until Studio is ready: each entry written meanwhile carries it, and ready shows it, then drops it.
 *  The last failure's reason and command ride each retry's starting entry, so what to do doesn't vanish between tries. */
export function keepStudioNotice() {
  let notice: string | undefined;
  let failure: Pick<StudioEntry, "reason" | "command"> = {};
  return (entry: StudioEntry, from?: unknown): StudioEntry => {
    const carried = (from as { notice?: unknown } | null | undefined)?.notice;
    if (typeof carried === "string" && carried) notice = carried;
    if (entry.state === "failed") failure = { ...(entry.reason ? { reason: entry.reason } : {}), ...(entry.command ? { command: entry.command } : {}) };
    const shown = { ...entry, ...(entry.state === "starting" ? failure : {}), ...(notice ? { notice } : {}) };
    if (entry.state === "ready") { notice = undefined; failure = {}; }
    return shown;
  };
}

/** The UI has its own browser origin; Core's /api routes stay on the backend port. */
export function studioEntryLocation(requestUrl: string, uiUrl: string): string | null {
  const request = new URL(requestUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(request.hostname)) return null;
  const target = new URL(uiUrl);
  target.pathname = request.pathname; target.search = request.search;
  return target.href;
}
