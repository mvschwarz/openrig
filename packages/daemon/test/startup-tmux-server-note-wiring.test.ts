import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Startup's wiring of the two-home restart repair, which a unit test of each piece doesn't show: `rig status` hears about
// any server the selection kept or chose and about seats the startup reconcile found aren't on it, and transcripts aren't
// reattached to another home's session of the same name.
describe("startup: what rig status and transcripts hear about the tmux server", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf-8");

  it("gives the kernel status the selection's note whenever there is one, with the reconcile's mismatch", () => {
    expect(src).toMatch(/const tmuxServerNote = \[tmuxSelection\?\.note, startupServerMismatchNote\(startupMismatch, tmuxSelection\?\.socketPath\)\]/);
    expect(src).not.toMatch(/tmuxSelection\?\.automatic && tmuxSelection\.note/);
    expect(src.match(/\.\.\.\(tmuxServerNote \? \{ tmuxServerNote \} : \{\}\)/g)).toHaveLength(2);
  });

  it("collects each rig's unseen seats and other homes' namesakes, and leaves those namesakes out of transcripts", () => {
    expect(src).toMatch(/startupMismatch\.unseen\.push\(\.\.\.result\.unseen\)/);
    expect(src).toMatch(/startupMismatch\.otherHome\.push\(\.\.\.\(result\.otherHome \?\? \[\]\)\)/);
    expect(src).toMatch(/resumeRunningTranscriptCaptures\(db, tmuxAdapter, transcriptStore,\s*new Set\(startupMismatch\.otherHome\.map\(\(other\) => other\.sessionName\)\)\)/);
  });
});
