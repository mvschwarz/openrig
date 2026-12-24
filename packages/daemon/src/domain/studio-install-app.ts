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

export type StudioAppInstall = {
  id: string;
  name: string;
  state: "active" | "failed" | "pending";
  error?: string;
  missing?: string[];
  output: string;
};

/** The installer refused the app: its own words, verbatim. */
export class StudioAppRefused extends Error {
  constructor(message: string, readonly output: string) { super(message); this.name = "StudioAppRefused"; }
}

export type RunInstaller = (installer: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string; stderr: string }>;

const runNode: RunInstaller = (installer, args, env) => new Promise((resolve) => {
  execFile(process.execPath, [installer, ...args], { env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? Number((error as { code?: unknown }).code) : 1) : 0;
    resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
  });
});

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
}): Promise<StudioAppInstall> {
  const { workspace, run = runNode, waitMs = 8_000, pollMs = 250, sleep = sleepFor } = opts;
  const source = path.resolve(opts.source);
  const provider = opts.provider ? path.resolve(opts.provider) : undefined;
  if (!fs.statSync(source, { throwIfNoEntry: false })?.isDirectory()) throw new StudioAppRefused(`There's no app folder at ${source}.`, "");
  const manifest = readJson(path.join(source, "app.json"));
  if (!manifest || typeof manifest.id !== "string" || !manifest.id)
    throw new StudioAppRefused(`${source} has no app.json with an id, so it isn't a Studio app. Build one with the building-studio-apps skill.`, "");
  const installer = studioInstallerPath(workspace);
  if (!fs.existsSync(installer)) throw new Error(`This Studio has no SDK installer at ${installer}; update Core so its Studio release includes one.`);
  const args = [source, "--enable", ...(provider ? ["--provider", provider] : []), ...(opts.replace ? ["--force"] : [])];
  const r = await run(installer, args, { ...process.env, OPENRIG_STUDIO_DIR: workspace });
  const output = `${r.stdout}${r.stderr}`.trim();
  // The installer's words, except its own flag: here, replacing an app already in the Studio is --replace (replace: true).
  if (r.code !== 0) throw new StudioAppRefused(((r.stderr || r.stdout).trim() || `The installer stopped (exit ${r.code}).`)
    .replace("Use --force to replace it.", "Add it again with --replace to replace it.")
    .replace("retry the same command with --force --enable.", "add it again with --replace."), output);
  // The installer's last write is the registration record with a fresh marker; the runtime reports on that marker.
  const record = readJson(path.join(workspace, ".studio-release", "extensions.json"));
  const marker = typeof record?.marker === "string" ? record.marker : null;
  const id = manifest.id, name = typeof manifest.name === "string" && manifest.name ? manifest.name : manifest.id;
  for (let waited = 0; marker && waited <= waitMs; waited += pollMs) {
    const status = readJson(path.join(workspace, ".runtime", "extensions-status.json"));
    if (status?.marker === marker && (status.state === "active" || status.state === "failed")) {
      const missing: string[] = Array.isArray(status.missing) ? status.missing.map(String) : [];
      // The runtime can be active while it left this app out: its own entries say "<id>: no app.json at …" or "<id>: surface entry missing
      // (…)". Then the app isn't running, and that entry is the reason. Another "<id>: …" entry (a provider conflict) leaves it running.
      const left = status.state === "active" ? missing.find((m) => m.startsWith(`${id}: no app.json at`) || m.startsWith(`${id}: surface entry missing`)) : undefined;
      return { id, name, state: left ? "failed" : status.state,
        ...(status.error ? { error: String(status.error) } : left ? { error: left } : {}),
        ...(missing.length ? { missing } : {}), output };
    }
    await sleep(pollMs);
  }
  return { id, name, state: "pending", output };
}
