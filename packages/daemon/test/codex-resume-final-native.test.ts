import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { shellQuote } from "../src/adapters/shell-quote.js";

const run = promisify(exec);
const runFile = promisify(execFile);

// Native fixture delivery can be delayed by suite contention. Keep its wall-clock
// wait separate from Codex's injected budget; allow both waits and teardown.
const fixtureWaitMs = 15_000;
const nativeTestTimeoutMs = fixtureWaitMs * 3;

// Controlled provider-shaped output, not an authenticated Codex invocation.
// The actual terminal process receives the real production resume command.
async function finalObservation(output: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-final-"));
  const socket = path.join(home, "owned.sock");
  const gate = path.join(home, "final-output.txt");
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "codex"), `#!${process.execPath}\n` +
    `const fs = require("node:fs");\n` +
    `if (process.argv.slice(2).join(" ") !== ${JSON.stringify(`-s workspace-write -c check_for_update_on_startup=false -c approvals_reviewer="user" -c allow_login_shell=false resume fixture-id -C ${home}`)}) process.exit(2);\n` +
    `process.stdout.write("\\n".repeat(36) + "fixture waiting for final observation\\n");\n` +
    `const tick = setInterval(() => { if (fs.existsSync(${JSON.stringify(gate)})) {\n` +
    `process.stdout.write(fs.readFileSync(${JSON.stringify(gate)}, "utf8") + "\\n"); clearInterval(tick);\n` +
    `setInterval(() => {}, 1000); } }, 5);\n`, { mode: 0o755 });
  // The pane's interactive bash saves history into HOME as kill-server hangs it
  // up, racing the teardown's rmSync (ENOTEMPTY); keep that file out of home.
  const env = { ...process.env, HOME: home, TERM: "xterm-256color", HISTFILE: "/dev/null" };
  delete env.TMUX;
  delete env.TMUX_TMPDIR;
  const tmux = async (args: string[]) => (await runFile("tmux", ["-S", socket, ...args], { env })).stdout;
  try {
    await tmux(["-f", "/dev/null", "new-session", "-d", "-s", "fixture", "-x", "160", "-y", "40", "/bin/bash --noprofile --norc -i"]);
    const adapter = new TmuxAdapter(async cmd => {
      expect(cmd).toMatch(/^tmux /);
      return (await run(`tmux -S ${shellQuote(socket)} ${cmd.slice(5)}`, { env })).stdout;
    });
    const nativeCapture = adapter.capturePaneContent.bind(adapter);
    const sleep = vi.fn(async () => {});
    let captures = 0;
    adapter.capturePaneContent = async (...args) => {
      // The launch reads the prompt before pasting. Only observations after Enter can see the fixture's output.
      if (!adapter.stagedLaunchTypedLine(args[0])) return nativeCapture(...args);
      captures++;
      if (captures === 1) {
        await expect.poll(() => nativeCapture(...args), {
          timeout: fixtureWaitMs, message: "waiting for the native fixture to start",
        }).toContain("fixture waiting for final observation");
      }
      if (captures === 3) {
        // Two loop observations exercise a retry before the final read.
        expect(sleep).toHaveBeenCalledExactlyOnceWith(200);
        // At the final boundary, publish the complete file: the stub reads it as soon as it exists.
        const stagedGate = `${gate}.part`;
        fs.writeFileSync(stagedGate, output);
        fs.renameSync(stagedGate, gate);
        await expect.poll(() => nativeCapture(...args), {
          timeout: fixtureWaitMs, message: "waiting for fixture output before the final resume observation",
        }).toContain(output);
      }
      return nativeCapture(...args);
    };
    const resume = new CodexResumeAdapter(adapter, {
      launchPath: `${bin}:/usr/bin:/bin`, codexHome: path.join(home, "private-codex"),
      // Default-budget arithmetic is covered in codex-resume-final-budget.test.ts.
      // Keep real terminal/process observations here, including the final read.
      pollMs: 200, maxWaitMs: 200, sleep,
    });
    const result = await resume.resume("fixture", "codex_id", "fixture-id", home);
    expect(captures).toBe(3);
    expect(sleep).toHaveBeenCalledExactlyOnceWith(200);
    return result;
  } finally {
    await tmux(["kill-server"]).catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("native terminal final Codex resume observation", () => {
  it("retains a late access-token refusal as recoverable attention with evidence", async () => {
    const output = "Your access token could not be refreshed. Please sign in again.";
    expect(await finalObservation(output)).toMatchObject({ ok: false, code: "attention_required", evidence: expect.stringContaining(output) });
  }, nativeTestTimeoutMs);

  it("retains a late incompatible-client notice as recoverable attention", async () => {
    const output = "This model requires a newer version of Codex.";
    expect(await finalObservation(output)).toMatchObject({ ok: false, code: "attention_required", evidence: expect.stringContaining(output) });
  }, nativeTestTimeoutMs);

  it("retains a late missing saved session as a fresh-retry outcome", async () => {
    expect(await finalObservation("Error: No saved session found for that token.")).toMatchObject({
      ok: false, code: "retry_fresh", message: "Codex resume failed: no saved session found for the requested token",
    });
  }, nativeTestTimeoutMs);

  it("still accepts a ready interactive prompt arriving at the final read", async () => {
    expect(await finalObservation("OpenAI Codex (v0.0.0)\n› Ask Codex to do anything")).toMatchObject({ ok: true });
  }, nativeTestTimeoutMs);

  it("keeps the launch for attention while the Codex in the foreground hasn't confirmed the resume, never claiming readiness", async () => {
    // The production launch stages this fixture and execs it (#4731), so the fixture is the pane's foreground, not a
    // staging shell. Its output never confirms the resume: unconfirmed isn't failed, so the launch is kept for attention.
    expect(await finalObservation("fixture output remains inconclusive")).toMatchObject({
      ok: false, code: "attention_required",
      message: "Codex resume could not be verified; launch retained: the pane's foreground isn't a shell, and Codex hasn't shown its interactive screen, so it may still be starting.",
    });
  }, nativeTestTimeoutMs);
});
