// Add an app to a running Studio: the Studio's own SDK installer does the work, and the Studio picks the app up without a restart.
// The installer (studioSdk/tools/install-app.mjs, shipped in the Studio's release) holds every check: the manifest, the entry
// file, vendored files, the provider's routes and imports, the roots and binaries the app needs. Core never copies those checks;
// it runs the installer with the Studio folder named explicitly (an SDK before the folder flag defaulted to the working directory
// and wrote into the release), as the Studio's own user. The installer enables the app and writes a new registration marker; the
// SDK runtime activates that marker within about a second and reports the outcome for it in .runtime/extensions-status.json.
// That report, not the copy, is what this answers: active, failed (with the runtime's reason), or pending if it hasn't reported yet.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { restartRefusal } from "./studio-enable-app.js";

export type StudioAppInstall = {
  id: string;
  name: string;
  state: "active" | "failed" | "pending";
  error?: string;
  missing?: string[];
  output: string;
};

/** The installer refused the app: its own words, verbatim. Nothing was added. */
export class StudioAppRefused extends Error {
  constructor(message: string, readonly output: string) { super(message); this.name = "StudioAppRefused"; }
}

/** The installer was stopped before it finished (its time limit, or a signal): unlike a refusal, the app may be partly added, because the
 *  installer puts back its earlier state only when it fails by itself. */
export class StudioAppStopped extends Error {
  constructor(message: string, readonly output: string) { super(message); this.name = "StudioAppStopped"; }
}

/** The installer copied the app but couldn't enable it: the files are in the Studio, so this isn't a refusal (nothing added) either. */
export class StudioAppPartial extends Error {
  constructor(message: string, readonly output: string) { super(message); this.name = "StudioAppPartial"; }
}

export const INSTALLER_LIMIT_MS = 120_000;
const INSTALLER_OUTPUT_MAX = 4 * 1024 * 1024;
type Outcome = { code: number; stdout: string; stderr: string; stopped?: "timeout" | "signal" | "output" };
export type RunInstaller = (installer: string, args: string[], env: NodeJS.ProcessEnv) => Promise<Outcome>;

/** execFile's callback as an outcome. A run stopped from outside gives no exit code of its own, so it's never read as a refusal: the time
 *  limit's kill, another signal, or output past maxBuffer (which kills it without `killed` or `signal`). */
export function installerOutcome(error: unknown, stdout: unknown, stderr: unknown): Outcome {
  const e = error as (NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: string | null }) | null;
  const code = e ? (typeof e.code === "number" ? Number(e.code) : 1) : 0;
  const stopped = !e ? undefined : e.killed ? "timeout" as const : e.signal ? "signal" as const : e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output" as const : undefined;
  return { code, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), ...(stopped ? { stopped } : {}) };
}

const runNode: RunInstaller = (installer, args, env) => new Promise((resolve) => {
  execFile(process.execPath, [installer, ...args], { env, timeout: INSTALLER_LIMIT_MS, maxBuffer: INSTALLER_OUTPUT_MAX }, (error, stdout, stderr) => resolve(installerOutcome(error, stdout, stderr)));
});
/** The daemon's own bearer tokens, by name without case (Windows reads env names that way). */
const DAEMON_TOKENS = new Set(["OPENRIG_AUTH_BEARER_TOKEN", "OPENRIG_TERMINAL_BEARER_TOKEN"]);

const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const sleepFor = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function studioInstallerPath(workspace: string): string {
  return path.join(workspace, ".studio-release", "current", "studioSdk", "tools", "install-app.mjs");
}

/**
 * Install the app at `source` (a folder with app.json) into the Studio at `workspace`, enabled, and wait up to `waitMs` for the
 * runtime's report on it. Throws StudioAppRefused with the installer's words when it refuses; any other failure throws as is.
 */
export async function installStudioApp(opts: {
  workspace: string; source: string; provider?: string; replace?: boolean; run?: RunInstaller; waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<unknown>;
  platform?: NodeJS.Platform;
}): Promise<StudioAppInstall> {
  const { workspace, run = runNode, waitMs = 8_000, pollMs = 250, sleep = sleepFor, platform = process.platform } = opts;
  const source = path.resolve(opts.source);
  const provider = opts.provider ? path.resolve(opts.provider) : undefined;
  if (!fs.statSync(source, { throwIfNoEntry: false })?.isDirectory()) throw new StudioAppRefused(`There's no app folder at ${source}.`, "");
  const manifest = readJson(path.join(source, "app.json"));
  if (!manifest || typeof manifest.id !== "string" || !manifest.id)
    throw new StudioAppRefused(`${source} has no app.json with an id, so it isn't a Studio app. Build one with the building-studio-apps skill.`, "");
  const installer = studioInstallerPath(workspace);
  if (!fs.existsSync(installer)) throw new Error(`This Studio has no SDK installer at ${installer}; update Core so its Studio release includes one.`);
  const args = [source, "--enable", ...(provider ? ["--provider", provider] : []), ...(opts.replace ? ["--force"] : [])];
  // The daemon's own bearer tokens stay out of the installer's environment, as Core keeps them out of the SDK's preparation and runtime;
  // matched without case, so a lower-case copy on Windows (the same variable there) stays out too.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !DAEMON_TOKENS.has(k.toUpperCase())));
  const r = await run(installer, args, { ...env, OPENRIG_STUDIO_DIR: workspace });
  const output = `${r.stdout}${r.stderr}`.trim();
  const why = { timeout: `after ${INSTALLER_LIMIT_MS / 1000} seconds`, signal: "by a signal", output: `because its output passed ${INSTALLER_OUTPUT_MAX / 1024 / 1024} MB` } as const;
  if (r.stopped) throw new StudioAppStopped(`The installer was stopped ${why[r.stopped]} before it finished, so the app may be partly added. Check Studio's Apps, then add it again with --replace.`, output);
  const id = manifest.id, name = typeof manifest.name === "string" && manifest.name ? manifest.name : manifest.id;
  if (r.code !== 0) {
    const raw = (r.stderr || r.stdout).trim();
    // An app Studio already ships: the SDK refuses to shadow it and names --keep-local, which this command doesn't have (and --replace
    // gets the same refusal). A shipped app is turned on with rig ui enable-app, so say that; where enable-app can't restart Studio
    // (restartRefusal: Windows), the way that works there: its id in studio.json, then a daemon restart.
    if (/replaces a shipped app\/provider|--keep-local/.test(raw))
      throw new StudioAppRefused(restartRefusal(platform, name)
        ? `${name} ships with Studio: add its id, "${id}", to "apps" and "profileKeep" in ${path.join(workspace, "studio.json")} and restart the daemon (rig daemon stop, then rig daemon start).`
        : `${name} ships with Studio: turn it on with rig ui enable-app ${id}.`, output);
    // The installer's words, except its own flag: here, replacing an app already in the Studio is --replace (replace: true).
    const words = (raw || `The installer stopped (exit ${r.code}).`)
      .replace("Use --force to replace it.", "Add it again with --replace to replace it.")
      .replace("retry the same command with --force --enable.", "add it again with --replace.");
    // Copied, then not enabled (the SDK's own words for it): the files are in the Studio, so it's a partial add, never a refusal.
    if (/was installed but could not be enabled/.test(words)) throw new StudioAppPartial(words, output);
    throw new StudioAppRefused(words, output);
  }
  return { id, name, ...(await runtimeReport({ workspace, id, waitMs, pollMs, sleep })), output };
}

/** The runtime's report on the registration record's current marker, for app `id`: active, failed (with its reason), or pending when it
 *  hasn't reported within `waitMs`. An install's last write is that record, with a fresh marker. After a Studio restart (an enable) the
 *  marker can be the same, so `since` takes only a report the runtime wrote from then on: an older one is never read as this start's. */
export async function runtimeReport(o: { workspace: string; id: string; waitMs: number; pollMs: number; sleep: (ms: number) => Promise<unknown>; since?: number }):
  Promise<{ state: "active" | "failed" | "pending"; error?: string; missing?: string[] }> {
  const record = readJson(path.join(o.workspace, ".studio-release", "extensions.json"));
  const marker = typeof record?.marker === "string" ? record.marker : null;
  for (let waited = 0; marker && waited <= o.waitMs; waited += o.pollMs) {
    const status = readJson(path.join(o.workspace, ".runtime", "extensions-status.json"));
    const fresh = o.since === undefined || (typeof status?.at === "string" && Date.parse(status.at) >= o.since);
    if (fresh && status?.marker === marker && (status.state === "active" || status.state === "failed")) {
      const missing: string[] = Array.isArray(status.missing) ? status.missing.map(String) : [];
      // The runtime can be active while it left this app out: its own entries say "<id>: no app.json at …" or "<id>: surface entry missing
      // (…)". Then the app isn't running, and that entry is the reason. Another "<id>: …" entry (a provider conflict) leaves it running.
      const left = status.state === "active" ? missing.find((m) => m.startsWith(`${o.id}: no app.json at`) || m.startsWith(`${o.id}: surface entry missing`)) : undefined;
      return { state: left ? "failed" : status.state,
        ...(status.error ? { error: String(status.error) } : left ? { error: left } : {}),
        ...(missing.length ? { missing } : {}) };
    }
    await o.sleep(o.pollMs);
  }
  return { state: "pending" };
}
