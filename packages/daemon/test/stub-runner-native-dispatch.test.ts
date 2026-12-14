import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import { stubSeatSidecarPath } from "../src/adapters/stub-runner-protocol.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { windowsPowerShell } from "../assets/plugins/openrig/hooks/scripts/windows-runtime.cjs";

it.runIf(process.platform === "win32").each([false, true])("launches a stub seat through native PowerShell with literal paths (resume=%s)", async resume => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-stub-native-"));
  try {
    const cwd = path.join(root, "O'Neil & 项目");
    const sidecar = stubSeatSidecarPath(cwd);
    const entry = path.join(root, "O'Neil runner.cjs");
    const receipt = path.join(root, "received.json");
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    fs.writeFileSync(entry, `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ node: process.execPath, args }));
      fs.writeFileSync(${JSON.stringify(sidecar)}, JSON.stringify({ ready: true, launchId: args[args.indexOf("--launch-id") + 1] }));
    `);
    let sent = "";
    let failure = "";
    const runInPane = (command: string) => {
      try {
        execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
          { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 });
        return { ok: true };
      } catch (error) {
        failure = String((error as { stderr?: string }).stderr || error);
        return { ok: false, message: failure };
      }
    };
    const tmux = {
      isNativeWindows: true,
      sendText: async (_seat: string, text: string) => { sent = text; return { ok: true }; },
      sendKeys: async () => runInPane(sent),
      sendShellCommand: async (_seat: string, command: string) => runInPane(command),
    } as unknown as TmuxAdapter;
    const io = {
      readFile: (file: string) => fs.readFileSync(file, "utf8"), writeFile: fs.writeFileSync, exists: fs.existsSync,
      mkdirp: (dir: string) => { fs.mkdirSync(dir, { recursive: true }); },
    };
    const adapter = new StubRuntimeAdapter({ tmux, fsOps: io, runnerEntryPath: entry, newLaunchId: () => "owned-launch", sleep: async () => {} });
    const session = "fixture@native";
    const token = "owned-'历史'";
    const launched = await adapter.launchHarness({ cwd, tmuxSession: session, launchPosture: "floor" } as NodeBinding,
      { name: session, ...(resume ? { resumeToken: token } : {}) });
    expect(launched, failure || JSON.stringify(launched)).toMatchObject({ ok: true, resumeToken: resume ? token : undefined });
    expect(JSON.parse(fs.readFileSync(receipt, "utf8"))).toEqual({
      node: process.execPath, args: ["--session-name", session, "--cwd", cwd, "--launch-id", "owned-launch", "--posture", "floor",
        ...(resume ? ["--session", token] : [])],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
