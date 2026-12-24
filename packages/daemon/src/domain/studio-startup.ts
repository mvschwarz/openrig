import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import net from "node:net";
import { ADDED_STUDIO_APPS, localStudioComposition, localStudioInitialConfig, offerFirstPartyApps, type LocalStudioCompositionOptions } from "./studio-local-composition.js";
import { prepareStudioWorkspace, type StudioWorkspaceExplanation } from "./studio-workspace.js";
import { startStudioRuntime, type StudioRuntime } from "./studio-runtime.js";
import { studioTeamPlan } from "./studio-team-terminal.js";
import { NO_SERVED_ORIGINS, type ServedOrigins } from "./studio-origins.js";
import { studioMovedLine } from "./operator-guidance-notice.js";
import type { AppDeps } from "../server.js";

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
export async function helperPorts(preferred?: number, open: (port: number) => Promise<HeldPort> = holdLoopback,
  pick: () => number = randomStudioPort): Promise<{ ui: number; sdk: number; moved?: number }> {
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
      if (await free(first) && await free(first + 1)) return first;
    }
    throw new Error("Could not allocate Studio's ports");
  };
  try {
    if (preferred !== undefined) {
      if (await free(preferred) && await free(preferred + 1)) return { ui: preferred, sdk: await pair(preferred) };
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
  "uiEntry" | "uiConfigFile" | "uiPort" | "sdkPort" | "sdkRoot" | "appsRoot" | "served"> {
  payload: PackagedStudio;
  coreVersion: string;
  /** The owner's Serve addresses in front of the UI's port, read once that port is chosen. Absent: loopback only. */
  servedOrigins?: (uiPort: number) => Promise<ServedOrigins>;
  /** Where a NEW Studio's writing folder goes (studio/data/writing). Absent: no writing folder is made. */
  writingRoot?: string;
  /** Puts a folder in its own Git repository; injectable for tests. Default: `git init --quiet <folder>`. */
  gitInit?: (folder: string) => Promise<void>;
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

/** Studio doesn't start because the person asked for sign-in in front of it, and this release has no sign-in door: a configured
 *  `studio.environment_file`, or a workspace `studio.json` that names a server hooks module. Studio stays off rather than run
 *  without the admission the person set up; the reason says what to change. */
export class StudioSignInNotIncluded extends Error {
  constructor(message: string, readonly command?: string) { super(message); }
}

/** A configured studio.environment_file asks for a sign-in door in front of this Studio: the refusal, or none when it's unset. */
export function environmentFileRefusal(file: string): StudioSignInNotIncluded | undefined {
  const value = file.trim();
  if (!value) return undefined;
  return new StudioSignInNotIncluded(`studio.environment_file is set (${value}): it asks for a sign-in door in front of this Studio, and this OpenRig release has no sign-in door, so Studio stays off rather than run without it. To run the local Studio on this computer, unset it`, 'rig config set studio.environment_file ""');
}

/** A workspace studio.json that names a server hooks module asks for a sign-in door this release doesn't include: the refusal, or
 *  none when it names none. The SDK would refuse to start without the module; this says why first. */
export function serverHooksRefusal(studioJson: string, serverHooks: unknown): StudioSignInNotIncluded | undefined {
  if (typeof serverHooks !== "string" || !serverHooks.trim()) return undefined;
  return new StudioSignInNotIncluded(`This Studio's studio.json (${studioJson}) names a server hooks module (serverHooks: ${serverHooks}), a sign-in door this OpenRig release doesn't include, so Studio stays off rather than run without it. To run the local Studio on this computer, remove serverHooks from that file`);
}

/** Core's health entry for a ready Studio: `url` is where a person opens it (studioAddress), and `upstream` is the running UI's own
 *  loopback address. Only a ready entry names them, so a starting, failed or stopping one never points at an address that may be gone. */
export function studioReadyEntry(uiUrl: string, launched: { mode: "local"; apps: { version: string | null } }): StudioEntry {
  return { state: "ready", url: studioAddress(uiUrl), upstream: uiUrl, ...launched };
}

export async function startManagedStudio(options: ManagedStudioOptions): Promise<StudioRuntime & { notice?: string; movedFrom?: number; served: ServedOrigins; apps: { version: string | null; root: string | null } }> {
  options.signal?.throwIfAborted();
  const runtimeDir = path.join(options.studioDir, ".runtime/core");
  await fs.mkdir(runtimeDir, { recursive: true });
  const initialConfigFile = path.join(runtimeDir, "initial-studio.json");
  const uiConfigFile = path.join(runtimeDir, "studio-ui.json");
  let preferred: number | undefined;
  try {
    const saved = JSON.parse(await fs.readFile(uiConfigFile, "utf8")) as { port?: unknown };
    if (!Number.isInteger(saved.port) || Number(saved.port) < 1 || Number(saved.port) >= 65535) {
      throw new Error("Saved Studio UI port is not usable; inspect the existing runtime config.");
    }
    preferred = Number(saved.port);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // Keep the browser origin through daemon restarts while its pair is free; a taken pair moves the UI once (helperPorts), and
  // the person is told the new address.
  const ports = await helperPorts(preferred);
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
    // A server hooks module named in studio.json is a sign-in door this release doesn't include: never start this Studio without it.
    const hooksRefusal = serverHooksRefusal(studioJson, config.serverHooks);
    if (hooksRefusal) throw hooksRefusal;
    // First-party apps added since this Studio was created are offered once (studio-local-composition.ts), before the SDK reads the list.
    const offer = await applyFirstPartyApps(options.studioDir, studioJson, config.appsRoot, runtimeDir);
    if (offer.added.length) console.log(`[studio] added ${offer.added.join(", ")} to this Studio's apps (new first-party apps; offered once)`);
    const sdkRoot = await fs.realpath(path.join(options.studioDir, ".studio-release/current/studioSdk"));
    // A read that fails here starts Studio on loopback alone; Core's later check adds the Serve addresses once it can read them.
    const served = options.servedOrigins ? await options.servedOrigins(ports.ui).catch(() => NO_SERVED_ORIGINS) : NO_SERVED_ORIGINS;
    // Herdr in the browser (/team/): the listener Core starts beside the SDK when this computer has Herdr and ttyd.
    const team = await studioTeamPlan({ sdkRoot, studioDir: options.studioDir, environment: options.environment });
    if ("absent" in team) console.info(`[studio] Herdr in the browser: ${team.absent}`);
    const composition = localStudioComposition({ ...options, uiEntry: options.payload.uiEntry, uiConfigFile,
      ...("listener" in team ? { team: team.listener } : {}),
      uiPort: ports.ui, sdkPort: ports.sdk, sdkRoot, appsRoot: config.appsRoot,
      roots: config.roots ?? seedRoots, versioned: await studioVersionedRoots(config.roots ?? seedRoots, options.writingRoot), served });
    await writeStudioUiConfig(uiConfigFile, composition.uiConfig);
    const apps = await launchedApps(config.appsRoot, options.studioDir);
    const runtime = await startStudioRuntime({ ...composition.runtime, signal: options.signal });
    return Object.assign(runtime, { served, apps }, notice ? { notice } : {}, ports.moved !== undefined ? { movedFrom: ports.moved } : {});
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

/** Core's record of the first-party apps it has offered this Studio, beside its other runtime files. */
const FIRST_PARTY_RECORD = "first-party-apps.json";

/** Replace a file whole, so a reader (or a crash) never sees half of it: written beside its real target with the target's own mode,
 *  then renamed onto it. A symlinked file stays a link (the file it points to is replaced), and an owner's 0600 stays 0600. */
async function replaceFile(file: string, text: string): Promise<void> {
  let target = file, mode = 0o644;
  try { target = await fs.realpath(file); mode = (await fs.stat(target)).mode & 0o7777; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const tmp = `${target}.core-${process.pid}.tmp`;
  try {
    await fs.writeFile(tmp, text, { mode });
    await fs.chmod(tmp, mode); // writeFile's mode is masked by the umask
    await fs.rename(tmp, target);
  } catch (error) { await fs.rm(tmp, { force: true }); throw error; }
}

/** Offer this Studio the first-party apps added since it was created, once each (offerFirstPartyApps). studio.json is the person's: only
 *  its apps and profileKeep change, and only when an app is added; the file is replaced whole so a reader never sees half of it. A read
 *  or write that fails leaves the Studio as it was and is said in the log: the apps can be offered on a later start. */
export async function applyFirstPartyApps(studioDir: string, studioJson: string, appsRoot: string, runtimeDir: string): Promise<{ added: string[] }> {
  const recordFile = path.join(runtimeDir, FIRST_PARTY_RECORD);
  try {
    let offered: string[] | null = null;
    try {
      const saved = JSON.parse(await fs.readFile(recordFile, "utf8")) as { offered?: unknown };
      if (Array.isArray(saved.offered)) offered = saved.offered.map(String);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const config = JSON.parse(await fs.readFile(studioJson, "utf8")) as Record<string, unknown>;
    const root = path.isAbsolute(appsRoot) ? appsRoot : path.resolve(studioDir, appsRoot);
    const installed = new Set<string>();
    for (const id of ADDED_STUDIO_APPS) if (await exists(path.join(root, "apps", id, "app.json"))) installed.add(id);
    const next = offerFirstPartyApps(config, offered, (id) => installed.has(id));
    if (next.added.length) await replaceFile(studioJson, JSON.stringify({ ...config, apps: next.apps, profileKeep: next.profileKeep }, null, 2) + "\n");
    if (!isDeepStrictEqual(next.offered, offered)) await replaceFile(recordFile, JSON.stringify({ offered: next.offered }) + "\n");
    return { added: next.added };
  } catch (error) {
    console.warn(`[studio] couldn't offer new first-party apps this time: ${(error as Error).message}`);
    return { added: [] };
  }
}
