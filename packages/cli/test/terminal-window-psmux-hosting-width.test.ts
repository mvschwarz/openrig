import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { defaultWindowDeps } from "../src/terminal-window.js";

afterEach(() => { vi.unstubAllEnvs(); });

// An agent's shell tool pipes stdout, so `rig terminal open` measures the psmux pane that hosts it.
// psmux numbers panes per session from %1, so the person's own default server usually has a pane
// with the same ID as a seat pane on the daemon's isolated server.
it.runIf(process.platform === "win32" && !!process.env.OPENRIG_TEST_PSMUX)("piped stdout measures the caller's inactive window on its own psmux server", async () => {
  const psmux = process.env.OPENRIG_TEST_PSMUX!;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-hosting-width-")));
  const registry = path.join(root, "registry"); fs.mkdirSync(registry);
  const config = path.join(root, "psmux.conf");
  fs.writeFileSync(config, "set -g default-shell powershell.exe\n");
  const serverEnv: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
    PATH: [path.dirname(process.execPath), path.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0")].join(path.delimiter),
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TEMP: root, TMP: root, PSMUX_DATA_DIR: registry, PSMUX_CONFIG_FILE: config };
  const invoke = async (args: string[]) => (await promisify(execFile)(psmux, args,
    { cwd: root, env: serverEnv, windowsHide: true, timeout: 10000, encoding: "utf8" })).stdout;
  // `terminal.tmux_server isolated` puts seats on their own psmux socket (tmux-server-selection.ts).
  const seatServer = ["-S", path.join(root, "openrig-isolated")];
  const paneEnv = path.join(root, "pane-env.json");
  const receiver = path.join(root, "receiver.cjs");
  fs.writeFileSync(receiver, "require('fs').writeFileSync(process.argv[2],JSON.stringify(Object.fromEntries(Object.entries(process.env)"
    + ".filter(([k])=>/^(TMUX|TMUX_PANE|PSMUX_.*)$/i.test(k)))));setInterval(()=>{},1000);");
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  try {
    await invoke(["new-session", "-d", "-s", "person", "-x", "77", "-y", "20", "--", process.execPath, "-e", "setInterval(()=>{},1000)"]);
    await invoke([...seatServer, "new-session", "-d", "-s", "seat", "-x", "200", "-y", "50", "--", process.execPath, receiver, paneEnv]);
    expect((await invoke(["display-message", "-p", "-t", "=person:", "#{pane_id} #{window_width}"])).trim()).toBe("%1 77");
    await expect.poll(() => fs.existsSync(paneEnv), { timeout: 5000 }).toBe(true);
    const inherited = JSON.parse(fs.readFileSync(paneEnv, "utf8")) as Record<string, string>;
    expect(inherited["TMUX_PANE"]).toBe("%1");
    await invoke([...seatServer, "new-window", "-t", "=seat:", "-n", "active"]);
    await invoke([...seatServer, "resize-window", "-t", "=seat:active", "-x", "101"]);
    expect((await invoke([...seatServer, "display-message", "-p", "-t", "=seat:", "#{window_name} #{window_width}"])).trim()).toBe("active 101");
    for (const [key, value] of Object.entries({ ...serverEnv, ...inherited })) vi.stubEnv(key, value);
    vi.stubEnv("PATH", `${path.dirname(psmux)}${path.delimiter}${process.env.PATH}`);
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });

    expect(await defaultWindowDeps().columns!()).toBe(200);
  } finally {
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty); else delete (process.stdout as { isTTY?: boolean }).isTTY;
    await invoke([...seatServer, "kill-server"]).catch(() => {});
    await invoke(["kill-server"]).catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30000);
