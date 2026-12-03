import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { describeUnrunLaunch } from "../src/domain/unrun-launch.js";

const run = promisify(execFile);
const quote = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'";
let hasTmux = false;
try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); hasTmux = true; } catch { /* optional dependency */ }

const UNRUN = "OpenRig typed its launch line, but the pane's shell hasn't run it: the launch script is still unread. "
  + "The shell's startup may still be running, or may have taken the typed line as input.";

describe("describeUnrunLaunch (#4347)", () => {
  it("names a launch line the pane's shell hasn't run, and quotes the pane's last lines without saying why", async () => {
    const capturePaneContent = vi.fn(async () => "first\n\nWould you like to update? [Y/n] /\n$ bin/sh '/tmp/x'\nbash: bin/sh: No such file or directory\n\n$ \n");
    const said = await describeUnrunLaunch({ stagedLaunchUnread: () => true, capturePaneContent }, "seat@rig", "%3");
    expect(said).toBe(`${UNRUN} The pane's last lines: "first" / "Would you like to update? [Y/n] /" / "$ bin/sh '/tmp/x'" / `
      + `"bash: bin/sh: No such file or directory" / "$". Look at the pane with rig capture seat@rig.`);
    // The pane it reads is the bound one, when there is one.
    expect(capturePaneContent).toHaveBeenCalledWith("%3", 40);
  });

  it("keeps the last five non-blank lines, shortens a long one, and says when the screen can't be read", async () => {
    const lines = Array.from({ length: 8 }, (_, i) => `line ${i}`).concat("x".repeat(200));
    const said = await describeUnrunLaunch({ stagedLaunchUnread: () => true, capturePaneContent: async () => lines.join("\n") }, "s");
    expect(said).toContain(`The pane's last lines: "line 4" / "line 5" / "line 6" / "line 7" / "${"x".repeat(160)}…".`);
    const unreadable = await describeUnrunLaunch({ stagedLaunchUnread: () => true, capturePaneContent: async () => { throw new Error("gone"); } }, "s");
    expect(unreadable).toBe(`${UNRUN} The pane's screen couldn't be read. Look at the pane with rig capture s.`);
  });

  it("says nothing when the shell read the launch, nothing was staged, or there's no session", async () => {
    const capturePaneContent = vi.fn(async () => "x");
    expect(await describeUnrunLaunch({ stagedLaunchUnread: () => false, capturePaneContent }, "s")).toBeUndefined();
    expect(await describeUnrunLaunch({ capturePaneContent }, "s")).toBeUndefined();
    expect(await describeUnrunLaunch({ stagedLaunchUnread: () => true, capturePaneContent }, undefined)).toBeUndefined();
    expect(capturePaneContent).not.toHaveBeenCalled();
  });
});

// A real interactive Bash whose startup asks a one-key question, as some shell frameworks' update checks do. OpenRig's
// own typed launch arrives while the question waits: the question takes the line's first byte, and the shell then runs
// the rest as a command. The control is the same shell without the question.
describe.skipIf(!hasTmux || process.platform === "win32")("a typed launch a shell's startup took (#4347, real tmux)", () => {
  it("leaves the launch unread and names it, where a shell that asks nothing runs it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "unrun-launch-"));
    const socket = path.join(root, "tmux");
    const env = { HOME: root, PATH: process.env.PATH!, TMPDIR: root, TERM: "xterm-256color" };
    const tm = async (args: string[]) => (await run("tmux", ["-S", socket, "-f", "/dev/null", ...args], { env, timeout: 5000 })).stdout;
    const transport = new TmuxAdapter(async (command) => {
      if (!command.startsWith("tmux ")) throw new Error("Unexpected fixture command");
      return (await run("/bin/sh", ["-c", command.replace(/^tmux /, `tmux -S ${quote(socket)} -f /dev/null `)], { env, timeout: 5000 })).stdout;
    });
    const screen = async (name: string) => tm(["capture-pane", "-p", "-t", `=${name}:`]);
    const until = async (name: string, text: string) => {
      for (let i = 0; i < 200; i++) {
        if ((await screen(name)).includes(text)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`${name} never showed ${JSON.stringify(text)}:\n${await screen(name)}`);
    };
    try {
      const asking = path.join(root, "asking-rc"), plain = path.join(root, "plain-rc");
      fs.writeFileSync(asking, "PS1='ready$ '\nread -r -n 1 -p 'Update now? [Y/n] ' answer\necho\n");
      fs.writeFileSync(plain, "PS1='ready$ '\n");
      for (const [name, rc] of [["asking", asking], ["plain", plain]] as const) {
        await tm(["new-session", "-d", "-s", name, "-x", "160", "-y", "40", `/bin/bash --noprofile --rcfile ${quote(rc)} -i`]);
      }
      await until("asking", "Update now? [Y/n]");
      await until("plain", "ready$");

      expect(await transport.sendShellCommand("asking", "echo LAUNCHED")).toEqual({ ok: true });
      // The question took the "/" of "/bin/sh '<script>'"; the shell ran what was left.
      await until("asking", "bin/sh: No such file or directory");
      expect(transport.stagedLaunchUnread("asking")).toBe(true);
      const said = await describeUnrunLaunch(transport, "asking");
      expect(said?.startsWith(`${UNRUN} The pane's last lines: `)).toBe(true);
      expect(said).toContain("bin/sh: No such file or directory");
      expect(said).toContain("Look at the pane with rig capture asking.");
      expect(await screen("asking")).not.toContain("LAUNCHED");

      expect(await transport.sendShellCommand("plain", "echo LAUNCHED")).toEqual({ ok: true });
      await until("plain", "\nLAUNCHED");
      expect(transport.stagedLaunchUnread("plain")).toBe(false);
      expect(await describeUnrunLaunch(transport, "plain")).toBeUndefined();
    } finally {
      try { await tm(["kill-server"]); } catch { /* already gone */ }
      // The unread launch script stays on disk by design; this fixture removes its own.
      const left = /'([^']+)'/.exec(transport.stagedLaunchTypedLine("asking") ?? "")?.[1];
      if (left) fs.rmSync(left, { force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
