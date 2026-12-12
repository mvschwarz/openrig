import { DaemonClient, ForeignLocalDaemonError } from "../client.js";
import { Command } from "commander";
import { powershellQuote, windowsPowerShell } from "@openrig/daemon/windows-launch";
import { getDaemonStatus, getDaemonUrl, type LifecycleDeps , daemonStatusGuard} from "../daemon-lifecycle.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { realDeps } from "./daemon.js";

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
    const err = error as NodeJS.ErrnoException;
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

export function uiCommand(depsOverride?: UiDeps): Command {
  const cmd = new Command("ui").description("UI commands");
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
    .action(async () => {
      console.error(UI_MAINTENANCE_NOTICE);
      const deps = getDeps();

      // Explicit override skips daemon status entirely (dev workflow with Vite)
      const overrideUrl = readOpenRigEnv("OPENRIG_UI_URL", "RIGGED_UI_URL")?.trim();
      if (overrideUrl) {
        console.log(overrideUrl);
        await openAndSay(overrideUrl, deps);
        return;
      }

      // Default: derive UI URL from daemon status (daemon serves the UI)
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status)) return;

      const url = getDaemonUrl(status);
      // Ask the running daemon, not local config: the setting takes effect when the daemon starts.
      const probeUi = deps.probeUi ?? ((target: string) => fetch(target, { signal: AbortSignal.timeout(3000) }));
      try {
        await new DaemonClient(url).assertLocalOwner();
        const res = await probeUi(url);
        if (res.status === 404 && res.headers.get("x-openrig-web-ui") === "off") {
          console.error(UI_DISABLED_GUIDANCE);
          process.exitCode = 1;
          return;
        }
      } catch (error) {
        if (error instanceof ForeignLocalDaemonError) {
          console.error(error.message);
          process.exitCode = 1;
          return;
        }
        // No answer: open the URL as before; the browser shows whatever the daemon serves.
      }
      console.log(url);
      await openAndSay(url, deps);
    });

  return cmd;
}
