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
  return { agents: (await get("/api/studio/agents")).agents, term: await get("/api/studio/agents/lead%40team/terminal"), typing: async () => (await get("/api/studio/agents/lead%40team/typing")).typing, get };
}

test("through the host, no shell here and an agent dropped to its shell: the page is told (shellBlocked; terminal typing 'gone', watch kept)", async (t) => {
  const { agents, term } = await host(t, { noShell: true, n: node(SHELL) });
  assert.equal(agents[0].about.agentGone, true); assert.equal(agents[0].about.shellBlocked, true);
  assert.equal(term.watch, true); assert.equal(term.type, false); assert.equal(term.typing, "gone");
  assert.match(String(term.ws), /\/api\/studio\/agents\/lead%40team\/terminal\/ws$/, "the screen still streams");
});

test("through the host, unchanged elsewhere: a running agent where there's no shell, and a shell in front on a Studio that offers one", async (t) => {
  const running = await host(t, { noShell: true, n: node() });
  assert.equal(running.agents[0].about.shellBlocked, false); assert.equal(running.term.type, true); assert.equal(running.term.typing, undefined);
  const desk = await host(t, { noShell: false, n: node(SHELL) });
  assert.equal(desk.agents[0].about.agentGone, true, "still Stopped");
  assert.equal(desk.agents[0].about.shellBlocked, false); assert.equal(desk.term.type, true); assert.equal(desk.term.typing, undefined);
  const none = await host(t, { n: node(SHELL) });
  assert.equal(none.agents[0].about.shellBlocked, false); assert.equal(none.term.type, true);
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
  // Core's talk gate's shells (the test below holds them equal to its source; CodeRabbit on #5770 added ash, mksh, pwsh and the rest).
  assert.ok(["bash", "zsh", "sh", "fish", "nu", "dash", "ksh", "tcsh", "csh"].every((c) => SHELL_COMMANDS.includes(c)), "every shell it counted before");
  for (const c of ["zsh", "-bash", "sh", "fish", "tcsh"]) assert.equal(isShellCommand(c), true, c);
  for (const c of ["claude", "node", "codex", "", null, "zsh2"]) assert.equal(isShellCommand(c), false, String(c));
  const run = (out, err = null) => (_cmd, args, _o, cb) => { cb(err, out, ""); return args; };
  assert.equal(await paneCommand("lead@team", { run: run("claude\n") }), "claude");
  assert.equal(await paneCommand("lead@team", { run: run("", new Error("no server")) }), null);
  assert.equal(await paneCommand("lead@team", { run: run("two words\n") }), null, "an odd answer is none");
  assert.equal(await paneCommand("bad seat:x", { run: run("zsh") }), null, "a seat that isn't one name never reaches tmux");
  let asked = null;
  await paneCommand("lead@team", { run: (_cmd, args, o, cb) => { asked = { args, env: o.env }; cb(null, "zsh"); }, tmpdir: "/tmp/core-tmux" });
  assert.deepEqual(asked.args, ["list-panes", "-t", "=lead@team:", "-F", "#{pane_current_command}"], "the panes Core's delivery checks, read only");
  // With more than one pane, the active one may not be the registered pane Core types into, so none is read (the caller asks Core, which
  // reads the registered pane) rather than allowing or refusing typing by the wrong pane.
  assert.equal(await paneCommand("lead@team", { run: run("zsh\nclaude\n") }), null, "two panes: none read");
  assert.equal(await paneCommand("lead@team", { run: run("claude\nzsh\n") }), null, "either order");
  // A tmux that answers as a real one would for a window with two panes: display-message names the active pane alone, list-panes names
  // both. Reading the active pane says "zsh" (a shell, by the wrong pane); this read sees two panes and reads none.
  const twoPanes = (_cmd, args, _o, cb) => { cb(null, args[0] === "display-message" ? "zsh\n" : args[0] === "list-panes" ? "zsh\nclaude\n" : "", ""); return args; };
  assert.equal(await paneCommand("lead@team", { run: twoPanes }), null, "two panes: not the active pane's command");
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


// The terminal's own input filter reads the pane fresh (CodeRabbit 5028921849): the page's typing polls may keep a reading for a second,
// but a key typed in the second after the agent exits to its shell is never let through on it. Reads already under way are shared.
async function liveHost(t, { pane }) {
  const got = [];
  const core = net.createServer((s) => { got.push(Buffer.alloc(0)); const i = got.length - 1; s.on("data", (d) => { got[i] = Buffer.concat([got[i], d]); }); });
  await new Promise((r) => core.listen(0, "127.0.0.1", r)); t.after(() => core.close());
  const cfg = { port: 0, daemon: `http://127.0.0.1:${core.address().port}`, bearer: "", workspace: "Bench", lead: "lead@team", customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null,
    roots: {}, origins: [], dataDir: null, terminalWs: true, noShell: true, paneGeometry: async () => null, paneCommand: pane };
  const chat = { handle: async (_req, verb) => (verb === "roster" ? [200, { groups: [{ agents: [seat] }] }] : [404, {}]) };
  const handler = await createHost(cfg, { boxChat: chat, fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [node()] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const server = http.createServer(handler); server.on("upgrade", handler.upgrade);
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const typing = async (q = "") => (await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents/lead%40team/typing${q}`)).json()).typing;
  /** Opens the agent's terminal socket and resolves once Core has the upgrade; returns the client socket. */
  const open = () => new Promise((ok, no) => {
    const before = got.length;
    const c = net.connect(cfg.port, "127.0.0.1", () => c.write(`GET ${LOCAL} HTTP/1.1\r\nHost: 127.0.0.1:${cfg.port}\r\nOrigin: http://127.0.0.1:${cfg.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: abcdefghijklmnop\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    c.on("error", no); t.after(() => c.destroy());
    const wait = setInterval(() => { if (got.length > before && got[got.length - 1].length) { clearInterval(wait); ok(c); } }, 5);
  });
  return { got, typing, open };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

test("the input filter reads the pane fresh: the agent exits to its shell inside the typing poll's 1 s keep, and the next key never reaches Core", async (t) => {
  let front = "claude";
  const w = await liveHost(t, { pane: async () => front });
  assert.equal(await w.typing(), "on", "the poll reads the agent in front, and keeps that reading a second");
  const c = await w.open();
  front = "zsh";   // the agent exits; well inside the poll's keep
  c.write(TEXT); c.write(KEYS); await settle(150);
  const core = Buffer.concat(w.got);
  assert.match(core.toString("latin1"), /^GET \/api\/terminal\/lead%40team HTTP\/1\.1\r\n/, "the screen's socket opened");
  assert.ok(!has(core, TEXT) && !has(core, KEYS), "no key or text into the shell on the poll's older reading");
  c.write(SCROLL); await settle(80);
  assert.ok(has(Buffer.concat(w.got), SCROLL), "scroll-back still passes");
  front = "claude"; const back = frame({ type: "text", text: "BACK" });
  c.write(back); await settle(80);
  assert.ok(has(Buffer.concat(w.got), back), "the agent back in front types again at once");
});

test("the input filter's pane reads under way are shared: two viewers typing at once cost one tmux call", async (t) => {
  let reads = 0;
  const w = await liveHost(t, { pane: async () => { reads += 1; await settle(100); return "claude"; } });
  const a = await w.open(), b = await w.open();
  await settle(50); reads = 0;
  const ta = frame({ type: "text", text: "FROM-A" }), tb = frame({ type: "text", text: "FROM-B" });
  a.write(ta); b.write(tb); await settle(250);
  assert.equal(reads, 1, "one tmux call for both frames");
  const core = Buffer.concat(w.got);
  assert.ok(has(core, ta) && has(core, tb), "both typed: the agent is in front");
});

test("a Restart's confirm-time look (?fresh=1) reads the pane now, while the typing polls keep their reading a second", async (t) => {
  let front = "zsh";
  const w = await liveHost(t, { pane: async () => front });
  assert.equal(await w.typing(), "gone", "the poll reads the shell in front and keeps it");
  front = "claude";   // the agent comes back (another tab's Restart) inside the poll's keep
  assert.equal(await w.typing(), "gone", "the poll's kept reading");
  assert.equal(await w.typing("?fresh=1"), "on", "the confirm's look sees the agent back, so Restart doesn't stop and start it over");
});

test("a watch frame passes first: scroll-back never waits on a slow liveness read (CodeRabbit 5028921855)", async () => {
  let asked = 0;
  const got = await through({ gone: () => { asked += 1; return new Promise(() => {}); }, later: [SCROLL] });
  assert.ok(has(got, SCROLL), "scroll-back reached Core with the liveness read still under way");
  assert.equal(asked, 0, "a watch frame never asks");
});

test("the live read carries whether the agent dropped to its shell, both ways (CodeRabbit 4992027665)", async (t) => {
  const latest = async (h) => (await h.get("/api/studio/agents/latest?ids=lead%40team")).agents[0];
  const gone = await latest(await host(t, { noShell: true, n: node(SHELL) }));
  assert.equal(gone.agentGone, true); assert.equal(gone.shellBlocked, true);
  const back = await latest(await host(t, { noShell: true, n: node() }));
  assert.equal(back.agentGone, false, "explicitly false, so a page that drew it gone hears it's back"); assert.equal(back.shellBlocked, false);
});

test("the agent page's Now read follows those flags into the agent and tells the page, both ways", async (t) => {
  const { nowLine } = await import("../web/places/agents/agent-page.mjs");
  const a = { id: "lead@team", name: "lead", state: "running", capabilities: { conversation: true }, about: { activity: "idle" } };
  const row = { id: a.id, state: "running", activity: "idle", lastActivity: null, usageLimit: null, chat: { changed: false } };
  let answer = { agents: [{ ...row, agentGone: true, shellBlocked: true }] }, moved = 0;
  const ac = new AbortController(); t.after(() => ac.abort());
  nowLine({ addEventListener() {} }, a, { api: async () => answer }, ac.signal, () => { moved++; }, { win: { document: { visibilityState: "visible" } }, paint: () => {}, everyMs: 10 });
  await settle(30);
  assert.equal(a.about.agentGone, true); assert.equal(a.about.shellBlocked, true, "an exit after the page opened reaches it (its stopped line and Restart)");
  const after = moved; assert.ok(after >= 1);
  answer = { agents: [{ ...row, agentGone: false, shellBlocked: false }] };
  await settle(40); ac.abort();
  assert.equal(a.about.agentGone, undefined); assert.equal(a.about.shellBlocked, undefined, "and a return");
  assert.ok(moved > after);
});

test("the page: an exit while it's open redraws it stopped (Restart in place); its Restart looks at the pane first; Watch comes back from unknown", async () => {
  const fs = await import("node:fs");
  const index = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const ap = fs.readFileSync(new URL("../web/places/agents/agent-page.mjs", import.meta.url), "utf8");
  assert.match(index, /const stoppedNow = \(\/\*\* @type \{any\} \*\/ x\) => OFFLINE_STATES\.has\(x\?\.state\) \|\| x\?\.about\?\.shellBlocked === true \|\| x\?\.about\?\.agentGone === true;/);
  assert.match(index, /if \(!stopped && !need && !sleeping\(\) && stoppedNow\(a\)\) \{ refreshStopped\(\); return; \}/);
  assert.match(index, /r\?\.agents\?\.some\(\(x\) => x\.id === a\.id && stoppedNow\(x\)\)/);
  // Its Restart looks at the pane first: shell-blocked, or (CodeRabbit on #5770) its socket saw it quit and a roster that may be older says running.
  assert.match(ap, /\(cur\?\.about\?\.shellBlocked === true \|\| \(sawQuit && runsNow\(cur\)\) \|\| goneButRuns\)\n\s+&& \(await ctx\.api\(`\/api\/studio\/agents\/\$\{encodeURIComponent\(a\.id\)\}\/typing\?fresh=1`, \{ signal, fresh: true \}\)\.catch\(\(\) => null\)\)\?\.front === "agent"\);/);
  const term = index.slice(index.indexOf("async function terminal("), index.indexOf("\n}\n", index.indexOf("async function terminal(")));
  assert.match(term, /const unsure = !paired && r\.typing === "unknown";/);
  assert.match(term, /const said = t\?\.typing \?\? \(paired \? null : "unknown"\);/, "a failed local ask is unknown");
  assert.match(term, /if \(typingAt && \(mode === "type" \|\| unsure\)\) typeTimer = setTimeout\(recheckTyping, typingEvery\);/);
});

test("a live read whose enrichment didn't read the seat carries neither flag, so a Stopped page stays Stopped (CodeRabbit 5030828375)", async (t) => {
  const latest = async (h) => (await h.get("/api/studio/agents/latest?ids=lead%40team")).agents[0];
  const unread = await latest(await host(t, { noShell: true, n: null }));
  assert.equal(Object.hasOwn(unread, "agentGone"), false, "unknown: no agentGone at all"); assert.equal(Object.hasOwn(unread, "shellBlocked"), false);
  const { nowLine } = await import("../web/places/agents/agent-page.mjs");
  const a = { id: "lead@team", name: "lead", state: "running", capabilities: { conversation: true }, about: { activity: "idle", agentGone: true, shellBlocked: true } };
  const ac = new AbortController(); t.after(() => ac.abort());
  nowLine({ addEventListener() {} }, a, { api: async () => ({ agents: [{ ...unread, chat: { changed: false } }] }) }, ac.signal, () => {}, { win: { document: { visibilityState: "visible" } }, paint: () => {}, everyMs: 10 });
  await settle(40); ac.abort();
  assert.equal(a.about.agentGone, true); assert.equal(a.about.shellBlocked, true, "the page keeps Stopped and Restart");
});

test("a still-listed seat that drops out of Core's enrichment keeps Not running on the next roster; a confirmed reading still clears it", async (t) => {
  let clock = Date.now(), nodes = [node(SHELL)];
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "lead@team", customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null,
    roots: {}, origins: [], dataDir: null, terminalWs: true, noShell: true, paneGeometry: async () => null, paneCommand: async () => null };
  const chat = { handle: async (_req, verb) => (verb === "roster" ? [200, { groups: [{ agents: [seat] }] }] : [404, {}]) };
  const handler = await createHost(cfg, { boxChat: chat, now: () => clock, fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? nodes : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const about = async () => { clock += 11 * 60_000; const r = await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`); assert.equal(r.status, 200); return (await r.json()).agents.find((a) => a.id === "lead@team").about; };
  const first = await about();
  assert.equal(first.agentGone, true); assert.equal(first.shellBlocked, true);
  nodes = [];   // Core's list reads, but without this seat: unknown, not a return
  const unread = await about();
  assert.equal(unread.agentGone, true, "unknown never clears Not running"); assert.equal(unread.shellBlocked, true, "Restart stays in place");
  nodes = [node()];   // Core reads the seat again, the agent in front
  const back = await about();
  assert.equal(back.agentGone, false, "a confirmed reading clears it"); assert.equal(back.shellBlocked, false);
  nodes = [];   // unread again: nothing true to keep, and no running reading is made up
  const after = await about();
  assert.equal(Object.hasOwn(after, "agentGone"), false); assert.equal(Object.hasOwn(after, "shellBlocked"), false);
});

test("a terminal that opened unknown redraws once its reading is known, \"on\" (Type back) or \"gone\" (the stopped words); one in Type when typing stops", async () => {
  const { typingRedraws } = await import("../web/places/agents/index.mjs");
  assert.equal(typeof typingRedraws, "function");
  assert.equal(typingRedraws("on", true), true);
  assert.equal(typingRedraws("gone", true), true, "opened unknown, now a shell in front: the hint says it stopped, not that Studio can't tell");
  assert.equal(typingRedraws("unknown", true), false, "still unknown: no redraw loop");
  for (const said of ["off", "unknown", "gone"]) assert.equal(typingRedraws(said, false), true, said);
  assert.equal(typingRedraws("on", false), false);
  assert.equal(typingRedraws(null, false), false, "a paired machine's failed ask keeps its state");
});

// CodeRabbit on #5770: an agent quit into ash or mksh read as still running (front "agent"), which could clear its quit mark and make a
// confirmed Restart send nothing. Studio's shells are Core's talk gate's, read from its source so the two never drift.
test("Studio counts as a shell exactly what Core's talk gate does: ash, mksh, pwsh and a login shell's '-' included", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../../daemon/src/terminal/talk-gate.ts", import.meta.url), "utf8");
  const core = /const SHELL = \/\^-\?\(([^)]+)\)\$\//.exec(src)?.[1]?.split("|");
  assert.ok(core?.length, "the talk gate's SHELL list is readable");
  assert.deepEqual([...SHELL_COMMANDS].sort(), [...core].sort());
  for (const c of ["ash", "mksh", "pwsh", "-zsh", "-mksh"]) assert.equal(isShellCommand(c), true, c);
  for (const c of ["claude", "codex", "node"]) assert.equal(isShellCommand(c), false, c);
});
