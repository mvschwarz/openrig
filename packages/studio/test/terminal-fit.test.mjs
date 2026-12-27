// A Studio terminal that matches the agent's real pane. The fit maths, the colours, the host's read of the pane size from tmux,
// and the two host routes that carry it (the terminal info and terminal-size). Never the real tmux: a stand-in answers.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, paneGeometry, loadConfig } from "../server/host.mjs";
import { FALLBACK_GEOMETRY, geometryOf, fitFontSize, fitTerminal, scrollToKeep, TERM_THEME, ANSI_KEYS, FONT_MIN, FONT_MAX, FONT_READABLE } from "../web/places/agents/term-fit.mjs";

test("the font fills the width at the pane's columns, to a quarter pixel, within the readable range", () => {
  assert.equal(fitFontSize({ width: 900, cols: 90, ratio: 0.6 }), 16.5);          // 900 / (90 * 0.6) = 16.67
  assert.equal(fitFontSize({ width: 1200, cols: 80, ratio: 0.6 }), FONT_MAX);     // 25: stops growing
  assert.equal(fitFontSize({ width: 360, cols: 132, ratio: 0.6 }), FONT_MIN);     // 4.5: scrolls sideways instead
  assert.equal(fitFontSize({ width: 0, cols: 90 }), FONT_MIN);
  assert.equal(fitFontSize({ width: 900, cols: 0 }), FONT_MIN);
  // The box's height too: the whole screen fits (a full-screen app's prompt is on its last row).
  assert.equal(fitFontSize({ width: 1000, cols: 100, ratio: 0.6, height: 480, rows: 40, rowRatio: 1.2 }), 10);   // width alone: 16.5
  assert.equal(fitFontSize({ width: 600, cols: 100, ratio: 0.6, height: 2000, rows: 30, rowRatio: 1.2 }), 10);   // a tall box: width decides
  assert.equal(fitFontSize({ width: 1000, cols: 100, ratio: 0.6, height: 0, rows: 40 }), 16.5);                   // height unknown: width only
  // The readable floor: whole-screen fit under 11 px gives way to the width, anchored to the bottom.
  assert.equal(FONT_READABLE, 11);
  assert.deepEqual(fitTerminal({ width: 1000, cols: 100, ratio: 0.6, height: 600, rows: 30, rowRatio: 1.2 }), { font: 16.5, bottom: false });  // whole screen: 16.5
  assert.deepEqual(fitTerminal({ width: 1000, cols: 100, ratio: 0.6, height: 480, rows: 40, rowRatio: 1.2 }), { font: 16.5, bottom: true });   // whole would be 10
  assert.deepEqual(fitTerminal({ width: 360, cols: 132, ratio: 0.6, height: 300, rows: 40, rowRatio: 1.2 }), { font: FONT_MIN, bottom: false }); // phone: 9 either way
  assert.deepEqual(fitTerminal({ width: 1000, cols: 100, ratio: 0.6 }), { font: 16.5, bottom: false });                                        // height unknown
  // Never wider than the box at the chosen size (below the clamp).
  for (const [w, c] of [[640, 100], [1000, 120], [777, 91]]) { const f = fitFontSize({ width: w, cols: c, ratio: 0.6 }); if (f > FONT_MIN) assert.ok(f * 0.6 * c <= w, `${w}/${c}`); }
});

test("a screen taller than its box keeps the cursor's row in view, and the text below it when that fits (a menu's last line)", () => {
  // The phone case: a 24-row pane at the 9 px floor draws 24 x 11 = 264 px in a 198 px box. Claude Code parks its cursor on the chosen
  // option (row 19); "Esc to cancel" is the last row (23). Keeping only the cursor and two rows cut that line off.
  for (const rowH of [10, 11, 32 / 3]) {
    const boxH = 198, screen = 24 * rowH, top = scrollToKeep({ cursor: 19, lastText: 23, rowH, boxH, maxScroll: screen - boxH });
    assert.ok(top + boxH >= 24 * rowH - 0.01, `row ${rowH}: the last row's bottom ${24 * rowH} is inside ${top}-${top + boxH}`);
    assert.ok(top <= 19 * rowH, `row ${rowH}: the cursor's row is still in view`);
  }
  // Nothing below the cursor's next two rows: as before, the cursor's row and the two after it.
  assert.equal(scrollToKeep({ cursor: 4, lastText: -1, rowH: 10, boxH: 100, maxScroll: 390 }), 0);
  assert.equal(scrollToKeep({ cursor: 20, lastText: 21, rowH: 10, boxH: 100, maxScroll: 390 }), 130);   // (20 + 3) * 10 - 100
  // Text far below a cursor near the top: the cursor's row wins (never scrolled past its top), with as much below it as fits.
  assert.equal(scrollToKeep({ cursor: 2, lastText: 39, rowH: 10, boxH: 100, maxScroll: 300 }), 20);
  // Never past the end, never negative, nothing measured: the top.
  assert.equal(scrollToKeep({ cursor: 39, lastText: -1, rowH: 10, boxH: 100, maxScroll: 300 }), 300);
  assert.equal(scrollToKeep({ cursor: 0, lastText: 5, rowH: 10, boxH: 300, maxScroll: 100 }), 0);
  assert.equal(scrollToKeep({ cursor: 5, lastText: 9, rowH: 0, boxH: 100, maxScroll: 100 }), 0);
});

test("the box scrolls to a whole row where it can, so the top row isn't cut by its edge (a 900x700 window showed a sliced top row)", () => {
  // The cursor's row and two more want 91 px of scroll; the next whole row (102) keeps them all in view and the top row whole.
  assert.equal(scrollToKeep({ cursor: 20, lastText: -1, rowH: 17, boxH: 300, maxScroll: 500 }), 102);
  // The box can't scroll that far: the row above (85), since the cursor's row still fits whole.
  assert.equal(scrollToKeep({ cursor: 20, lastText: -1, rowH: 17, boxH: 300, maxScroll: 95 }), 85);
  // Text below the cursor that a whole row would cut off: as before (the phone's "Esc to cancel" rule wins over a whole top row).
  const t = scrollToKeep({ cursor: 19, lastText: 23, rowH: 11.3, boxH: 198, maxScroll: 24 * 11.3 - 198 });
  assert.ok(Math.abs(t / 11.3 - Math.round(t / 11.3)) > 0.01, "a fractional scroll (not a whole row) is what reaches the snap");
  assert.ok(Math.abs(t - (24 * 11.3 - 198)) < 1e-9 && t + 198 >= 24 * 11.3 - 1e-9, "and the last text row stays in view");
});

test("a reported pane size is used only when it's a plausible terminal; otherwise Core's canonical 90x27", () => {
  assert.deepEqual(geometryOf({ cols: 132, rows: 40 }), { cols: 132, rows: 40 });
  for (const g of [null, {}, { cols: 9, rows: 24 }, { cols: 80, rows: 2 }, { cols: 1001, rows: 24 }, { cols: "80", rows: 24 }, { cols: 80.5, rows: 24 }]) assert.equal(geometryOf(g), null, JSON.stringify(g));
  assert.deepEqual(FALLBACK_GEOMETRY, { cols: 90, rows: 27 });
});

test("the palette has all sixteen ANSI colours plus the terminal surface, from the kit's tokens", () => {
  for (const k of ANSI_KEYS) { assert.match(TERM_THEME[k], /^#[0-9a-f]{6}$/); assert.match(TERM_THEME[`bright${k[0].toUpperCase()}${k.slice(1)}`], /^#[0-9a-f]{6}$/); }
  assert.equal(TERM_THEME.background, "#0c0d0b"); assert.equal(TERM_THEME.foreground, "#cfd3c6"); assert.equal(TERM_THEME.cursor, "#ff943d");
});

test("paneGeometry asks tmux (read-only) for that session's pane, on Core's socket dir, and refuses anything odd", async () => {
  const calls = [];
  const run = (out, err = null) => (cmd, args, opts, cb) => { calls.push({ cmd, args, tmpdir: opts.env.TMUX_TMPDIR, timeout: opts.timeout, tmux: opts.env.TMUX }); cb(err, out); };
  const had = process.env.TMUX; process.env.TMUX = "/tmp/tmux-1/other,1,0";   // as if the host were started inside an agent's pane
  assert.deepEqual(await paneGeometry("team-lead@team", { run: run("132 40\n"), tmpdir: "/home/t/tmux" }), { cols: 132, rows: 40 });
  assert.deepEqual(calls[0], { cmd: "tmux", args: ["display-message", "-p", "-t", "=team-lead@team:", "#{pane_width} #{pane_height}"], tmpdir: "/home/t/tmux", timeout: 1500, tmux: undefined });
  if (had === undefined) delete process.env.TMUX; else process.env.TMUX = had;
  assert.equal(await paneGeometry("team-lead@team", { run: run("", new Error("no server")) }), null);
  assert.equal(await paneGeometry("team-lead@team", { run: run("garbage") }), null);
  assert.equal(await paneGeometry("team-lead@team", { run: run("5 2\n") }), null);
  const before = calls.length;
  for (const bad of ["", "a b", "sess:0.1", 5, null]) assert.equal(await paneGeometry(bad, { run: run("80 24") }), null);
  assert.equal(calls.length, before, "an odd session name never reaches tmux");
  assert.equal(await paneGeometry("x@y", { run: () => { throw new Error("spawn failed"); } }), null);
});

test("loadConfig reads tmuxTmpdir as an absolute path, empty when unset", async (t) => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = { daemon: "http://127.0.0.1:1", workspace: "W", lead: "a@b", customer: "c@d", owner: { name: "O" } };
  fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify({ ...base, tmuxTmpdir: path.join(dir, "tmux") }));
  fs.writeFileSync(path.join(dir, "b.json"), JSON.stringify(base));
  assert.equal(loadConfig(path.join(dir, "a.json")).tmuxTmpdir, path.join(dir, "tmux"));
  assert.equal(loadConfig(path.join(dir, "b.json")).tmuxTmpdir, "");
});

// The host routes: the terminal info carries the pane size, and terminal-size answers it alone (the tab polls it).
const AGENTS = [{ key: "agent-aaa", seat: "team-lead@team", runtime: "claude-code", available: true, conversation: "c1", state: "running" },
  { key: "agent-bbb", seat: "dev-qa@team", runtime: "codex", available: false, conversation: null, state: "stopped" }];
const chat = { handle: async (req, verb) => (req.viewer?.owner && verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
  : req.viewer?.owner && verb === "agent-aaa/curtain" ? [200, { text: "$ ls\n" }] : [403, {}]) };
async function serve(t, geometry) {
  const asked = [];
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "W", lead: "team-lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {},
    origins: [], terminalWs: true, tmuxTmpdir: "/srv/tenant/tmux", paneGeometry: async (seat, o) => { asked.push({ seat, tmpdir: o.tmpdir }); return geometry; } };
  const h = await createHost(cfg, { boxChat: chat }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  return { get: async (p) => (await fetch(`http://127.0.0.1:${cfg.port}${p}`)).json(), asked };
}

test("the terminal info carries the agent's pane size, read for THAT seat on the configured socket dir", async (t) => {
  const w = await serve(t, { cols: 132, rows: 40 });
  const r = await w.get("/api/studio/agents/team-lead%40team/terminal");
  assert.deepEqual(r.geometry, { cols: 132, rows: 40 });
  assert.deepEqual(w.asked, [{ seat: "team-lead@team", tmpdir: "/srv/tenant/tmux" }]);
  assert.deepEqual(await w.get("/api/studio/agents/team-lead%40team/terminal-size"), { geometry: { cols: 132, rows: 40 } });
});

test("terminal-size: unknown is null; a stopped agent says so; an unknown agent is not found", async (t) => {
  const w = await serve(t, null);
  assert.deepEqual(await w.get("/api/studio/agents/team-lead%40team/terminal-size"), { geometry: null });
  assert.equal((await w.get("/api/studio/agents/dev-qa%40team/terminal-size")).ok, false);
  assert.equal((await w.get("/api/studio/agents/nobody%40team/terminal-size")).ok, false);
});

// Against REAL tmux, not a stub: a throwaway session of a known size named like a rig seat (an "@" in it). The stubbed
// test above can't catch a target form tmux answers with an empty line (exit 0); this one does. Skipped where tmux isn't installed.
test("paneGeometry reads a REAL tmux session's pane size (a seat-like name with '@')", async (t) => {
  const { execFileSync } = await import("node:child_process");
  try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); } catch { t.skip("no tmux here"); return; }
  // Its own tmux server, named by -S on EVERY command this test runs, the stop included. Never rely on TMUX_TMPDIR for our own commands:
  // inside a tmux pane $TMUX wins over it, and a stop meant for a throwaway server can take down the real one (always use its own socket
  // path). The socket is where TMUX_TMPDIR=dir puts it, so paneGeometry (which the product points at Core's socket dir) reads this server.
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "term-geom-")), sockDir = join(dir, `tmux-${process.getuid?.() ?? 0}`), sock = join(sockDir, "default");
  mkdirSync(sockDir, { mode: 0o700 });
  const name = `qa-geom-${process.pid}@test`, env = { ...process.env }; delete env.TMUX;
  const own = (...args) => execFileSync("tmux", ["-S", sock, ...args], { env });   // every tmux command here names its own socket
  own("new-session", "-d", "-s", name, "-x", "133", "-y", "41");
  try { assert.deepEqual(await paneGeometry(name, { tmpdir: dir }), { cols: 133, rows: 41 }); }
  finally { try { own("kill-server"); } catch {} rmSync(dir, { recursive: true, force: true }); }
});
