import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, chmodSync, existsSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { HistoryQuery } from "../src/domain/history-query.js";
import {
  startTranscriptRotation,
  stopTranscriptRotation,
  clearAllTranscriptRotationsForTest,
} from "../src/domain/transcript-rotation.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

describe("TranscriptStore", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "transcript-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("getTranscriptPath", () => {
    it("returns deterministic {root}/{rigName}/{sessionName}.log", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const path = store.getTranscriptPath("my-rig", "dev-impl@my-rig");
      expect(path).toBe(join(tmpDir, "my-rig", "dev-impl@my-rig.log"));
    });
  });

  describe("ensureTranscriptDir", () => {
    it("creates nested directory structure and returns true", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const result = store.ensureTranscriptDir("my-rig");
      expect(result).toBe(true);
      expect(existsSync(join(tmpDir, "my-rig"))).toBe(true);
    });

    it("returns false on permission error without throwing", () => {
      const readonlyDir = join(tmpDir, "readonly");
      mkdirSync(readonlyDir);
      chmodSync(readonlyDir, 0o444);
      const store = new TranscriptStore({ transcriptsRoot: join(readonlyDir, "nested") });
      const result = store.ensureTranscriptDir("my-rig");
      expect(result).toBe(false);
      // Restore permissions for cleanup
      chmodSync(readonlyDir, 0o755);
    });
  });

  describe("writeBoundaryMarker", () => {
    it("keeps a boundary after an unterminated transcript through the next capture", async () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const session = "dev-impl@my-rig";
      store.ensureTranscriptDir("my-rig");
      const file = store.getTranscriptPath("my-rig", session);
      writeFileSync(file, "prior output");
      expect(store.writeBoundaryMarker("my-rig", session, "restore")).toBe(true);
      const adapter = { capturePaneContent: vi.fn(async () => "successor output\n") };
      try {
        startTranscriptRotation(adapter as unknown as TmuxAdapter, session, file, { lines: 20, pollIntervalMs: 60_000 });
        await vi.waitFor(() => expect(readFileSync(file, "utf8")).toContain("successor output"));
        expect(readFileSync(file, "utf8")).toMatch(/^--- SESSION BOUNDARY: restore at .* ---\nsuccessor output\n$/);
        const history = new HistoryQuery({ transcriptsRoot: tmpDir, exec: async () => ({ stdout: "", exitCode: 1 }) });
        expect((await history.searchSeat("my-rig", session, "successor")).hits[0]?.generation).toBe(2);
      } finally {
        stopTranscriptRotation(session);
      }
    });

    it.each([
      ["an unterminated transcript", "prior output", "prior output\n"],
      ["a newline-terminated transcript", "prior output\n", "prior output\n"],
      ["an empty transcript", "", ""],
    ])("writes a recognizable boundary after %s", async (_label, initial, prefix) => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const file = store.getTranscriptPath("my-rig", "dev-impl@my-rig");
      writeFileSync(file, initial);
      expect(store.writeBoundaryMarker("my-rig", "dev-impl@my-rig", "restore")).toBe(true);
      const withMarker = readFileSync(file, "utf8");
      expect(withMarker.startsWith(`${prefix}--- SESSION BOUNDARY:`)).toBe(true);
      writeFileSync(file, `${withMarker}successor output\n`);
      const history = new HistoryQuery({ transcriptsRoot: tmpDir, exec: async () => ({ stdout: "", exitCode: 1 }) });
      const result = await history.searchSeat("my-rig", "dev-impl@my-rig", "successor");
      expect(result.generations).toBe(2);
      expect(result.hits).toEqual([{ generation: 2, text: "successor output" }]);
    });

    it("appends marker with ISO timestamp to file and returns true", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      // Create an existing transcript file with prior content
      const filePath = store.getTranscriptPath("my-rig", "dev-impl@my-rig");
      writeFileSync(filePath, "prior content\n");

      const result = store.writeBoundaryMarker("my-rig", "dev-impl@my-rig", "restored from snapshot abc123");
      expect(result).toBe(true);

      const content = readFileSync(filePath, "utf-8");
      expect(content).toContain("prior content\n");
      expect(content).toMatch(/--- SESSION BOUNDARY: restored from snapshot abc123 at \d{4}-\d{2}-\d{2}T/);
      expect(content).toMatch(/---\n$/);
    });

    it("returns false on filesystem error without throwing", () => {
      // V1 pre-release Item 1: writeBoundaryMarker now mkdir's its
      // parent on demand so a fresh rig directory is no longer a fail
      // case. The remaining error path is mkdir running into a regular
      // file where it expected a directory — reproducible cross-
      // platform without permission-quirk tricks.
      const collisionPath = join(tmpDir, "rig-name-collision");
      writeFileSync(collisionPath, "regular file in the way");
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const result = store.writeBoundaryMarker("rig-name-collision", "dev-impl@my-rig", "test");
      expect(result).toBe(false);
    });
  });

  describe("stripAnsi", () => {
    it("removes ANSI escape sequences from spike doc examples", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const raw = "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m  \x1b[0m\x1b[27m\x1b[24m\x1b[Juser@example.test /tmp % \x1b[K\x1b[?2004hecho 'test'\x1b[?2004l";
      const stripped = store.stripAnsi(raw);
      expect(stripped).not.toContain("\x1b[");
      expect(stripped).toContain("user@example.test /tmp %");
      expect(stripped).toContain("echo 'test'");
    });

    it("preserves readability for real TUI cursor-motion output", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const raw = "\x1b[38;5;231m⏺\x1b[1C\x1b[39mTRANSCRIPT PROBE\x1b[1CACK\x1b[1C2026-03-31\r\x1b[2B\x1b[38;5;174m✳\x1b[39m \x1b[38;5;174mSchlepping… \x1b[39m                                                                   \r\x1b[1B   \r\x1b[2B\x1b[38;5;246m❯\u00a0\x1b[39m\x1b[7m \x1b[27m               \r\n\x1b]0;✳ Restore protocol start and read inventory\u0007\r\n\x1b[2C\x1b[38;5;246mesc\x1b[1Cto\x1b[1Cinterrupt\x1b[39m";
      const stripped = store.stripAnsi(raw);
      expect(stripped).toContain("TRANSCRIPT PROBE ACK 2026-03-31");
      expect(stripped).toContain("esc to interrupt");
      expect(stripped).not.toContain("\x1b");
      expect(stripped).not.toContain("]0;");
    });

    it("removes shell redraw noise from real transcript capture", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const raw = "printf 'TRACK_A_SMOKE_LINE\\nPNS-T06 marker\\n'\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m                                                                               \r  \r\r\x1b[0m\x1b[27m\x1b[24m\x1b[Juser@example.test rigged % \x1b[K\x1b[?2004hp\bprintf 'TRACK_A_SMOKE_LINE\\nPNS-T06 marker\\n'";
      const stripped = store.stripAnsi(raw);
      expect(stripped).toContain("user@example.test rigged %");
      expect(stripped).toContain("printf 'TRACK_A_SMOKE_LINE\\nPNS-T06 marker\\n'");
      expect(stripped).not.toContain("pprintf");
      expect(stripped).not.toContain("\b");
      expect(stripped).not.toContain("\x1b");
    });
  });

  describe("enabled: false", () => {
    it("skips write operations but path resolution still works", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir, enabled: false });
      expect(store.enabled).toBe(false);
      // Path resolution still works
      expect(store.getTranscriptPath("my-rig", "dev@my-rig")).toBe(join(tmpDir, "my-rig", "dev@my-rig.log"));
      // Write operations return false/skip
      expect(store.ensureTranscriptDir("my-rig")).toBe(false);
      expect(store.writeBoundaryMarker("my-rig", "dev@my-rig", "test")).toBe(false);
      // Directory was NOT created
      expect(existsSync(join(tmpDir, "my-rig"))).toBe(false);
    });
  });

  describe("path traversal safety", () => {
    it("rig name '..' does not resolve outside transcript root", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const path = store.getTranscriptPath("..", "dev@rig");
      // Path must stay under the root, not resolve to parent
      expect(path.startsWith(tmpDir + "/")).toBe(true);
    });

    it("ensureTranscriptDir with '..' rig name returns false", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const result = store.ensureTranscriptDir("..");
      expect(result).toBe(false);
    });
  });

  describe("readTail", () => {
    it("returns null on missing file without throwing", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const result = store.readTail("my-rig", "nonexistent-session", 10);
      expect(result).toBeNull();
    });

    it("returns last N lines with ANSI stripped", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(filePath, "line1\nline2\nline3\n\x1b[1mline4\x1b[0m\nline5\n");

      const result = store.readTail("my-rig", "dev@my-rig", 3);
      expect(result).not.toBeNull();
      const lines = result!.split("\n").filter(Boolean);
      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe("line3");
      expect(lines[1]).toBe("line4"); // ANSI stripped
      expect(lines[2]).toBe("line5");
    });

    it("strips shell prompt prefixes from tailed transcript lines", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        "user@example.test rigged % echo SEND_ALPHA_OK\nSEND_ALPHA_OK\nuser@example.test rigged % \n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 5);

      expect(result).toBe("echo SEND_ALPHA_OK\nSEND_ALPHA_OK\n");
    });

    it("drops bare shell prompt lines from tailed transcript output", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        "echo OPS_SHELL_READY\n%\nuser@example.test rigged % \nuser@example.test rigged % echo RIG_BROADCAST_OK\nRIG_BROADCAST_OK\n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 10);

      expect(result).toBe("echo OPS_SHELL_READY\necho RIG_BROADCAST_OK\nRIG_BROADCAST_OK\n");
    });

    it("cleans a short transcript only once when the whole file fits in the first tail", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      writeFileSync(store.getTranscriptPath("my-rig", "dev@my-rig"), "build complete\n%\n");
      const strip = vi.spyOn(store, "stripAnsi");
      expect(store.readTail("my-rig", "dev@my-rig", 50)).toBe("build complete\n");
      expect(strip).toHaveBeenCalledTimes(1);
    });

    it("preserves terse legitimate output lines during tail cleanup", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        "user@example.test rigged % echo ACK\nACK\nuser@example.test rigged % \n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 5);

      expect(result).toBe("echo ACK\nACK\n");
    });

    it("normalizes carriage-return prompt redraws before filtering shell prompt lines", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        "echo DEV_ALPHA_READY\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m\r  \r\r\x1b[0m\x1b[27m\x1b[24m\x1b[Juser@example.test rigged % \x1b[K\x1b[?2004hecho DEV_ALPHA_READY\x1b[?2004l\r\r\nDEV_ALPHA_READY\n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 10);

      expect(result).toBe("echo DEV_ALPHA_READY\nDEV_ALPHA_READY\n");
    });

    it("removes prompt redraw duplicates after filtering status lines", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      writeFileSync(
        store.getTranscriptPath("my-rig", "dev@my-rig"),
        "Checking for updates\necho READY%\necho READY\nREADY\n",
      );

      expect(store.readTail("my-rig", "dev@my-rig", 10)).toBe("echo READY\nREADY\n");
    });

    it("preserves percent-ending output when an earlier line matches its prefix", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      writeFileSync(
        store.getTranscriptPath("my-rig", "dev@my-rig"),
        "Checking for updates\n? for shortcuts\nStep 1\nProgress 50\nProgress 50%\nDone\n",
      );

      expect(store.readTail("my-rig", "dev@my-rig", 10)).toBe("Step 1\nProgress 50\nProgress 50%\nDone\n");
    });

    it("drops TUI chrome and redraw fragments from transcript tails", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        [
          "❯",
          "  ? for shortcuts",
          "  Round 2 drill from dev1-impl2@rigged-buildout",
          "❯ Round 2 drill from dev1-impl2@rigged-buildout",
          "· Quantumizing…",
          "───────────────────────────────────────────────────────────── rev1-r1@rigged-buildout ──",
          "  esc to interrupt",
          "✢",
          "✳",
          "✶",
          "✻",
          "✽",
          "  Q",
          "✻  u",
          "    a",
          "  Q  n",
          "✶  u  t",
          "    a  u",
          "✳    n  m",
          "      t  i",
          "✢      u  z",
          "        m  i",
          "·        i  n",
          "          z  g",
          "           i  …",
          "⏺ Acknowledged. I see impl2's round 2 drill is running — their capture showed them",
          "  executing rig whoami --json when I captured their pane.",
        ].join("\n") + "\n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 20);

      expect(result).toContain("Round 2 drill from dev1-impl2@rigged-buildout");
      expect(result).toContain("Quantumizing…");
      expect(result).toContain("Acknowledged. I see impl2's round 2 drill is running");
      expect(result).not.toContain("? for shortcuts");
      expect(result).not.toContain("esc to interrupt");
      expect(result).not.toContain("rev1-r1@rigged-buildout ──");
      expect(result).not.toContain("\n✢\n");
      expect(result).not.toContain("Q  n");
      expect(result).not.toContain("u  z");
    });

    it("removes orphaned cursor-motion fragments that survive without the ESC byte", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        [
          "ok the current transcript snippet im looking at looks like this, it seems",
          "like i should have spent a bit more time making sure the transcript was a",
          "bit more cleaned up when we shipped v1 of rig transcript.  [2CHonest",
          "[1Cframing: [1Cadding [1Cthe [1Cpack [1Cis [1Cmy [1Cdefault [1Cpattern",
          "[1Cfrom [1Cthe [1Ctwo [1Cprior",
          "[2Csuccessions; [1Cit's [1Chow [1CI [1Cstructured [1Clead2 [1C+ [1Corch-lead2",
          "[2Cif [1Cyou [1Cwant [1Cminimal-wrapper [1Cfor [1Ca [1Cfresh-spawn [1Cnon-successor,",
          "[2Cstrip [1Cit [1Cdown. [1CYour [1Ccall",
          "[3Cconfirming [1Cthe [1Corder?",
        ].join("\n") + "\n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 20);

      expect(result).toContain("Honest");
      expect(result).toContain("confirming");
      expect(result).not.toContain("[1C");
      expect(result).not.toContain("[2C");
      expect(result).not.toContain("[3C");
    });

    it("drops repeated model status overlays from transcript tails", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        [
          "  ⏵⏵ accept edits on (shift+tab to cycle)                 new task? /clear to save 248.6k tokens",
          "                                                                            Checking for updates",
          "  1 background terminal running · /ps to view · /stop to close",
          "  gpt-5.4 xhigh fast · Context [█▏   ] · ~/.openrig/shared-docs/rigs/kernel",
          "OpenRig session identity:",
          "- rig: kernel",
          "- member: advisor-lead3",
          "real transcript content should survive",
        ].join("\n") + "\n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 20);

      expect(result).toContain("OpenRig session identity:");
      expect(result).toContain("real transcript content should survive");
      expect(result).not.toContain("accept edits on");
      expect(result).not.toContain("Checking for updates");
      expect(result).not.toContain("background terminal running");
      expect(result).not.toContain("gpt-5.4 xhigh fast");
    });

    it("preserves legitimate transcript sentences that mention overlay phrases", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        [
          "Please accept edits on this proposal only after review.",
          "The phrase background terminal running appears here as quoted text.",
          "We were discussing the gpt-5.4 xhigh fast footer format yesterday.",
        ].join("\n") + "\n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 20);

      expect(result).toContain("Please accept edits on this proposal only after review.");
      expect(result).toContain("The phrase background terminal running appears here as quoted text.");
      expect(result).toContain("We were discussing the gpt-5.4 xhigh fast footer format yesterday.");
    });

    it("drops startup splash/header lines from Claude Code and Codex sessions", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        [
          "Claude Code v2.1.101",
          "Opus 4.6 (Claude Max)",
          "Opus 5.5 with high effort · Claude Max",
          "╭───────────────────────────────────────╮",
          "│ >_ OpenAI Codex (v0.120.0)            │",
          "│                                       │",
          "│ model:     gpt-5.4   /model to change │",
          "│ directory: ~/code/openrig             │",
          "╰───────────────────────────────────────╯",
          "real semantic transcript content should survive",
          "and this line too",
        ].join("\n") + "\n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 20);

      expect(result).toContain("real semantic transcript content should survive");
      expect(result).toContain("and this line too");
      // Branded headers removed
      expect(result).not.toContain("Claude Code v2.1.101");
      expect(result).not.toContain("Opus 4.6");
      expect(result).not.toContain("Opus 5.5");
      expect(result).not.toContain("OpenAI Codex");
      // Box-wrapped inner lines removed (model/directory/blank rows inside │...│)
      expect(result).not.toContain("model:");
      expect(result).not.toContain("directory:");
      expect(result).not.toContain("╭");
      expect(result).not.toContain("╰");
    });

    it("preserves legitimate sentences that mention startup splash strings", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        [
          "Claude Code v2.1.101 reproduced it.",
          "Opus 4.6 was used for this run.",
          "Codex now reads v1.2 files.",
          "I was running Claude Code v2.1.101 when the bug appeared.",
          "The Opus 4.6 model performed well on the benchmark.",
          "We tested against OpenAI Codex (v0.120.0) for comparison.",
        ].join("\n") + "\n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 20);

      expect(result).toContain("Claude Code v2.1.101 reproduced it.");
      expect(result).toContain("Opus 4.6 was used for this run.");
      expect(result).toContain("Codex now reads v1.2 files.");
      expect(result).toContain("I was running Claude Code v2.1.101 when the bug appeared.");
      expect(result).toContain("The Opus 4.6 model performed well on the benchmark.");
      expect(result).toContain("We tested against OpenAI Codex (v0.120.0) for comparison.");
    });

    it("preserves standalone model/directory output lines without box-drawing wrappers", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        [
          "model: claude-opus-4-6",
          "directory: /Users/admin/code/projects/openrig",
          "The model configuration is set correctly.",
        ].join("\n") + "\n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 20);

      // Standalone model:/directory: without box wrappers survive —
      // they could be legitimate command output or log entries
      expect(result).toContain("model: claude-opus-4-6");
      expect(result).toContain("directory: /Users/admin/code/projects/openrig");
      expect(result).toContain("The model configuration is set correctly.");
    });

    it("preserves literal cursor-fragment tokens when they are mentioned as data", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        [
          "The artifact looked like literal [2C and [1C tokens in the transcript.",
          "That exact text should survive cleanup.",
        ].join("\n") + "\n",
      );

      const result = store.readTail("my-rig", "dev@my-rig", 20);

      expect(result).toContain("literal [2C and [1C tokens");
      expect(result).toContain("That exact text should survive cleanup.");
    });
  });

  describe("grep", () => {
    it.each(["\n", ""])("preserves long matching lines across chunks (ending %j)", async (ending) => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      // Numbered sections catch lost or reordered chunks; multibyte characters
      // straddle the reader's 64 KiB boundaries.
      const long = Array.from({ length: 10000 }, (_, i) => `${i}:é中😀`).join("|");
      const first = `MATCH first ${long}`;
      const last = `MATCH last ${long}`;
      writeFileSync(store.getTranscriptPath("my-rig", "dev@my-rig"),
        `ignored\n\x1b[32m${first}\x1b[0m\nignored ${long}\nMATCH short\n${last}${ending}`);
      expect(await store.grep("my-rig", "dev@my-rig", "^MATCH")).toEqual([first, "MATCH short", last]);
      expect(await store.grep("my-rig", "dev@my-rig", "not present")).toEqual([]);
    });

    it("returns matching lines with ANSI stripped", async () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(filePath, "hello world\n\x1b[1mdecision made\x1b[0m\nfoo bar\ndecision final\n");

      const result = await store.grep("my-rig", "dev@my-rig", "decision");
      expect(result).not.toBeNull();
      expect(result).toHaveLength(2);
      expect(result![0]).toBe("decision made"); // ANSI stripped
      expect(result![1]).toBe("decision final");
    });

    it("matches against stripped logical lines from noisy shell capture", async () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("my-rig");
      const filePath = store.getTranscriptPath("my-rig", "dev@my-rig");
      writeFileSync(
        filePath,
        "printf 'TRACK_A_SMOKE_LINE\\nPNS-T06 marker\\n'\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m                                                                                \r  \r\r\x1b[0m\x1b[27m\x1b[24m\x1b[Juser@example.test rigged % \x1b[K\x1b[?2004hprintf 'TRACK_A_GROWTH_LINE\\\\n'\n",
      );

      const result = await store.grep("my-rig", "dev@my-rig", "TRACK_A_GROWTH_LINE");
      expect(result).toEqual(["printf 'TRACK_A_GROWTH_LINE\\\\n'"]);
    });

    it("returns null on missing file without throwing", async () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      const result = await store.grep("my-rig", "nonexistent", "pattern");
      expect(result).toBeNull();
    });
  });

  describe("large file performance", () => {
    function writeLargeTranscript(filePath: string, totalLines: number, markerEvery: number) {
      const chunks: string[] = [];
      for (let i = 0; i < totalLines; i++) {
        if (i > 0 && i % markerEvery === 0) {
          chunks.push(`MARKER_LINE_${i}`);
        } else {
          chunks.push(`line ${i}: ${"x".repeat(80)}`);
        }
      }
      writeFileSync(filePath, chunks.join("\n") + "\n");
    }

    it("readTail returns enough lines even when most raw lines are prompt noise", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("noisy-rig");
      const filePath = store.getTranscriptPath("noisy-rig", "dev@noisy-rig");
      // 8 prompt noise lines + 2 real lines
      const lines = [
        "user@example.test rigged % ",
        "user@example.test rigged % ",
        "KEEP_ONE",
        "user@example.test rigged % ",
        "user@example.test rigged % ",
        "user@example.test rigged % ",
        "user@example.test rigged % ",
        "user@example.test rigged % ",
        "user@example.test rigged % ",
        "KEEP_TWO",
      ];
      writeFileSync(filePath, lines.join("\n") + "\n");
      const result = store.readTail("noisy-rig", "dev@noisy-rig", 2);
      expect(result).toContain("KEEP_ONE");
      expect(result).toContain("KEEP_TWO");
    });

    it.each(["\n", ""])("readTail keeps a complete long line before prompt noise (ending %j)", (ending) => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("long-rig");
      const filePath = store.getTranscriptPath("long-rig", "dev@long-rig");
      const output = JSON.stringify({ result: "é".repeat(10_000) });
      // One output line and seven prompts fill the initial eight-line read.
      // The last 16 KiB begins inside the output, not at its start.
      writeFileSync(filePath, ["earlier output", output, ...Array(7).fill("user@example.test rigged %")].join("\n") + ending);

      expect(store.readTail("long-rig", "dev@long-rig", 1)).toBe(output + "\n");
    });

    it.each(["\n", ""])("readTail preserves a megabyte line across many UTF-8 chunks (ending %j)", (ending) => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("long-rig");
      const filePath = store.getTranscriptPath("long-rig", "dev@long-rig");
      const output = JSON.stringify({ result: Array.from({ length: 64 }, (_, i) => `${i}:${"é界🙂".repeat(1800)}`).join("") });
      writeFileSync(filePath, ["earlier output", output, ...Array(7).fill("user@example.test rigged %")].join("\n") + ending);

      expect(store.readTail("long-rig", "dev@long-rig", 1)).toBe(output + "\n");
    });

    it("readTail handles multibyte UTF-8 characters at chunk boundaries", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("utf8-rig");
      const filePath = store.getTranscriptPath("utf8-rig", "dev-tail@utf8-rig");
      // Write enough padding to push the multibyte char near a chunk boundary
      const padding = "X".repeat(16 * 1024 - 5); // just before 16KB boundary
      writeFileSync(filePath, padding + "\ncafé résumé\nlast line\n");
      const result = store.readTail("utf8-rig", "dev-tail@utf8-rig", 2);
      expect(result).not.toBeNull();
      expect(result).toContain("café");
      expect(result).toContain("last line");
    });

    it("grep matches multibyte UTF-8 characters correctly", async () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("utf8-rig");
      const filePath = store.getTranscriptPath("utf8-rig", "dev@utf8-rig");
      // Write lines with multibyte characters
      writeFileSync(filePath, "hello world\ncafé résumé\nnormal line\nüber important\n");
      const result = await store.grep("utf8-rig", "dev@utf8-rig", "é");
      expect(result).not.toBeNull();
      expect(result!.length).toBe(1);
      expect(result![0]).toContain("café");
    });

    it("readTail on large file returns correct last N lines without reading entire file", () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("big-rig");
      const filePath = store.getTranscriptPath("big-rig", "dev@big-rig");
      writeLargeTranscript(filePath, 50000, 10000);

      const result = store.readTail("big-rig", "dev@big-rig", 5);
      expect(result).not.toBeNull();
      const lines = result!.split("\n").filter(Boolean);
      expect(lines.length).toBeLessThanOrEqual(5);
      expect(lines.length).toBeGreaterThan(0);
      // Last lines should be from the end of the file
      expect(lines[lines.length - 1]).toContain("49999");
    });

    it("grep on large file returns only matching lines without loading entire file", async () => {
      const store = new TranscriptStore({ transcriptsRoot: tmpDir });
      store.ensureTranscriptDir("big-rig");
      const filePath = store.getTranscriptPath("big-rig", "dev@big-rig");
      writeLargeTranscript(filePath, 50000, 10000);

      const result = await store.grep("big-rig", "dev@big-rig", "MARKER_LINE");
      expect(result).not.toBeNull();
      // Should find markers at 10000, 20000, 30000, 40000
      expect(result!.length).toBe(4);
      expect(result![0]).toBe("MARKER_LINE_10000");
      expect(result![3]).toBe("MARKER_LINE_40000");
    });
  });
});

// Hotfix addendum (r1 finding on candidate 753591407): the unchanged-content
// write-suppression freezes the transcript file mtime on an idle seat, so a
// health signal that reads mtime would falsely report capture_stale while
// capture is running fine every tick. getIngestHealth must read the rotation's
// in-memory last-capture time (mtime fallback only when no rotation records it).
describe("TranscriptStore.getIngestHealth — liveness decoupled from mtime", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "transcript-health-"));
  });
  afterEach(() => {
    clearAllTranscriptRotationsForTest();
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reports capture_fresh for an idle seat whose write was suppressed but capture is still live", async () => {
    const store = new TranscriptStore({ transcriptsRoot: tmpDir, staleAfterMs: 1000 });
    const rig = "hrig";
    const session = "dev@hrig";
    store.ensureTranscriptDir(rig);
    const outputPath = store.getTranscriptPath(rig, session);
    const adapter = { capturePaneContent: vi.fn(async () => "static-pane\n") };

    // Tick 1: writes the file and records liveness.
    startTranscriptRotation(adapter as unknown as TmuxAdapter, session, outputPath, {
      lines: 1000,
      pollIntervalMs: 60_000,
    });
    await new Promise((r) => setImmediate(r));
    expect(existsSync(outputPath)).toBe(true);

    // Age the FILE mtime well past staleAfterMs (deterministic — no sleep).
    const old = new Date(Date.now() - 60_000);
    utimesSync(outputPath, old, old);

    // Tick 2: identical capture -> write SUPPRESSED (mtime stays 60s old),
    // but liveness is refreshed to ~now.
    startTranscriptRotation(adapter as unknown as TmuxAdapter, session, outputPath, {
      lines: 1000,
      pollIntervalMs: 60_000,
    });
    await new Promise((r) => setImmediate(r));

    // The file mtime is stale ...
    expect(Date.now() - statSync(outputPath).mtimeMs).toBeGreaterThan(1000);
    // ... but capture is live, so health reads the in-memory time, not mtime.
    const health = store.getIngestHealth(rig, session);
    expect(health.reason).toBe("capture_fresh");
    expect(health.state).toBe("live");

    stopTranscriptRotation(session);
  });

  it("falls back to mtime (capture_stale) when no rotation is recording for the session", () => {
    const store = new TranscriptStore({ transcriptsRoot: tmpDir, staleAfterMs: 1000 });
    const rig = "hrig";
    const session = "orphan@hrig";
    store.ensureTranscriptDir(rig);
    const outputPath = store.getTranscriptPath(rig, session);
    writeFileSync(outputPath, "left-behind\n");
    const old = new Date(Date.now() - 60_000);
    utimesSync(outputPath, old, old);

    // No rotation ever recorded this session -> getLastCaptureAt undefined -> mtime.
    const health = store.getIngestHealth(rig, session);
    expect(health.reason).toBe("capture_stale");
    expect(health.state).toBe("degraded");
  });

  it("still reports capture_stale once rotation has STOPPED (liveness record dropped)", async () => {
    const store = new TranscriptStore({ transcriptsRoot: tmpDir, staleAfterMs: 1000 });
    const rig = "hrig";
    const session = "gone@hrig";
    store.ensureTranscriptDir(rig);
    const outputPath = store.getTranscriptPath(rig, session);
    const adapter = { capturePaneContent: vi.fn(async () => "content\n") };
    startTranscriptRotation(adapter as unknown as TmuxAdapter, session, outputPath, {
      lines: 1000,
      pollIntervalMs: 60_000,
    });
    await new Promise((r) => setImmediate(r));
    const old = new Date(Date.now() - 60_000);
    utimesSync(outputPath, old, old);
    stopTranscriptRotation(session); // liveness record dropped -> mtime fallback

    const health = store.getIngestHealth(rig, session);
    expect(health.reason).toBe("capture_stale");
  });

  // r2 HIGH-1: a successful capture whose required WRITE fails must not advertise
  // freshness over the stale on-disk bytes. Liveness is recorded only for a
  // completed healthy tick (after rename / on the unchanged early-return).
  it("does NOT report capture_fresh when capture succeeds but the required write fails", async () => {
    const store = new TranscriptStore({ transcriptsRoot: tmpDir, staleAfterMs: 1000 });
    const rig = "hrig";
    const session = "diskfull@hrig";
    store.ensureTranscriptDir(rig);
    const outputPath = store.getTranscriptPath(rig, session);
    // Pre-existing nonempty transcript with OLD bytes, aged mtime.
    writeFileSync(outputPath, "old\n");
    const old = new Date(Date.now() - 60_000);
    utimesSync(outputPath, old, old);
    // Make the containing dir non-writable so the tmp write/rename fails.
    const rigDir = join(tmpDir, rig);
    chmodSync(rigDir, 0o500);
    try {
      // Capture returns CHANGED content -> not suppressed -> write attempted -> throws.
      const adapter = { capturePaneContent: vi.fn(async () => "new-content\n") };
      startTranscriptRotation(adapter as unknown as TmuxAdapter, session, outputPath, {
        lines: 1000,
        pollIntervalMs: 60_000,
      });
      await new Promise((r) => setImmediate(r));
      // The file still holds the OLD bytes (write failed) ...
      expect(readFileSync(outputPath, "utf8")).toBe("old\n");
      // ... so health must be capture_stale (mtime fallback), NOT a false capture_fresh.
      expect(store.getIngestHealth(rig, session).reason).toBe("capture_stale");
    } finally {
      chmodSync(rigDir, 0o700); // restore so afterEach cleanup can remove tmpDir
      stopTranscriptRotation(session);
    }
  });
});
