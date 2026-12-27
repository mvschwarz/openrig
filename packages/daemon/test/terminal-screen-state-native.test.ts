import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { screenSnapshotEscape } from "../src/terminal/TerminalSessionBroker.js";

const run = promisify(execFile);

// A viewer that joins while a program runs gets the broker's seed, then the pane's output from then on. The program may have set terminal
// state before the join that a screen capture doesn't carry: a scroll region, a hidden cursor, the alternate screen with the main screen
// saved behind it. Here tmux itself is the viewer: a second pane plays the seed and the output after it, and must end on the same screen
// as the program's own pane. A private tmux server; no seat or daemon is involved.
describe.skipIf(process.platform === "win32")("native tmux: a viewer that joins late draws what comes next as tmux does", () => {
  async function server() {
    const scratch = mkdtempSync(join(tmpdir(), "seed-"));
    const socket = join(scratch, "s");
    const env = { ...process.env }; delete env.TMUX; delete env.TMUX_TMPDIR;
    const tmux = async (args: string[]) => (await run("tmux", ["-S", socket, ...args], { env })).stdout;
    const close = async () => { await tmux(["kill-server"]).catch(() => {}); rmSync(scratch, { recursive: true, force: true }); };
    const adapter = new TmuxAdapter(async () => { throw new Error("Native fixture requires argv execution"); }, undefined,
      async args => tmux(args.slice(1)));
    return { scratch, tmux, adapter, close };
  }

  // The program draws `before`, waits for the join, then draws `after`. The join takes the seed exactly between the two, and the pipe
  // starts there, so the viewer's stream is `after` alone.
  async function joinBetween(before: string, after: string, withState: boolean) {
    const s = await server();
    try {
      const go = join(s.scratch, "go"), out = join(s.scratch, "out"), replay = join(s.scratch, "replay");
      writeFileSync(join(s.scratch, "before"), before); writeFileSync(join(s.scratch, "after"), after);
      const program = await s.tmux(["-f", "/dev/null", "new-session", "-d", "-P", "-F", "#{pane_id}", "-x", "60", "-y", "12",
        `sh -c 'cat ${s.scratch}/before; while [ ! -f ${go} ]; do sleep 0.02; done; cat ${s.scratch}/after; exec sleep 600'`]);
      const pane = program.trim();
      await vi.waitFor(async () => expect((await s.tmux(["capture-pane", "-p", "-t", pane])).trim()).not.toBe(""), { timeout: 5000, interval: 25 });
      await new Promise((r) => setTimeout(r, 150));

      const snapshot = await s.adapter.capturePaneScreen(pane, { escapeSequences: true });
      const cursor = await s.adapter.getPaneCursorPosition(pane);
      const state = withState ? await s.adapter.getPaneScreenState(pane) : null;
      const main = state?.alternate ? await s.adapter.capturePaneScreen(pane, { escapeSequences: true, alternate: true }) : null;
      await s.tmux(["pipe-pane", "-t", pane, `cat >> ${out}`]);
      await new Promise((r) => setTimeout(r, 100));
      writeFileSync(go, "");
      // The pty turns each \n into \r\n, so wait for the output to stop growing rather than for its exact length.
      let last = -1;
      await vi.waitFor(() => { const now = statSync(out, { throwIfNoEntry: false })?.size ?? 0; const settled = now === last && now >= Buffer.byteLength(after); last = now; expect(settled).toBe(true); }, { timeout: 5000, interval: 100 });

      const seed = screenSnapshotEscape(snapshot ?? "", cursor, "", state ? { state, main } : null);
      writeFileSync(replay, Buffer.concat([Buffer.from(seed), readFileSync(out)]));
      const viewer = (await s.tmux(["new-session", "-d", "-P", "-F", "#{pane_id}", "-x", "60", "-y", "12", `sh -c 'cat ${replay}; exec sleep 600'`])).trim();
      await new Promise((r) => setTimeout(r, 300));
      const look = async (p: string) => ({
        screen: await s.tmux(["capture-pane", "-p", "-t", p]),
        flags: (await s.tmux(["display", "-p", "-t", p, "#{cursor_x},#{cursor_y} hidden=#{?cursor_flag,0,1} alt=#{alternate_on}"])).trim(),
      });
      return { program: await look(pane), viewer: await look(viewer), state };
    } finally {
      await s.close();
    }
  }

  // A scroll region set before the join (an inline viewport over history rows): lines added inside it after the join scroll it, not the screen.
  const region = ["\x1b[2J\x1b[H\x1b[1;8r", "status below\x1b[10;1Hfooter\x1b[1;1H", "\x1b[8;1H"].join("");
  const regionAfter = [1, 2, 3, 4, 5].map((n) => `\x1b7\x1b[8;1H\nhistory ${n}\x1b8`).join("") + "\x1b[11;1Hdone";

  // The alternate screen, a hidden cursor and a scroll region, with the main screen behind it; after the join the program scrolls its
  // region down, then leaves the alternate screen, which shows the main screen again.
  const alt = "main one\r\nmain two\r\n\x1b[?1049h\x1b[?25l\x1b[2J\x1b[1;6r" + [1, 2, 3, 4, 5, 6].map((n) => `\x1b[${n};1Hrow ${n}`).join("");
  const altAfter = "\x1b[1;1H\x1bMnew top\x1b[1;1H\x1bMnewer top";

  it("reads the state a capture doesn't carry, and the main screen behind the alternate one", async () => {
    const r = await joinBetween(alt, "", true);
    expect(r.state).toEqual({ hidden: true, alternate: { x: 0, y: 2 }, region: { top: 0, bottom: 5 }, origin: false, wrap: true, insert: false });
  });

  it("a scroll region set before the join: the viewer's rows scroll inside it, as tmux's do", async () => {
    const r = await joinBetween(region, regionAfter, true);
    expect(r.program.screen).toContain("history 5");
    expect(r.viewer.screen).toBe(r.program.screen);
    expect(r.viewer.flags).toBe(r.program.flags);
  });

  it("the alternate screen with a hidden cursor: the viewer scrolls the region, hides the cursor, and its main screen is there behind it", async () => {
    const r = await joinBetween(alt, altAfter, true);
    expect(r.program.screen).toContain("newer top");
    expect(r.viewer.screen).toBe(r.program.screen);
    expect(r.viewer.flags).toBe(r.program.flags);
    const left = await joinBetween(alt, `${altAfter}\x1b[?1049l\x1b[?25h`, true);
    expect(left.program.screen).toContain("main two");
    expect(left.viewer.screen).toBe(left.program.screen);
    expect(left.viewer.flags).toBe(left.program.flags);
  });

  it("without the state (an adapter that can't read it), the seed is the screen alone, as before", async () => {
    const r = await joinBetween(region, regionAfter, false);
    expect(r.viewer.screen).not.toBe(r.program.screen);
  });
});
