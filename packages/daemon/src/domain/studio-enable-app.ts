// Turn on an app the Studio already ships but has off (a release links Observatory, Herdr and others, and a Studio keeps them off until
// someone turns one on; install-app refuses them, because their shared vendor folders and providers live outside the app folder).
// A shipped app is on when studio.json lists it in `apps` (the SDK enables it) AND in `profileKeep` (Studio's Apps lists it; the host's
// registeredApps leaves out a shipped app the profile doesn't keep). Turning one on adds it to both, with the Studio stopped, and starts
// the Studio again: an app that brings a provider (Observatory does) can't be activated in a running SDK ("New provider is not registered
// as an extension"), and its page 404s until the Studio starts again (a lane probe on SDK 0.9.0-pre.6). Core's own disable of an
// extension stops and starts the Studio the same way; index.ts runs this behind that same repair queue.
// "Ships" is what the installed release links: .studio-release/current/studioApps/apps/<folder>/app.json, by its id.
import fs from "node:fs";
import path from "node:path";

/** summary: the app's own one line from its manifest (the words live with the app), when it has one. */
export type ShippedApp = { id: string; name: string; on: boolean; summary?: string };
export type StudioAppEnable = { id: string; name: string; state: "active" | "failed" | "pending"; error?: string; missing?: string[]; already?: true; url?: string };

/** The release ships the app's manifest but not its page: nothing was changed (a Studio start would leave it out). */
export class StudioAppIncomplete extends Error {
  constructor(message: string) { super(message); this.name = "StudioAppIncomplete"; }
}
/** A turn-on needs a Studio restart this platform can't do safely: nothing was changed. */
export class StudioRestartUnsupported extends Error {
  constructor(message: string) { super(message); this.name = "StudioRestartUnsupported"; }
}

/** Why a turn-on can't restart Studio on `platform`, or null. On Windows a Studio helper's shutdown can't be confirmed
 *  (studio-runtime.ts stop()), so a restart could leave Studio stopped and the app off: refused before anything stops. */
export function restartRefusal(platform: NodeJS.Platform, name: string): string | null {
  return platform === "win32" ? `Turning ${name} on needs Studio to restart, which OpenRig can't do safely on Windows yet. Nothing was changed.` : null;
}

/** Refuse a shipped app whose page isn't in the installed release, by Studio's own rule (compose-rail): an app with a surface url needs
 *  no file; any other needs its surface entry, joined to its folder, to exist. Otherwise a Studio start would leave it out of the rail
 *  (or fail on it) and report it active anyway. */
export function checkShippedAppPage(workspace: string, id: string): void {
  const dir = path.join(workspace, ".studio-release", "current", "studioApps", "apps");
  for (const folder of fs.readdirSync(dir)) {
    const appDir = path.join(dir, folder), manifest = readJson(path.join(appDir, "app.json"));
    if (manifest?.id !== id) continue;
    if (typeof manifest?.surface?.url === "string" && manifest.surface.url) return;
    const entry = manifest?.surface?.entry, name = typeof manifest.name === "string" && manifest.name ? manifest.name : id;
    if (typeof entry !== "string" || !entry || !fs.statSync(path.join(appDir, entry), { throwIfNoEntry: false })?.isFile())
      throw new StudioAppIncomplete(`${name} can't be turned on here: its page isn't in this Studio's release. Nothing was changed.`);
    return;
  }
}

/** How long a turn-on waits, once it has said so, before Studio stops: the Studio host fans the event out to open pages in batches (its
 *  live hub's BATCH_MS, 500 ms), and every page needs it before the host goes. */
export const TURN_ON_NOTICE_MS = 1_000;
/** Say on Core's event stream that Studio is about to restart to add `app`, then wait TURN_ON_NOTICE_MS. Every open Studio page hears it
 *  through the host's live stream, so the restart reads "Studio is restarting to add Observatory" on any page, not "isn't answering".
 *  An event that can't be recorded never stops the turn-on. */
export async function announceTurningOn(app: ShippedApp, emit: (event: { type: "studio.app_turning_on"; id: string; name: string }) => unknown,
  sleep: (ms: number) => Promise<unknown>): Promise<void> {
  try { emit({ type: "studio.app_turning_on", id: app.id, name: app.name }); } catch { /* the pages say only that Studio isn't answering */ }
  await sleep(TURN_ON_NOTICE_MS);
}

/** The release doesn't ship an app by that id: nothing was changed. */
export class StudioAppNotShipped extends Error {
  constructor(message: string) { super(message); this.name = "StudioAppNotShipped"; }
}

/** Shipped apps Studio uses for its own pages and never lists in Apps: "accounts" makes the SDK start the Sign-ins and 1Password providers
 *  for Studio's own Sign-ins page (studio-local-composition.ts localStudioInitialConfig enables it and keeps it out of profileKeep). Never
 *  offered to turn on: keeping it would list it in Apps. */
const STUDIO_OWN_APPS = new Set(["accounts"]);
const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const list = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** Every app the installed release ships, by id, each on (in both apps and profileKeep) or off; null for a Studio with no installed release. */
export function shippedStudioApps(workspace: string): ShippedApp[] | null {
  const dir = path.join(workspace, ".studio-release", "current", "studioApps", "apps");
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  const config = readJson(path.join(workspace, "studio.json"));
  const apps = new Set(list(config?.apps)), kept = new Set(list(config?.profileKeep));
  const out: ShippedApp[] = [];
  for (const folder of fs.readdirSync(dir).sort()) {
    const manifest = readJson(path.join(dir, folder, "app.json"));
    if (!manifest || typeof manifest.id !== "string" || !manifest.id || STUDIO_OWN_APPS.has(manifest.id)) continue;
    const summary = typeof manifest.summary === "string" ? manifest.summary.trim() : "";
    out.push({ id: manifest.id, name: typeof manifest.name === "string" && manifest.name ? manifest.name : manifest.id, on: apps.has(manifest.id) && kept.has(manifest.id), ...(summary ? { summary } : {}) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** The shipped app `id` (its name, and whether it's on already). Throws when there's no installed release, or StudioAppNotShipped. */
export function shippedStudioApp(workspace: string, id: string): ShippedApp {
  const shipped = shippedStudioApps(workspace);
  if (!shipped) throw new Error("This Studio has no installed release, so it ships no apps to turn on.");
  const app = shipped.find((a) => a.id === id);
  if (!app) throw new StudioAppNotShipped(`This Studio doesn't ship an app called ${id}. It ships: ${shipped.map((a) => a.id).join(", ")}.`);
  return app;
}

/** studio.json as the settings object a turn-on can change (apps and profileKeep lists, where present), or an Error in plain words. Read
 *  before the Studio is stopped, so a file that can't be changed never costs a restart. */
export function readStudioConfig(workspace: string): Record<string, unknown> {
  let config: unknown;
  try { config = JSON.parse(fs.readFileSync(path.join(workspace, "studio.json"), "utf8")); }
  catch { throw new Error("studio.json couldn't be read as settings, so nothing was changed."); }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("studio.json isn't a settings object, so nothing was changed.");
  for (const key of ["apps", "profileKeep"]) {
    const list = (config as Record<string, unknown>)[key];
    if (key in config && !Array.isArray(list)) throw new Error(`studio.json's ${key} isn't a list, so nothing was changed.`);
    // An apps entry that isn't a string crashes the Studio's next start (the SDK makes a folder path of each one), so it's refused here,
    // before anything stops (CodeRabbit round 2 on #5681). Only that: an empty string starts (reported as an app with no app.json), and the
    // SDK never reads profileKeep (Studio's host keeps its strings), so neither is refused, and both stay as they are.
    if (key === "apps" && Array.isArray(list) && list.some((x) => typeof x !== "string")) throw new Error("studio.json's apps has an entry that isn't a string, so nothing was changed.");
  }
  return config as Record<string, unknown>;
}
/** Every check a turn-on makes before it's queued, in the order a person meets them: the app's page is in the release, studio.json is
 *  settings a turn-on can change, and this platform can restart Studio safely. Throws the refusal in plain words; nothing is changed
 *  (CodeRabbit round 2 on #5681: a malformed studio.json was refused only after a page's ask had been answered "restarting"). */
export function checkTurnOn(workspace: string, id: string, name: string, platform: NodeJS.Platform = process.platform): void {
  checkShippedAppPage(workspace, id);
  readStudioConfig(workspace);
  const refusal = restartRefusal(platform, name);
  if (refusal) throw new StudioRestartUnsupported(refusal);
}
/** The report on a turn-on while the Studio runs: Core's known failure wins, before the runtime is asked and again after (a Studio helper
 *  that exits while the report is polled sets the entry to failed: CodeRabbit round 2 on #5681), in curated words. */
export async function reportWhileStudioRuns<R extends { state: string }>(entry: () => { state?: string; reason?: string } | undefined, poll: () => Promise<R>):
  Promise<R | { state: "failed"; error: string } | { state: "pending" }> {
  const failed = () => { const e = entry(); return e?.state === "failed" ? { state: "failed" as const, error: e.reason ?? "Studio couldn't start; the OpenRig daemon's log says why." } : null; };
  const before = failed(); if (before) return before;
  if (entry()?.state !== "ready") return { state: "pending" };
  const r = await poll();
  return failed() ?? r;
}
/** Add `id` to studio.json's apps and profileKeep, each only where it's missing; every other key, and the order of both lists, as they
 *  were. The file is replaced whole (written beside its real target with its mode, then renamed onto it), so a reader never sees half of
 *  it, a symlinked file stays a link, and an owner's 0600 stays 0600. Call it with the Studio stopped: the SDK reads apps at its start.
 *  -> whether anything changed. */
export function turnOnInStudioConfig(workspace: string, id: string): boolean {
  const file = path.join(workspace, "studio.json"), config = readStudioConfig(workspace);
  const apps = (config.apps ?? []) as unknown[], kept = (config.profileKeep ?? []) as unknown[];
  if (apps.includes(id) && kept.includes(id)) return false;
  const next = { ...config, apps: apps.includes(id) ? apps : [...apps, id], profileKeep: kept.includes(id) ? kept : [...kept, id] };
  const target = fs.realpathSync(file), mode = fs.statSync(target).mode & 0o7777, tmp = `${target}.core-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode });
    fs.chmodSync(tmp, mode);   // writeFileSync's mode is masked by the umask
    fs.renameSync(tmp, target);
  } catch (error) { fs.rmSync(tmp, { force: true }); throw error; }
  return true;
}
