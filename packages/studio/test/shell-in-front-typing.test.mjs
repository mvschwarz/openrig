// A machine that offers no shell (the host's noShell). An agent whose pane has dropped to its shell (Core's agentLiveness: not_verified,
// shell_foreground) is a shell there, so its terminal is watch only: the socket still streams the screen and scroll-back to the viewer, but
// never passes the viewer's keys or text, decided per message. The page gets the same reading (about.shellBlocked; the terminal info's
// typing "gone") and offers Restart in place. The pane itself is read first (tmux), since Core reports the shell some seconds after the exit,
// and an open Terminal tab asks again while it types. A running agent's terminal, and a Studio that offers a shell, are unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import { PassThrough } from "node:stream";
import { createHost, terminalUpgrade, shellInFront, isShellCommand, paneCommand, SHELL_COMMANDS } from "../server/host.mjs";
import { atPermission } from "../web/places/agents/agent-page.mjs";
import { WATCH_WORDS } from "../web/places/agents/watch-hint.mjs";

function frame(obj) {
  const data = Buffer.from(JSON.stringify(obj)), mask = Buffer.from([9, 8, 7, 6]), body = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) body[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, body]);
}
const SCROLL = frame({ type: "scroll", offset: 12 }), TEXT = frame({ type: "text", text: "MARK-TYPE" }), KEYS = frame({ type: "keys", keys: ["Enter"] });
const has = (hay, needle) => hay.indexOf(needle) >= 0;
const LOCAL = "/api/studio/agents/lead%40team/terminal/ws";

/** A local agent's socket through terminalUpgrade to a fake Core; gone(seat) decides. Returns every byte Core received. */
async function through({ gone, head = Buffer.alloc(0), later = [], between = async () => {} }) {
  return await new Promise((resolve, reject) => {
    const got = [];
    const srv = net.createServer((s) => { s.on("data", (d) => got.push(d)); });
    const late = setTimeout(() => { srv.close(); reject(new Error("never reached Core")); }, 4000);
    srv.listen(0, "127.0.0.1", async () => {
      const cfg = { port: 1234, origins: ["http://127.0.0.1:1234"], terminalWs: true, owner: { name: "Fixture" }, daemon: `http://127.0.0.1:${srv.address().port}` };
      const upgrade = terminalUpgrade(cfg, async () => ({ list: [{ seat: "lead@team", available: true }] }), undefined, null, null, gone);
      const client = new PassThrough();
      await upgrade({ url: LOCAL, headers: { host: "127.0.0.1:1234", origin: "http://127.0.0.1:1234", "sec-websocket-key": "abcdefghijklmnop" } }, client, head);
      await new Promise((r) => setTimeout(r, 80));
      for (const f of later) { client.write(f); await new Promise((r) => setTimeout(r, 20)); await between(); }
      await new Promise((r) => setTimeout(r, 150));
      clearTimeout(late); client.destroy(); srv.close();
      resolve(Buffer.concat(got));
    });
  });
}

test("no shell here, the agent dropped to its shell: Core gets the screen's socket and scroll-back, never keys or text (not even with the upgrade)", async () => {
  const asked = [];
  const got = await through({ gone: async (seat) => { asked.push(seat); return true; }, head: TEXT, later: [KEYS, SCROLL, TEXT] });
  assert.match(got.toString("latin1"), /^GET \/api\/terminal\/lead%40team HTTP\/1\.1\r\n/, "the socket still opens: the screen streams");
  assert.ok(has(got, SCROLL), "scroll-back reaches Core");
  assert.ok(!has(got, TEXT) && !has(got, KEYS), "no keys or text reach Core");
  assert.ok(asked.length > 0 && asked.every((s) => s === "lead@team"), "asked about this seat, the roster's, never the page's bytes");
});

test("the agent running: everything passes; it drops to its shell mid-socket: typing stops on the same socket; a failed check fails closed", async () => {
  const on = await through({ gone: async () => false, head: KEYS, later: [TEXT, SCROLL] });
  assert.ok(has(on, KEYS) && has(on, TEXT) && has(on, SCROLL));
  let shell = false, n = 0;
  const before = frame({ type: "text", text: "BEFORE" }), after = frame({ type: "text", text: "AFTER" });
  const flip = await through({ gone: async () => shell, later: [before, after], between: async () => { if (++n === 1) shell = true; } });
  assert.ok(has(flip, before), "typed while the agent ran"); assert.ok(!has(flip, after), "refused once it dropped to its shell");
  const err = await through({ gone: async () => { throw new Error("Core unread"); }, later: [TEXT, SCROLL] });
  assert.ok(!has(err, TEXT), "a check that fails is taken as a shell: no keys or text into a pane that may be one");
  assert.ok(has(err, SCROLL), "the screen and scroll-back still stream");
  // No gone check at all (a Studio that offers a shell): no filter, everything passes.
  const plain = await through({ gone: null, head: KEYS, later: [TEXT] });
  assert.ok(has(plain, KEYS) && has(plain, TEXT));
});

test("shellInFront: only Core's not_verified + shell_foreground", () => {
  assert.equal(shellInFront({ agentLiveness: { state: "not_verified", reason: "shell_foreground" } }), true);
  for (const n of [null, {}, { agentLiveness: { state: "not_verified", reason: "other" } }, { agentLiveness: { state: "verified", reason: "shell_foreground" } }]) assert.equal(shellInFront(n), false);
});

// Through the host route: a Studio with noShell, and one without.
const seat = { key: "k-lead", seat: "lead@team", runtime: "claude-code", logicalId: "x.lead", available: true, conversation: "c", state: "running" };
const node = (over = {}) => ({ logicalId: "x.lead", canonicalSessionName: "lead@team", runtime: "claude-code", sessionStatus: "running", startupStatus: "ready",
  lastActivity: "2026-01-01T15:00:00.000Z", activityState: { activity: "idle-at-prompt", display: "idle" }, ...over });
const SHELL = { agentLiveness: { state: "not_verified", reason: "shell_foreground", command: "zsh", observedAt: "2026-01-01T15:01:00.000Z" } };
async function host(t, { noShell, n, pane = async () => null, psFails = false }) {
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "lead@team", customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null,
    roots: {}, origins: [], dataDir: null, terminalWs: true, ...(noShell === undefined ? {} : { noShell }), paneGeometry: async () => null, paneCommand: pane };
  const chat = { handle: async (_req, verb) => (verb === "roster" ? [200, { groups: [{ agents: [seat] }] }] : /curtain$/.test(String(verb)) ? [200, { text: "% " }] : [404, {}]) };
  const handler = await createHost(cfg, { boxChat: chat, fetchImpl: async (url) => (psFails && String(url).endsWith("/api/ps") ? new Response("{}", { status: 503 })
    : new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [n] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 })) });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${cfg.port}${p}`); assert.equal(r.status, 200, p); return r.json(); };
  return { agents: (await get("/api/studio/agents")).agents, term: await get("/api/studio/agents/lead%40team/terminal"), typing: async () => (await get("/api/studio/agents/lead%40team/typing")).typing };
}

test("through the host, no shell here and an agent dropped to its shell: the page is told (shellBlocked; terminal typing 'gone', watch kept)", async (t) => {
  const { agents, term } = await host(t, { noShell: true, n: node(SHELL) });
  assert.equal(agents[0].about.agentGone, true); assert.equal(agents[0].about.shellBlocked, true);
  assert.equal(term.watch, true); assert.equal(term.type, false); assert.equal(term.typing, "gone");
  assert.match(String(term.ws), /\/api\/studio\/agents\/lead%40team\/terminal\/ws$/, "the screen still streams");
});

test("through the host, unchanged elsewhere: a running agent where there's no shell, and a shell in front on a Studio that offers one", async (t) => {
  const running = await host(t, { noShell: true, n: node() });
  assert.equal(running.agents[0].about.shellBlocked, undefined); assert.equal(running.term.type, true); assert.equal(running.term.typing, undefined);
  const desk = await host(t, { noShell: false, n: node(SHELL) });
  assert.equal(desk.agents[0].about.agentGone, true, "still Not running");
  assert.equal(desk.agents[0].about.shellBlocked, undefined); assert.equal(desk.term.type, true); assert.equal(desk.term.typing, undefined);
  const none = await host(t, { n: node(SHELL) });
  assert.equal(none.agents[0].about.shellBlocked, undefined); assert.equal(none.term.type, true);
});

test("the pane itself first: a shell in front is read from tmux at once, before Core reports it; the agent back in front types again", async (t) => {
  // Core still says the agent runs (its report lags an exit by seconds), but the pane already shows the shell.
  let front = "zsh";
  const w = await host(t, { noShell: true, n: node(), pane: async () => front });
  assert.equal(w.term.type, false); assert.equal(w.term.typing, "gone", "the pane's shell, read before Core's report");
  assert.match(String(w.term.typingAt), /\/api\/studio\/agents\/lead%40team\/typing$/, "the open tab is told where to ask again");
  assert.equal(await w.typing(), "gone");
  front = "claude"; await new Promise((r) => setTimeout(r, 1100));   // past the pane's 1 s keep
  assert.equal(await w.typing(), "on", "the agent back in front: typing again, whatever Core's older reading says");
  // A Studio that offers a shell: no typingAt, and the typing route always answers on.
  const desk = await host(t, { noShell: false, n: node(SHELL), pane: async () => "zsh" });
  assert.equal(desk.term.typingAt, undefined); assert.equal(desk.term.type, true); assert.equal(await desk.typing(), "on");
});

test("isShellCommand and paneCommand: Core's shells (a login shell's '-' taken off); tmux's answer read safely", async () => {
  assert.deepEqual([...SHELL_COMMANDS], ["bash", "zsh", "sh", "fish", "nu", "dash", "ksh", "tcsh", "csh"], "Core's shell-classifier list");
  for (const c of ["zsh", "-bash", "sh", "fish", "tcsh"]) assert.equal(isShellCommand(c), true, c);
  for (const c of ["claude", "node", "codex", "", null, "zsh2"]) assert.equal(isShellCommand(c), false, String(c));
  const run = (out, err = null) => (_cmd, args, _o, cb) => { cb(err, out, ""); return args; };
  assert.equal(await paneCommand("lead@team", { run: run("claude\n") }), "claude");
  assert.equal(await paneCommand("lead@team", { run: run("", new Error("no server")) }), null);
  assert.equal(await paneCommand("lead@team", { run: run("two words\n") }), null, "an odd answer is none");
  assert.equal(await paneCommand("bad seat:x", { run: run("zsh") }), null, "a seat that isn't one name never reaches tmux");
  let asked = null;
  await paneCommand("lead@team", { run: (_cmd, args, o, cb) => { asked = { args, env: o.env }; cb(null, "zsh"); }, tmpdir: "/tmp/core-tmux" });
  assert.deepEqual(asked.args, ["display-message", "-p", "-t", "=lead@team:", "#{pane_current_command}"], "the session's active pane, read only");
  assert.equal(asked.env.TMUX_TMPDIR, "/tmp/core-tmux"); assert.equal(asked.env.TMUX, undefined, "never $TMUX");
});

test("a shell's prompt isn't the agent waiting on an answer (the Work tab's notice); the watch line says Restart", () => {
  const a = { id: "lead@team", name: "lead", state: "running", about: { activity: "needs-input" } };
  assert.equal(atPermission(a), true);
  assert.equal(atPermission({ ...a, about: { ...a.about, agentGone: true } }), false);
  assert.equal(WATCH_WORDS.gone("lead"), "Nothing was sent. lead has stopped. Restart it above to write to it again.");
});

test("no shell here, and neither the pane nor Core can be read: typing waits (unknown), the screen still streams", async (t) => {
  const h = await host(t, { noShell: true, n: node(SHELL), pane: async () => null, psFails: true });
  assert.equal(h.term.watch, true); assert.equal(h.term.type, false); assert.equal(h.term.typing, "unknown");
  assert.match(String(h.term.ws), /\/terminal\/ws$/, "watch still streams");
  assert.equal(await h.typing(), "unknown");
  // A Studio that offers a shell never asks: typing on, whatever can be read.
  const desk = await host(t, { noShell: false, n: node(SHELL), pane: async () => null, psFails: true });
  assert.equal(desk.term.type, true); assert.equal(await desk.typing(), "on");
  assert.equal(WATCH_WORDS.unsure("lead"), "Nothing was sent. Studio can't tell right now whether lead is running, so typing is off until it can.");
});

