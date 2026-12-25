import { expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CommunityHarnessRuntimeAdapter } from "../src/adapters/community-harness-runtime-adapter.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";

it.runIf(process.platform === "win32").each(["absolute executable", "npm on PATH", "relative npm launcher"])(
  "passes the saved community conversation to a Windows launcher (%s)",
  async (launcher) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "community (cwd) "));
    try {
      const cwd = path.join(root, "working (space)");
      const npmDir = path.join(cwd, "npm bin");
      const packageDir = path.join(npmDir, "node_modules", "synth");
      fs.mkdirSync(packageDir, { recursive: true });
      const entry = path.join(packageDir, "fixture.cjs");
      const output = path.join(root, "observed.json");
      const cli = path.join(root, "rig.js");
      fs.writeFileSync(cli, "");
      fs.writeFileSync(entry, [
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'fs.writeFileSync(args.shift(), JSON.stringify({',
        '  cwd: process.cwd(), ref: process.env.OPENRIG_RESUME_REF,',
        '  model: process.env.OPENRIG_MODEL, input: process.env.OPENRIG_FIRST_INPUT,',
        '  wrapper: process.env.OPENRIG_LAUNCH_WRAPPER, shim: process.env.SYNTH_SHIM_RAN, args,',
        '  providerKey: process.env.OPENAI_API_KEY,',
        '}));',
      ].join("\n"));
      fs.writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({ name: "synth", bin: "fixture.cjs" }));
      fs.writeFileSync(path.join(npmDir, "synth.cmd"),
        '@SET "dp0=%~dp0"\r\n@SET "SYNTH_SHIM_RAN=1"\r\n@"node" "%dp0%\\node_modules\\synth\\fixture.cjs" %*\r\n');
      const argv = launcher === "absolute executable" ? [process.execPath, entry]
        : [launcher === "npm on PATH" ? "synth" : "./npm bin/synth.cmd"];
      const command = [...argv, output, "two words", "", "literal $value"].map(shellQuote).join(" ");
      fs.writeFileSync(path.join(root, "synth.yaml"), [
        "format: 1", "name: synth", "command: " + JSON.stringify(command), "maintainer: test", "limits: []",
        "names_conversation: true", "resume: true", "passes_model: true", "first_input: true",
      ].join("\n"));

      const identity: Record<string, string> = {
        OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig", OPENRIG_RUNTIME: "synth",
      };
      const tmux = {
        hasSession: async () => true,
        getSessionEnv: async (_session, key) => identity[key],
        getPaneCommand: async () => "powershell.exe",
        sendShellCommand: async (_session, command, beforeInput) => {
          beforeInput?.();
          const script = "$ProgressPreference = 'SilentlyContinue'\n$ErrorActionPreference = 'Stop'\n"
            + command + "\nexit $LASTEXITCODE";
          const encoded = Buffer.from(script, "utf16le").toString("base64");
          execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
            cwd,
            env: { ...process.env, OPENAI_API_KEY: "fixture-provider-key", OPENRIG_FIRST_INPUT: "stale input", OPENRIG_LAUNCH_WRAPPER: "stale wrapper" },
            timeout: 15_000,
          });
          return { ok: true };
        },
      } satisfies Pick<TmuxAdapter, "hasSession" | "getSessionEnv" | "getPaneCommand" | "sendShellCommand">;
      const searchPath = [npmDir, path.dirname(process.execPath)].join(path.delimiter);
      const accountHome = launcher === "relative npm launcher" ? path.join(root, "account") : undefined;
      const launch = new SeatLaunchEnvironment(tmux as TmuxAdapter, { PATH: searchPath, OPENRIG_HOME: root }, root, cli, undefined, "win32", () => accountHome);
      const app = new CommunityHarnessRuntimeAdapter("synth", { tmux: tmux as TmuxAdapter, presetsDir: () => root, seatLaunchEnvironment: launch });
      const binding: NodeBinding = {
        id: "binding", nodeId: "node", tmuxSession: "seat@rig", cwd, model: "model's value",
        tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "",
      };
      const resumeToken = "saved conversation's id";
      const result = await app.launchHarness(binding, { name: "seat@rig", resumeToken, resumeType: "community:synth" });
      expect(result).toMatchObject({ ok: true, resumeToken, resumeProvenance: "passed" });
      const { cwd: childCwd, providerKey, ...observed } = JSON.parse(fs.readFileSync(output, "utf8"));
      expect(fs.realpathSync.native(childCwd).toLowerCase()).toBe(fs.realpathSync.native(cwd).toLowerCase());
      expect(providerKey).toBe(accountHome ? undefined : "fixture-provider-key");
      expect(observed).toEqual({ ref: resumeToken, model: binding.model, args: ["two words", "", "literal $value"] });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  20_000,
);
