import { DaemonClient, ForeignLocalDaemonError, operatorAuthHeaders } from "../client.js";
import { Command } from "commander";
import { powershellQuote, windowsPowerShell } from "@openrig/daemon/windows-launch";
import { getDaemonStatus, getDaemonUrl, type LifecycleDeps , daemonStatusGuard} from "../daemon-lifecycle.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { renderCaughtTransportError } from "../cli-error.js";
import { realDeps } from "./daemon.js";

/** Keep the complete health answer, including address choices and whether Core could read them. */
export interface StudioReport { state?: string; url?: string; [key: string]: unknown }

export interface UiDeps {
  lifecycleDeps: LifecycleDeps;
  exec: (cmd: string, args: string[]) => Promise<void>;
  /** Reads the daemon's own answer for the UI page. Defaults to fetch with a short timeout. */
  probeUi?: (url: string) => Promise<{ status: number; headers: { get(name: string): string | null } }>;
  /** The platform and environment that choose the browser opener. Default to this process's. */
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  /** Starts a launcher without waiting for it to exit (Linux's xdg-open). Defaults to a detached spawn. */
  launch?: (cmd: string, args: string[]) => Promise<void>;
  /** The daemon's Studio entry from its /healthz (state and address), or null when it reports none. */
  readStudio?: (daemonUrl: string) => Promise<StudioReport | null>;
}

async function readStudio(daemonUrl: string): Promise<StudioReport | null> {
  const res = await fetch(`${daemonUrl}/healthz`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error("Studio health read returned HTTP " + res.status);
  const body = await res.json() as { studio?: StudioReport };
  return body.studio ?? null;
}

/** Starts the launcher detached with its output ignored, as the npm `open` package does for xdg-open, which can otherwise
 *  wait on the browser. Resolves once it has started; a launcher that isn't installed rejects. */
async function launchDetached(cmd: string, args: string[]): Promise<void> {
  const { spawn } = await import("node:child_process");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => { child.off("error", reject); child.unref(); resolve(); });
  });
}

/** Opens the address with the platform's usual opener: macOS `open`; Windows `Start-Process`, which hands the address to
 *  the default browser, run by the System32 PowerShell with the address as a quoted literal; Linux `xdg-open` when a desktop
 *  display is set (the display check `rig terminal open` makes). Returns why no browser opened, or null. The address is printed first either way,
 *  so a missing opener is said, never a failed exit. */
async function openInBrowser(url: string, deps: UiDeps): Promise<string | null> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  try {
    if (platform === "darwin") { await deps.exec("open", [url]); return null; }
    if (platform === "win32") {
      const script = `$ErrorActionPreference = 'Stop'; Start-Process -FilePath ${powershellQuote(url)}`;
      await deps.exec(windowsPowerShell(env), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
      return null;
    }
    if (platform !== "linux") return `no browser opener is known on ${platform}`;
    if (!env["DISPLAY"] && !env["WAYLAND_DISPLAY"]) return "no desktop display is available";
    await (deps.launch ?? launchDetached)("xdg-open", [url]);
    return null;
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { code?: string | number };
    // macOS `open` that ran and failed: its message carries LaunchServices' own error text, which means nothing to the person.
    if (platform === "darwin" && typeof err.code === "number") return `macOS couldn't launch a browser; open exited with code ${err.code}`;
    return err.code === "ENOENT" && platform === "linux" ? "xdg-open isn't installed" : err.message || String(error);
  }
}

async function openAndSay(url: string, deps: UiDeps): Promise<void> {
  const reason = await openInBrowser(url, deps);
  if (reason) console.error(`Couldn't open a browser here (${reason}). Open the address above in your browser.`);
}

export const UI_DISABLED_GUIDANCE =
  "The OpenRig web UI is off on this daemon. To turn it on, run `rig config set ui.enabled true`, then stop and start the daemon (`rig daemon stop`, `rig daemon start`).";

export const UI_MAINTENANCE_NOTICE =
  "The OpenRig UI is experimental and in maintenance mode. It is not under active development; support is best-effort. The CLI is the primary supported interface. Contributions welcome.";

export const CLASSIC_UI_LOCAL_ONLY =
  "The classic UI is served only on the daemon's own computer. Run `rig ui open --classic` there.";

/** The classic UI's address on the daemon's own computer, or null when `base` names another computer. A daemon listening
 *  on every address (0.0.0.0 or ::) is reached on loopback. */
export function classicUiUrl(base: string): string | null {
  let url: URL;
  try { url = new URL(base); } catch { return null; }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "0.0.0.0" || host === "::") url.hostname = "127.0.0.1";
  else if (host !== "localhost" && host !== "::1" && !/^127(?:\.\d{1,3}){3}$/.test(host)) return null;
  return `${url.origin}/classic/`;
}

/** Whether the daemon refused before anything opens: another user's daemon on this computer, or the web UI turned off.
 *  Says why and sets the exit code. A daemon that doesn't answer isn't a refusal: the browser shows whatever it serves. */
async function daemonRefusesUi(daemonUrl: string, pageUrl: string, deps: UiDeps): Promise<boolean> {
  // Ask the running daemon, not local config: the setting takes effect when the daemon starts.
  const probeUi = deps.probeUi ?? ((target: string) => fetch(target, { signal: AbortSignal.timeout(3000) }));
  try {
    await new DaemonClient(daemonUrl).assertLocalOwner();
    const res = await probeUi(pageUrl);
    if (res.status === 404 && res.headers.get("x-openrig-web-ui") === "off") {
      console.error(UI_DISABLED_GUIDANCE);
      process.exitCode = 1;
      return true;
    }
  } catch (error) {
    if (error instanceof ForeignLocalDaemonError) {
      console.error(error.message);
      process.exitCode = 1;
      return true;
    }
  }
  return false;
}

/** `rig ui open --classic`: the classic UI at the daemon's /classic/ address, which the daemon serves only to its own computer. */
async function openClassicUi(overrideUrl: string | undefined, opts: { print?: boolean; json?: boolean }, deps: UiDeps): Promise<void> {
  let base = overrideUrl;
  if (!base) {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status)) return;
    base = getDaemonUrl(status);
  }
  const url = classicUiUrl(base);
  if (!url) {
    console.error(CLASSIC_UI_LOCAL_ONLY);
    process.exitCode = 1;
    return;
  }
  if (!overrideUrl && await daemonRefusesUi(base, url, deps)) return;
  if (opts.json) {
    console.log(JSON.stringify({ url, studio: null, studioRead: "skipped", reason: "classic UI requested; Studio was not read" }));
    return;
  }
  if (!opts.print) console.error(UI_MAINTENANCE_NOTICE);
  console.log(url);
  if (!opts.print) await openAndSay(url, deps);
}

/** The install route's refusals: the app or its folders were refused and nothing was added. */
const INSTALL_REFUSALS = new Set(["app_refused", "invalid_app_source"]);
const ENABLE_REFUSALS = new Set(["app_not_shipped", "invalid_app_id", "app_incomplete", "restart_unsupported"]);

export function uiCommand(depsOverride?: UiDeps): Command {
  const cmd = new Command("ui").description("UI commands: open the Studio, list and turn on its apps, add an app to it");
  const getDeps = (): UiDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    exec: async (cmd, args) => {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      await promisify(execFile)(cmd, args);
    },
  };

  cmd
    .command("open")
    .description("Open the OpenRig UI in the default browser")
    // An agent needs Studio's address as a plain command: a variable in a shell command makes Claude Code ask first.
    .option("--print", "Print the address it would open (Studio's when it's ready) and open nothing")
    .option("--json", "Print the address and complete Studio health answer as JSON; open nothing")
    .option("--classic", "Open the classic UI at http://127.0.0.1:<daemon port>/classic/, served only to this computer. The classic UI will be removed in a later release")
    .action(async (opts: { print?: boolean; json?: boolean; classic?: boolean }) => {
      const deps = getDeps();

      // Explicit override skips daemon status entirely (dev workflow with Vite)
      const overrideUrl = readOpenRigEnv("OPENRIG_UI_URL", "RIGGED_UI_URL")?.trim();
      if (opts.classic) {
        await openClassicUi(overrideUrl, opts, deps);
        return;
      }
      if (overrideUrl) {
        if (opts.json) {
          console.log(JSON.stringify({ url: overrideUrl, studio: null, studioRead: "skipped", reason: "UI URL override; daemon was not read" }));
          return;
        }
        if (!opts.print) console.error(UI_MAINTENANCE_NOTICE);
        console.log(overrideUrl);
        if (!opts.print) await openAndSay(overrideUrl, deps);
        return;
      }

      // Default: derive UI URL from daemon status (daemon serves the UI)
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { retry: "rig ui open" })) return;

      const url = getDaemonUrl(status);
      if (await daemonRefusesUi(url, url, deps)) return;
      // Studio first: a daemon that serves Studio gets no word about the older web UI. Ready opens Studio's own address; starting
      // or failed opens the daemon's, which shows Studio's state. With no Studio, the older UI and its notice, as before.
      let studioRead: "read" | "unread" = "read";
      let reason: string | undefined;
      const studio = await (deps.readStudio ?? readStudio)(url).catch((error: unknown) => {
        studioRead = "unread";
        reason = error instanceof Error ? error.message : String(error);
        return null;
      });
      const target = studio?.state === "ready" && studio.url ? studio.url : url;
      if (opts.json) {
        console.log(JSON.stringify({ url: target, studio, studioRead, ...(reason === undefined ? {} : { reason }) }));
        return;
      }
      if (!studio && !opts.print) console.error(UI_MAINTENANCE_NOTICE);
      console.log(target);
      if (!opts.print) await openAndSay(target, deps);
    });

  cmd.command("disable-extension <id>")
    .description("Archive a Studio extension and restore its shipped app or provider")
    .option("--kind <kind>", "app or provider", "app")
    .option("--json", "Print the recovery result as JSON")
    .action(async (id: string, options: { kind: string; json?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status)) return;
      try {
        const client = new DaemonClient(getDaemonUrl(status));
        await client.assertLocalOwner();
        const response = await client.post<{ archived: string; ready: boolean; message?: string }>(
          `/api/studio/extensions/${encodeURIComponent(options.kind)}/${encodeURIComponent(id)}/disable`, {}, { headers: operatorAuthHeaders(), timeoutMs: 180_000 });
        if (response.status !== 200 || !response.data) throw new Error(response.data?.message ?? `Studio recovery returned HTTP ${response.status}`);
        if (options.json) console.log(JSON.stringify(response.data));
        else console.log(`Archived at ${response.data.archived}. Studio ${response.data.ready ? "is ready" : "is not ready; see the daemon log"}.`);
        if (!response.data.ready) process.exitCode = 1;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });

  // Add an app: the Studio's own SDK installer copies and enables it, and the running Studio picks it up without a restart.
  // The answer is the Studio's report on it (active, or failed with its reason), not just the copy.
  cmd.command("install-app <dir>")
    .description("Add the app in <dir> (a folder with app.json) to the running Studio")
    .option("--provider <dir>", "The app's provider folder, if it has one")
    .option("--replace", "Replace the app if it's already in Studio (after you change it)")
    .option("--json", "Print the result as JSON")
    // Where an app comes from: an agent that doesn't know the skill is there builds a page, not an app.
    .addHelpText("after", "\nTo build an app first, use the building-studio-apps skill, which an installed OpenRig gives your agents. Without it (a source checkout, say), scaffold one with the Studio SDK's scaffolder: node <sdk>/create-studio/index.mjs <name> --app, where <sdk> is the installed @openrig/studio (node_modules/@openrig/studio in a source checkout).")
    .action(async (dir: string, options: { provider?: string; replace?: boolean; json?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: options.json })) return;
      try {
        const { resolve } = await import("node:path");
        const client = new DaemonClient(getDaemonUrl(status));
        await client.assertLocalOwner();
        const response = await client.post<{ id?: string; name?: string; state?: "active" | "failed" | "pending"; error?: string; missing?: string[]; message?: string }>(
          "/api/studio/apps/install", { source: resolve(dir), ...(options.provider ? { provider: resolve(options.provider) } : {}), ...(options.replace ? { replace: true } : {}) },
          { headers: operatorAuthHeaders(), timeoutMs: 180_000 });
        const data = response.data;
        if (response.status !== 200 || !data?.state) {
          throw Object.assign(new Error(data?.message ?? `Adding the app returned HTTP ${response.status}`), { status: response.status, code: data?.error });
        }
        if (options.json) console.log(JSON.stringify(data));
        else if (data.state === "active") console.log(`${data.name} is in Studio's Apps.`);
        else if (data.state === "failed") console.log(`${data.name} was added but didn't start: ${data.error ?? "the Studio gave no reason"}`
          + (data.missing?.length ? ` (missing: ${data.missing.join(", ")})` : "") + ". Fix it and add it again with --replace.");
        else console.log(`${data.name} was added; the Studio hasn't reported on it yet. Open Apps in a moment.`);
        if (data.state === "failed") process.exitCode = 1;
      } catch (error) {
        // A timeout, a lost connection or an unreadable answer may still have added the app: under --json, the shared transport error says so.
        if (options.json && renderCaughtTransportError(error, true)) { process.exitCode = 1; return; }
        const message = error instanceof Error ? error.message : String(error);
        const { status, code } = (error ?? {}) as { status?: number; code?: string };
        // --json: a refusal is JSON on stdout too, so an agent that asked for JSON always gets an answer it can parse. Only the daemon's refusals
        // say "refused" (nothing was added); an app copied but not enabled says "partial"; any other failure, a stopped installer included, "unknown".
        // An app copied but not enabled says "partial": its files are in the Studio.
        if (options.json) console.log(JSON.stringify({ state: code && INSTALL_REFUSALS.has(code) ? "refused" : code === "app_partly_added" ? "partial" : "unknown", ...(status ? { status } : {}), ...(code ? { error: code } : {}), message }));
        else console.error(message);
        process.exitCode = 1;
      }
    });

  /** " Open it: <Studio>/apps/<id>", or nothing when Core gave no plain http(s) address for Studio. */
  const appLink = (url: unknown, id: string) => {
    let base: URL; try { base = new URL(String(url ?? "")); } catch { return ""; }
    return /^https?:$/.test(base.protocol) ? ` Open it: ${base.origin}${base.pathname.replace(/\/+$/, "")}/apps/${encodeURIComponent(id)}` : "";
  };
  // Turn on an app the Studio already ships (Observatory, for one, ships off): the daemon restarts the Studio with it on (an app that
  // brings a provider only starts with the Studio), and the answer is the Studio's report on it, as install-app's is.
  cmd.command("enable-app <id>")
    .description("Turn on an app this Studio already ships (see rig ui apps); Studio restarts for a moment")
    .option("--json", "Print the result as JSON")
    .action(async (id: string, options: { json?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: options.json })) return;
      try {
        const client = new DaemonClient(getDaemonUrl(status));
        await client.assertLocalOwner();
        const response = await client.post<{ id?: string; name?: string; state?: "active" | "failed" | "pending"; error?: string; missing?: string[]; already?: boolean; message?: string; url?: string }>(
          "/api/studio/apps/enable", { id }, { headers: operatorAuthHeaders(), timeoutMs: 180_000 });
        const data = response.data;
        if (response.status !== 200 || !data?.state) {
          throw Object.assign(new Error(data?.message ?? `Turning the app on returned HTTP ${response.status}`), { status: response.status, code: data?.error });
        }
        if (options.json) console.log(JSON.stringify(data));
        else if (data.state === "failed") console.log(`${data.name} was turned on but didn't start: ${data.error ?? "the Studio gave no reason"}`
          + (data.missing?.length ? ` (missing: ${data.missing.join(", ")})` : "") + ".");
        // Configured but not confirmed by the running Studio (still starting, or no fresh report yet): never "already on".
        else if (data.state === "pending") console.log(`${data.name} is on, but Studio hasn't confirmed it's running yet. Open Apps in a moment.`);
        // The app's own link, when Core gives Studio's address: an agent hands it to the person ("Open it: …/apps/observatory").
        else if (data.already) console.log(`${data.name} is already on in Studio's Apps.${appLink(data.url, data.id ?? id)}`);
        else console.log(`${data.name} is on in Studio's Apps. Studio restarted to start it; open pages reconnect by themselves.${appLink(data.url, data.id ?? id)}`);
        if (data.state === "failed") process.exitCode = 1;
      } catch (error) {
        if (options.json && renderCaughtTransportError(error, true)) { process.exitCode = 1; return; }
        const message = error instanceof Error ? error.message : String(error);
        const { status, code } = (error ?? {}) as { status?: number; code?: string };
        // --json: one JSON line either way. Only the daemon's own refusals (nothing was changed) say "refused"; anything else, "unknown".
        if (options.json) console.log(JSON.stringify({ state: code && ENABLE_REFUSALS.has(code) ? "refused" : "unknown", ...(status ? { status } : {}), ...(code ? { error: code } : {}), message }));
        else console.error(message);
        process.exitCode = 1;
      }
    });

  // The apps this Studio's installed release ships, each on or off: what enable-app takes.
  cmd.command("apps")
    .description("List the apps this Studio ships, and whether each is on")
    .option("--json", "Print the list as JSON")
    .action(async (options: { json?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: options.json })) return;
      try {
        const client = new DaemonClient(getDaemonUrl(status));
        await client.assertLocalOwner();
        const response = await client.get<{ apps?: Array<{ id: string; name: string; on: boolean }>; error?: string; message?: string }>(
          "/api/studio/apps/shipped", { headers: operatorAuthHeaders() });
        const data = response.data;
        if (response.status !== 200 || !Array.isArray(data?.apps)) {
          throw Object.assign(new Error(data?.message ?? `Listing the apps returned HTTP ${response.status}`), { status: response.status, code: data?.error });
        }
        if (options.json) { console.log(JSON.stringify({ apps: data.apps })); return; }
        const width = Math.max(2, ...data.apps.map((a) => a.id.length)), nameWidth = Math.max(4, ...data.apps.map((a) => a.name.length));
        for (const a of data.apps) console.log(`${a.id.padEnd(width)}  ${a.name.padEnd(nameWidth)}  ${a.on ? "on" : "off"}`);
        if (data.apps.some((a) => !a.on)) console.log("\nTurn one on with: rig ui enable-app <id>");
      } catch (error) {
        if (options.json && renderCaughtTransportError(error, true)) { process.exitCode = 1; return; }
        const message = error instanceof Error ? error.message : String(error);
        const { status, code } = (error ?? {}) as { status?: number; code?: string };
        if (options.json) console.log(JSON.stringify({ state: "unknown", ...(status ? { status } : {}), ...(code ? { error: code } : {}), message }));
        else console.error(message);
        process.exitCode = 1;
      }
    });

  return cmd;
}
