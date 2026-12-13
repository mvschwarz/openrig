import { it, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sharedTuiTarget } from "../src/shared-tui.js";
import { tmuxAttachArgv } from "../src/tmux-attachment.js";

it.skipIf(process.platform !== "win32" || !process.env.OPENRIG_TEST_PSMUX)("shared TUI uses the daemon's psmux when tmux is absent from the caller PATH", async () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-shared-tui-"));
  const psmux = process.env.OPENRIG_TEST_PSMUX!;
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
    PATH: join(process.env.SystemRoot!, "System32"), HOME: root, USERPROFILE: root, APPDATA: root,
    LOCALAPPDATA: root, TEMP: root, TMP: root, PSMUX_DATA_DIR: join(root, "registry"), PSMUX_CONFIG_FILE: "NUL" };
  const exec = promisify(execFile);
  const run = (file: string, args: string[]) => exec(file, args, { env, encoding: "utf8", timeout: 10000, windowsHide: true });
  try {
    await run(psmux, ["new-session", "-d", "-s", "private-shared", "--", process.execPath, "-e", "setInterval(()=>{},1000)"]);
    const terminal = { logicalId: "operator.human", runtime: "terminal", canonicalSessionName: "private-shared",
      tmuxAttachCommand: "available", tmuxCommand: [psmux] };
    const client = { isLocalInstance: async () => true,
      get: async <T>(path: string) => ({ status: 200, data: (path === "/api/ps" ? [{ rigId: "kernel-id", rigName: "kernel" }] : [terminal]) as T }) };
    const target = await sharedTuiTarget(client);
    const argv = tmuxAttachArgv(target, "win32");
    expect(argv[0]).toBe(psmux);
    await run(argv[0]!, ["has-session", ...argv.slice(2)]);
    await expect(run("tmux", ["has-session", ...argv.slice(2)])).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await run(psmux, ["kill-session", "-t", "=private-shared"]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
