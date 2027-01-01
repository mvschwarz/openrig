import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { TmuxAdapter, defaultTmuxFileOps } from "../src/adapters/tmux.js";
import { describeFailedLaunchScreen, describePaneTail, describeUnrunLaunch, withUnrunLaunch } from "../src/domain/unrun-launch.js";
import { hasTranscriptSecret, redactTranscriptContent } from "../src/domain/transcript-redaction.js";

const run = promisify(execFile);
const quote = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'";
let hasTmux = false;
try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); hasTmux = true; } catch { /* optional dependency */ }

const PRESENT = "OpenRig typed its launch line, and its launch script is still present, so OpenRig hasn't confirmed the pane's "
  + "shell ran it. The shell's startup may still be running or may have taken the typed line as input, or the script "
  + "may have run and failed to remove itself.";
// A surviving script isn't proof the line wasn't run: the message never says it wasn't.
const NOT_RUN_CLAIM = /hasn't run it|never ran|didn't run|wasn't run|still unread/;

// A long private key whose BEGIN line scrolled above the captured lines: its body and END line are in the capture, and the
// tail masks them, recognized from the closing marker. Built at run time, so no key-shaped literal sits in the source.
describe("a private key whose BEGIN line is outside the captured lines", () => {
  const body = Array.from({ length: 30 }, (_, i) => `${"MIIEv" + String.fromCharCode(65 + (i % 26))}${"Q".repeat(58)}`);
  const end = ["-----END", "PRIVATE", "KEY-----"].join(" ");
  it("masks its body and END line in the described error", async () => {
    // What tmux returns for the last 40 lines: no BEGIN line, the body, the END line and a prompt after it.
    const capture = [...body, end, "$ "].join("\n");
    const said = await describePaneTail({ capturePaneContent: vi.fn(async () => capture) }, "%3");
    for (const line of body) expect(said).not.toContain(line.slice(0, 20));
    expect(said).toContain("[REDACTED]");
    expect(said).not.toContain("-----END");
    const failed = await describeFailedLaunchScreen({ capturePaneContent: vi.fn(async () => capture) }, "seat@rig", "%3");
    for (const line of body) expect(failed).not.toContain(line.slice(0, 20));
  });
  // The same key in a JSON-serialized line, its lines broken with escaped "\\n": every chunk goes, in both quote paths.
  it("masks it when its lines break with escaped line breaks, on one line", async () => {
    const capture = `{"out":"${body.slice(0, 3).join("\\n")}\\n${end}\\n"}\n$ `;
    const said = await describePaneTail({ capturePaneContent: vi.fn(async () => capture) }, "%3");
    const failed = await describeFailedLaunchScreen({ capturePaneContent: vi.fn(async () => capture) }, "seat@rig", "%3");
    for (const text of [said, failed]) {
      expect(text).toContain("[REDACTED]");
      for (const line of body.slice(0, 3)) expect(text).not.toContain(line.slice(0, 20));
    }
  });
  // A long base64-alphabet run followed by other text before the marker: one bounded scan, not a rescan from each start.
  it("reads a long run with punctuation before the marker in bounded time", () => {
    const text = `${"A".repeat(40_000)}!${end}`;
    const started = Date.now();
    redactTranscriptContent(text);
    expect(Date.now() - started).toBeLessThan(500);
  });
  it("leaves a word before a bare marker, and plain text above it, as written", () => {
    expect(redactTranscriptContent(`docs say ${end} here`)).toBe(`docs say ${end} here`);
    expect(redactTranscriptContent(`ok\n${body[0]}\n${end}`)).toBe("ok\n[REDACTED]");
  });
  // The detector matches the redactor: a truncated key it masks is counted as a secret (a restore packet's redacted_secrets).
  it("is detected as a secret wherever it's masked, and a bare marker isn't", () => {
    expect(hasTranscriptSecret([...body.slice(0, 3), end].join("\n"))).toBe(true);
    expect(hasTranscriptSecret(`{"out":"${body.slice(0, 2).join("\\n")}\\n${end}"}`)).toBe(true);
    expect(hasTranscriptSecret(`docs say ${end} here`)).toBe(false);
  });
  // An encrypted traditional key has its Proc-Type and DEK-Info headers, then one blank line, then its body (RFC 1421). With
  // its BEGIN line scrolled out, the headers above that blank line go with the body. A blank line above anything else
  // still ends the key: base64 text never holds a blank line.
  it("masks an encrypted key's headers across the blank line above its body, and stops at a blank line above other text", () => {
    const headers = ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF"];
    expect(redactTranscriptContent(["$ cat key.pem", ...headers, "", ...body.slice(0, 3), end, "$ "].join("\n"))).toBe("$ cat key.pem\n[REDACTED]\n$ ");
    expect(redactTranscriptContent(["notes", "", ...body.slice(0, 2), end].join("\n"))).toBe("notes\n\n[REDACTED]");
    // The same across escaped line breaks, inside a JSON string: the IV and the body go. The Proc-Type line shares its line with
    // the field's opening quote, so it isn't a whole header line; its text is the fixed "4,ENCRYPTED", no key material.
    const json = `{"out":"${[...headers, "", ...body.slice(0, 2), end].join("\\n")}"}`;
    const masked = redactTranscriptContent(json);
    expect(masked).toBe(`{"out":"Proc-Type: 4,ENCRYPTED\\n[REDACTED]"}`);
    expect(masked).not.toContain("0123456789ABCDEF");
  });
  it("leaves a hash, a commit, a path and an id with no key marker as written", () => {
    const plain = ["sha256 " + "ab".repeat(32), "commit 0f0e0d0c0b0a09080706050403020100ffeeddcc", "/home/ann/work/notes/a.md", "id 01KDW4TWF09TDHYYK6MJN5K21B"].join("\n");
    expect(redactTranscriptContent(plain)).toBe(plain);
  });
});

describe("describeUnrunLaunch (#4347)", () => {
  it("says the launch script is still present and quotes the pane's last lines, without saying which possibility holds", async () => {
    const capturePaneContent = vi.fn(async () => "first\n\nWould you like to update? [Y/n] /\n$ bin/sh '/tmp/x'\nbash: bin/sh: No such file or directory\n\n$ \n");
    const said = await describeUnrunLaunch({ stagedLaunchUnread: () => true, capturePaneContent }, "seat@rig", "%3");
    expect(said).toBe(`${PRESENT} The pane's last lines: "first" / "Would you like to update? [Y/n] /" / "$ bin/sh '/tmp/x'" / `
      + `"bash: bin/sh: No such file or directory" / "$". Look at the pane with rig capture seat@rig.`);
    expect(said).not.toMatch(NOT_RUN_CLAIM);
    // The pane it reads is the bound one, when there is one.
    expect(capturePaneContent).toHaveBeenCalledWith("%3", 40, { joinWrappedLines: true });
  });

  it("keeps the last five non-blank lines and shortens a long one", async () => {
    const lines = Array.from({ length: 8 }, (_, i) => `line ${i}`).concat("x".repeat(200));
    const said = await describeUnrunLaunch({ stagedLaunchUnread: () => true, capturePaneContent: async () => lines.join("\n") }, "s");
    expect(said).toContain(`The pane's last lines: "line 4" / "line 5" / "line 6" / "line 7" / "${"x".repeat(160)}…".`);
  });

  it("says the screen showed no text when the capture worked but was blank, and couldn't be read only when it failed", async () => {
    // A pane showing nothing captures as blank lines (tmux prints one per row); that's a reading, not a failure.
    const blank = await describeUnrunLaunch({ stagedLaunchUnread: () => true, capturePaneContent: async () => "\n\n   \n\n" }, "s");
    expect(blank).toBe(`${PRESENT} The pane's screen showed no text. Look at the pane with rig capture s.`);
    // capturePaneContent answers null when the capture failed (a missing pane or session included), or it may throw.
    const unreadable = `${PRESENT} The pane's screen couldn't be read (the pane or its shell may have exited). Look at the pane with rig capture s.`;
    expect(await describeUnrunLaunch({ stagedLaunchUnread: () => true, capturePaneContent: async () => null }, "s")).toBe(unreadable);
    expect(await describeUnrunLaunch({ stagedLaunchUnread: () => true, capturePaneContent: async () => { throw new Error("gone"); } }, "s")).toBe(unreadable);
  });

  it("joins the diagnosis as another sentence, without doubling a period", () => {
    expect(withUnrunLaunch("Waiting to confirm the new Claude process in this pane.", "Diagnosis.")).toBe("Waiting to confirm the new Claude process in this pane. Diagnosis.");
    expect(withUnrunLaunch("readiness timeout", "Diagnosis.")).toBe("readiness timeout. Diagnosis.");
    expect(withUnrunLaunch("Is it ready? ", "Diagnosis.")).toBe("Is it ready? Diagnosis.");
    expect(withUnrunLaunch("readiness timeout", undefined)).toBe("readiness timeout");
  });

  it("says nothing when the script is gone, nothing was staged, or there's no session", async () => {
    const capturePaneContent = vi.fn(async () => "x");
    expect(await describeUnrunLaunch({ stagedLaunchUnread: () => false, capturePaneContent }, "s")).toBeUndefined();
    expect(await describeUnrunLaunch({ capturePaneContent }, "s")).toBeUndefined();
    expect(await describeUnrunLaunch({ stagedLaunchUnread: () => true, capturePaneContent }, undefined)).toBeUndefined();
    expect(capturePaneContent).not.toHaveBeenCalled();
  });
});

// Real tmux, OpenRig's own typed launch (TmuxAdapter.sendShellCommand), a private server. Three shells:
// - one whose startup asks a one-key question, as some shell frameworks' update checks do: the question takes the line's
//   first byte, the shell runs the rest as a command, and the launch never runs;
// - the same shell without the question: the launch runs and its script removes itself, so nothing is said;
// - a shell that runs the launch while its script can't remove itself (its folder is read-only): the script stays, and
//   the message must not claim the launch didn't run.
describe.skipIf(!hasTmux || process.platform === "win32")("a typed launch and its staged script (#4347, real tmux)", () => {
  const fixture = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "unrun-launch-"));
    const socket = path.join(root, "tmux");
    // Interactive fixture shells must not save history into a root being removed during teardown.
    const env = { HOME: root, HISTFILE: "/dev/null", PATH: process.env.PATH!, TMPDIR: root, TERM: "xterm-256color" };
    const tm = async (args: string[]) => (await run("tmux", ["-S", socket, "-f", "/dev/null", ...args], { env, timeout: 5000 })).stdout;
    const exec = async (command: string) => {
      if (!command.startsWith("tmux ")) throw new Error("Unexpected fixture command");
      return (await run("/bin/sh", ["-c", command.replace(/^tmux /, `tmux -S ${quote(socket)} -f /dev/null `)], { env, timeout: 5000 })).stdout;
    };
    const screen = async (name: string) => tm(["capture-pane", "-p", "-t", `=${name}:`]);
    const until = async (name: string, text: string) => {
      for (let i = 0; i < 200; i++) {
        if ((await screen(name)).includes(text)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`${name} never showed ${JSON.stringify(text)}:\n${await screen(name)}`);
    };
    const shell = async (name: string, rcText: string) => {
      const rc = path.join(root, `${name}-rc`);
      fs.writeFileSync(rc, `PS1='ready$ '\n${rcText}`);
      await tm(["new-session", "-d", "-s", name, "-x", "160", "-y", "40", `/bin/bash --noprofile --rcfile ${quote(rc)} -i`]);
    };
    return { root, tm, exec, screen, until, shell };
  };

  it("leaves the launch unconfirmed and names it, where a shell that asks nothing runs it", async () => {
    const f = fixture();
    const transport = new TmuxAdapter(f.exec);
    try {
      await f.shell("asking", "read -r -n 1 -p 'Update now? [Y/n] ' answer\necho\n");
      await f.shell("plain", "");
      await f.until("asking", "Update now? [Y/n]");
      await f.until("plain", "ready$");

      expect(await transport.sendShellCommand("asking", "echo LAUNCHED")).toEqual({ ok: true });
      // The question took the "/" of "/bin/sh '<script>'"; the shell ran what was left.
      await f.until("asking", "bin/sh: No such file or directory");
      expect(transport.stagedLaunchUnread("asking")).toBe(true);
      const said = await describeUnrunLaunch(transport, "asking");
      expect(said?.startsWith(`${PRESENT} The pane's last lines: `)).toBe(true);
      expect(said).toContain("bin/sh: No such file or directory");
      expect(said).toContain("Look at the pane with rig capture asking.");
      expect(await f.screen("asking")).not.toContain("LAUNCHED");
      // The session is gone while its script is still there: tmux can't capture it, and the message says it may have exited.
      await f.tm(["kill-session", "-t", "=asking"]);
      expect(transport.stagedLaunchUnread("asking")).toBe(true);
      expect(await describeUnrunLaunch(transport, "asking")).toBe(
        `${PRESENT} The pane's screen couldn't be read (the pane or its shell may have exited). Look at the pane with rig capture asking.`);

      expect(await transport.sendShellCommand("plain", "echo LAUNCHED")).toEqual({ ok: true });
      await f.until("plain", "\nLAUNCHED");
      expect(transport.stagedLaunchUnread("plain")).toBe(false);
      expect(await describeUnrunLaunch(transport, "plain")).toBeUndefined();
    } finally {
      try { await f.tm(["kill-server"]); } catch { /* already gone */ }
      // The unconfirmed launch script stays on disk by design; this fixture removes its own.
      const left = /'([^']+)'/.exec(transport.stagedLaunchTypedLine("asking") ?? "")?.[1];
      if (left) fs.rmSync(left, { force: true });
      fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Root ignores the read-only folder, so the script would remove itself there.
  it.skipIf(process.getuid?.() === 0)("makes no claim that the launch didn't run when its script ran but couldn't remove itself", async () => {
    const f = fixture();
    const locked = path.join(f.root, "locked");
    fs.mkdirSync(locked);
    const files = defaultTmuxFileOps();
    let n = 0;
    // The launch script (the first temporary file) is written, then its folder is made read-only before the line is
    // typed: the script's own cleanup fails. The paste buffer's file, written next, goes elsewhere.
    const transport = new TmuxAdapter(f.exec, { ...files,
      tmpName: () => n++ === 0 ? path.join(locked, "launch.sh") : path.join(f.root, `buffer-${n}`),
      writeFile: async (p, content, options) => {
        await files.writeFile(p, content, options);
        if (path.dirname(p) === locked) fs.chmodSync(locked, 0o555);
      } });
    try {
      await f.shell("cleanup", "");
      await f.until("cleanup", "ready$");
      expect(await transport.sendShellCommand("cleanup", "echo LAUNCHED")).toEqual({ ok: true });
      await f.until("cleanup", "\nLAUNCHED");
      // The launch ran, and its script is still there.
      expect(transport.stagedLaunchUnread("cleanup")).toBe(true);
      const said = await describeUnrunLaunch(transport, "cleanup");
      expect(said?.startsWith(`${PRESENT} The pane's last lines: `)).toBe(true);
      expect(said).toContain('"LAUNCHED"');
      expect(said).not.toMatch(NOT_RUN_CLAIM);
    } finally {
      fs.chmodSync(locked, 0o755);
      try { await f.tm(["kill-server"]); } catch { /* already gone */ }
      fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // #5222: a credential printed wider than the pane wraps at its edge, and the tail still masks it whole.
  it("masks a credential the pane wrapped at its edge, quoting no piece of it", async () => {
    const f = fixture();
    const transport = new TmuxAdapter(f.exec);
    // Built at run time, so no credential-shaped literal sits in the source.
    const token = ["ghp", "B".repeat(36)].join("_");
    try {
      const rc = path.join(f.root, "narrow-rc");
      fs.writeFileSync(rc, `PS1='ready$ '\nprintf 'export GITHUB_TOKEN=%s\\n' '${token}'\n`);
      await f.tm(["new-session", "-d", "-s", "narrow", "-x", "30", "-y", "10", `/bin/bash --noprofile --rcfile ${quote(rc)} -i`]);
      await f.until("narrow", "ready$");
      // A plain capture shows the 60-character line as two 30-column rows, so the token is split there.
      expect(await f.screen("narrow")).not.toContain(token);
      const said = await describePaneTail(transport, "narrow");
      expect(said).toContain('"export GITHUB_TOKEN=[REDACTED]"');
      for (const piece of ["ghp_", "B".repeat(16)]) expect(said).not.toContain(piece);
    } finally {
      try { await f.tm(["kill-server"]); } catch { /* already gone */ }
      fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // A successor that didn't become ready, with no launch script left, quotes its pane through the same masked read.
  it("a successor's failed start quotes its pane masked too, a wrapped credential included", async () => {
    const f = fixture();
    const transport = new TmuxAdapter(f.exec);
    const token = ["ghp", "C".repeat(36)].join("_");
    try {
      const rc = path.join(f.root, "narrow-rc");
      fs.writeFileSync(rc, `PS1='ready$ '\nprintf 'export GITHUB_TOKEN=%s\\n' '${token}'\n`);
      await f.tm(["new-session", "-d", "-s", "narrow", "-x", "30", "-y", "10", `/bin/bash --noprofile --rcfile ${quote(rc)} -i`]);
      await f.until("narrow", "ready$");
      const failed = await describeFailedLaunchScreen(transport, "narrow");
      expect(failed).toContain('"export GITHUB_TOKEN=[REDACTED]"');
      for (const piece of ["ghp_", "C".repeat(16)]) expect(failed).not.toContain(piece);
    } finally {
      try { await f.tm(["kill-server"]); } catch { /* already gone */ }
      fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
