// This machine's agent terminals: Talk (the default) or Full terminal. Studio reads Core's setting and changes it for anyone admitted where
// it makes changes; who changed it is who the request acts as here, never a name the page sends; Core's terminal token carries it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { termModeInto } from "../web/places/agents/index.mjs";
import { termConnection, talkFrame } from "../web/places/agents/term-socket.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

async function world(t, extra = {}) {
  const seen = []; let record = { mode: "talk", by: null, at: null };
  const core = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null, body });
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/api/terminal/mode" && req.method === "GET") return res.end(JSON.stringify({ ok: true, ...record }));
    if (req.url === "/api/terminal/mode" && req.method === "POST") { const b = JSON.parse(body); record = { mode: b.mode, by: b.by, at: "2026-12-25T08:00:00.000Z" }; return res.end(JSON.stringify({ ok: true, ...record })); }
    if (req.url === "/api/gateway/connections") return res.end(JSON.stringify({ humans: [{ entityId: "maya", displayName: "Maya" }] }));
    res.end("{}");
  });
  await new Promise((r) => core.listen(0, "127.0.0.1", r)); t.after(() => core.close());
  const cfg = { port: 0, daemon: `http://127.0.0.1:${core.address().port}`, bearer: "op-token", terminalBearer: "term-token", workspace: "W", lead: "team-lead@team",
    owner: { name: "Maya" }, person: "maya", writes: true, appsRoot: null, roots: {}, origins: [], paneGeometry: async () => null, sdkRuntime: null, ...extra };
  const h = await createHost(cfg, { boxChat: { handle: async () => [403, {}] } }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const get = async () => { const r = await fetch(`${origin}/api/studio/terminal/mode`); return { status: r.status, body: await r.json() }; };
  const set = async (body) => { const r = await fetch(`${origin}/api/studio/terminal/mode`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  return { get, set, seen };
}

test("reads Talk by default, and a change records who this request acts as (not a name the page sends), with Core's terminal token", async (t) => {
  const w = await world(t);
  assert.deepEqual((await w.get()).body, { ok: true, mode: "talk", by: null, byName: null, at: null, canChange: true, talk: true });
  const r = await w.set({ mode: "full", by: "someone-else" });
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, mode: "full", by: "maya", byName: "Maya", at: "2026-12-25T08:00:00.000Z", canChange: true, talk: true });
  const post = w.seen.find((x) => x.method === "POST");
  assert.equal(post.auth, "Bearer term-token");
  assert.deepEqual(JSON.parse(post.body), { mode: "full", by: "maya" });
  assert.equal((await w.set({ mode: "open" })).status, 400);
});

test("a Core with no Talk (this release): Full terminal, no switch, and turning Talk on is refused in plain words", async (t) => {
  const seen = [];
  const core = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, body });
    if (req.url === "/api/terminal/mode" && req.method === "GET") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: true, mode: "full", by: null, at: null, talk: false })); }
    if (req.url === "/api/terminal/mode" && req.method === "POST") { res.writeHead(409, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: false, code: "talk_unavailable", error: "Talk isn't available in this release. Terminals stay Full terminal." })); }
    res.writeHead(200, { "content-type": "application/json" }); res.end("{}");
  });
  await new Promise((r) => core.listen(0, "127.0.0.1", r)); t.after(() => core.close());
  const cfg = { port: 0, daemon: `http://127.0.0.1:${core.address().port}`, bearer: "op-token", terminalBearer: "term-token", workspace: "W", lead: "team-lead@team",
    owner: { name: "Maya" }, person: "maya", writes: true, appsRoot: null, roots: {}, origins: [], paneGeometry: async () => null, sdkRuntime: null };
  const h = await createHost(cfg, { boxChat: { handle: async () => [403, {}] } }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const got = await (await fetch(`${origin}/api/studio/terminal/mode`)).json();
  assert.deepEqual(got, { ok: true, mode: "full", by: null, byName: null, at: null, canChange: true, talk: false });
  const r = await fetch(`${origin}/api/studio/terminal/mode`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ mode: "talk" }) });
  assert.equal(r.status, 409);
  assert.deepEqual(await r.json(), { ok: false, why: "Talk isn't available in this release. Terminals stay Full terminal." });
  // The Terminal tab: no Talk | Full terminal switch, and no mode line (every terminal is Full terminal, as before Talk).
  const slot = fakeEl({ innerHTML: "" });
  await termModeInto(slot, { workspace: "Mac mini", api: async () => got }, new AbortController().signal);
  assert.doesNotMatch(slot.innerHTML, /data-tmode|Talk|Full terminal/);
});

test("a Studio that doesn't make changes reads the mode and can't change it", async (t) => {
  const w = await world(t, { writes: false });
  assert.equal((await w.get()).body.canChange, false);
  assert.equal((await w.set({ mode: "full" })).status, 403);
  assert.ok(!w.seen.some((x) => x.method === "POST"), "never reaches Core");
});

test("the Terminal tab's switch: Talk | Full terminal; turning Full on asks in place first, back to Talk doesn't; Full says who and when", async () => {
  const slot = fakeEl({ innerHTML: "" });
  const at = new Date(Date.now() - 3 * 60_000).toISOString();
  let answer = { ok: true, mode: "talk", by: null, byName: null, at: null, canChange: true };
  const posts = [];
  const ctx = { workspace: "Mac mini", api: async (_u, o) => { if (o?.method === "POST") { posts.push(o.body); answer = { ok: true, mode: o.body.mode, by: "maya", byName: "Maya", at, canChange: true }; } return answer; } };
  const signal = new AbortController().signal;
  const click = (sel, data = {}) => slot.onclick({ target: { closest: (q) => (q === sel ? { dataset: data, disabled: false } : null) } });
  await termModeInto(slot, ctx, signal);
  assert.match(slot.innerHTML, /role="group" aria-label="Terminal mode"><button type="button" data-tmode="talk" aria-pressed="true">Talk<\/button><button type="button" data-tmode="full" aria-pressed="false">Full terminal<\/button>/);
  // Full asks first, naming this machine; Keep Talk sends nothing.
  await click("[data-tmode]", { tmode: "full" });
  assert.match(slot.innerHTML, /Turn on Full terminal for everyone using this Studio\? What's typed then runs on Mac mini as is\.<\/span> <button[^>]*data-tmode-on>Turn on<\/button> <button[^>]*data-tmode-keep>Keep Talk<\/button>/);
  await click("[data-tmode-keep]");
  assert.doesNotMatch(slot.innerHTML, /data-tmode-on/); assert.deepEqual(posts, []);
  await click("[data-tmode]", { tmode: "full" });
  await click("[data-tmode-on]");
  assert.deepEqual(posts, [{ mode: "full" }], "only the mode goes: who is the server's to say");
  assert.match(slot.innerHTML, /<span data-tmode-line>Full terminal · turned on by Maya, 3 minutes ago<\/span>/);
  assert.match(slot.innerHTML, /data-tmode="full" aria-pressed="true"/);
  // Back to Talk: no ask.
  await click("[data-tmode]", { tmode: "talk" });
  assert.deepEqual(posts, [{ mode: "full" }, { mode: "talk" }]);
  // Where this Studio makes no changes: the mode in words, no switch.
  const ro = fakeEl({ innerHTML: "" });
  await termModeInto(ro, { api: async () => ({ ok: true, mode: "full", by: "maya", byName: "Maya", at, canChange: false }) }, signal);
  assert.doesNotMatch(ro.innerHTML, /data-tmode/);
  assert.match(ro.innerHTML, /Full terminal · turned on by Maya, 3 minutes ago/);
  // No name in People for who did it (the computer's own account): when, alone. Never the account's name or a raw id.
  const anon = fakeEl({ innerHTML: "" });
  await termModeInto(anon, { api: async () => ({ ok: true, mode: "full", by: "owner", byName: null, at, canChange: false }) }, signal);
  assert.match(anon.innerHTML, /<span>Full terminal · turned on 3 minutes ago<\/span>/);
});

test("Talk's lines come as frames beside the terminal, never written into it: talkFrame reads Core's shapes, nothing else", () => {
  const bytes = (o) => new TextEncoder().encode(typeof o === "string" ? o : JSON.stringify(o)).buffer;
  assert.deepEqual(talkFrame(bytes({ type: "talk", why: "bang", line: "Talk doesn't send lines that start with !" })), { kind: "refused", why: "bang", line: "Talk doesn't send lines that start with !" });
  assert.deepEqual(talkFrame(bytes({ type: "talk-front", shell: true, why: "quit", line: "The agent has quit…" })), { kind: "front", shell: true, why: "quit", line: "The agent has quit…" });
  assert.deepEqual(talkFrame(bytes({ type: "talk-front", shell: false })), { kind: "front", shell: false });
  assert.deepEqual(talkFrame(bytes({ type: "talk", why: "bang", line: "x", quiet: true })), { kind: "refused", why: "bang", line: "x", quiet: true }, "the rest of a held line: quiet");
  for (const why of ["unread", "unchecked"]) assert.deepEqual(talkFrame(bytes({ type: "talk", why, line: "x" })), { kind: "refused", why, line: "x" }, why);
  for (const bad of [{ type: "talk", why: "other", line: "x" }, { type: "talk", why: "bang" }, { type: "talk-front", shell: true, why: "quit" }, { type: "geometry", cols: 80, rows: 24 }, "nope"]) {
    assert.equal(talkFrame(bytes(bad)), null, JSON.stringify(bad));
  }
  // The socket hands them to onTalk and writes nothing to the terminal; geometry still goes to onGeometry.
  let ws; const term = { written: [], options: {}, write(d) { this.written.push(d); }, onData() {}, focus() {}, blur() {} };
  const heard = [], sizes = [];
  termConnection({ connect: () => (ws = { readyState: 1, send() {}, close() {} }), term, typing: true, onState: () => {}, onGeometry: (c, r) => sizes.push([c, r]), onTalk: (f) => heard.push(f) });
  ws.onopen();
  ws.onmessage({ data: bytes({ type: "talk", why: "leave", line: "Talk doesn't send Ctrl-D…" }) });
  ws.onmessage({ data: bytes({ type: "geometry", cols: 100, rows: 30 }) });
  ws.onmessage({ data: "screen text" });
  assert.deepEqual(heard, [{ kind: "refused", why: "leave", line: "Talk doesn't send Ctrl-D…" }]);
  assert.deepEqual(sizes, [[100, 30]]);
  assert.deepEqual(term.written, ["screen text"]);
  assert.equal(ws.binaryType, "arraybuffer");
});

test("typing into a quit agent's shell says the agent quit (with Restart), not 'a plain terminal', even on a socket opened after the quit", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /tl\.textContent = f\.why === "plain" && agentSeat \? TMODE\.quitLine : f\.line;/);
  assert.match(src, /const quit = f\.shell && \(f\.why === "quit" \|\| agentSeat\);/);
});

test("CodeRabbit on #5770: every open switch follows the machine's mode, and a choice the cached mode calls made is checked first", async () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  let answer = { ok: true, mode: "talk", by: null, byName: null, at: null, canChange: true };
  const posts = [];
  const api = async (_u, o) => { if (o?.method === "POST") { posts.push(o.body); answer = { ok: true, mode: o.body.mode, by: "maya", byName: "Maya", at, canChange: true }; } return answer; };
  const listeners = new Map();
  const realAdd = globalThis.addEventListener, realDispatch = globalThis.dispatchEvent;
  globalThis.addEventListener = (type, fn) => { (listeners.get(type) ?? listeners.set(type, []).get(type)).push(fn); };
  globalThis.dispatchEvent = (e) => { for (const fn of listeners.get(e.type) ?? []) fn(e); return true; };
  try {
    const a = fakeEl({ innerHTML: "" }), b = fakeEl({ innerHTML: "" }), signal = new AbortController().signal;
    await termModeInto(a, { workspace: "Mac mini", api }, signal);
    await termModeInto(b, { workspace: "Mac mini", api }, signal);
    const click = (slot, sel, data = {}) => slot.onclick({ target: { closest: (q) => (q === sel ? { dataset: data, disabled: false } : null) } });
    await click(a, "[data-tmode]", { tmode: "full" }); await click(a, "[data-tmode-on]");
    assert.match(b.innerHTML, /data-tmode="full" aria-pressed="true"/, "the other switch on the page shows Full too");
    // Turned back to Talk elsewhere (another browser): this switch still shows Full, so choosing Talk reads the machine first and sends nothing.
    answer = { ok: true, mode: "talk", by: null, byName: null, at: null, canChange: true };
    const sent = posts.length;
    await click(b, "[data-tmode]", { tmode: "full" });
    assert.match(b.innerHTML, /data-tmode-on/, "it already shows Full here, so the choice reads the machine and asks");
    // And the other way: shown Talk, the machine is Full, choosing Talk reads it and sends Talk.
    answer = { ok: true, mode: "full", by: "maya", byName: "Maya", at, canChange: true };
    const c = fakeEl({ innerHTML: "" });
    answer = { ok: true, mode: "talk", by: null, byName: null, at: null, canChange: true };
    await termModeInto(c, { workspace: "Mac mini", api }, signal);
    answer = { ok: true, mode: "full", by: "maya", byName: "Maya", at, canChange: true };
    await click(c, "[data-tmode]", { tmode: "talk" });
    assert.deepEqual(posts.slice(sent), [{ mode: "talk" }], "a Talk choice isn't dropped because the cached mode said Talk");
  } finally { globalThis.addEventListener = realAdd; globalThis.dispatchEvent = realDispatch; }
});

test("CodeRabbit on #5770, second round: a mode read begun before a change can't put the older mode back", async () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  const talk = { ok: true, mode: "talk", by: null, byName: null, at: null, canChange: true };
  /** @type {{ resolve?: (v: any) => void } | null} */ let hold = null;   // the next GET is held in flight until the test answers it
  const api = async (_u, o) => {
    if (o?.method === "POST") return { ok: true, mode: o.body.mode, by: "maya", byName: "Maya", at, canChange: true };
    if (hold) { const h = hold; hold = null; return await new Promise((r) => { h.resolve = r; }); }
    return talk;
  };
  const listeners = new Map();
  const realAdd = globalThis.addEventListener, realDispatch = globalThis.dispatchEvent;
  globalThis.addEventListener = (type, fn) => { (listeners.get(type) ?? listeners.set(type, []).get(type)).push(fn); };
  globalThis.dispatchEvent = (e) => { for (const fn of listeners.get(e.type) ?? []) fn(e); return true; };
  try {
    const a = fakeEl({ innerHTML: "" }), signal = new AbortController().signal;
    await termModeInto(a, { workspace: "Mac mini", api }, signal);
    const pending = {}; hold = pending;
    for (const fn of listeners.get("focus") ?? []) fn();   // the window comes back: a read starts
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(typeof pending.resolve, "function", "the focus read is in flight");
    const click = (sel, data = {}) => a.onclick({ target: { closest: (q) => (q === sel ? { dataset: data, disabled: false } : null) } });
    await click("[data-tmode]", { tmode: "full" }); await click("[data-tmode-on]");
    assert.match(a.innerHTML, /data-tmode="full" aria-pressed="true"/, "Full, as changed");
    pending.resolve(talk);   // the older read answers now, from before the change
    await new Promise((r) => setTimeout(r, 0));
    assert.match(a.innerHTML, /data-tmode="full" aria-pressed="true"/, "still Full: the older Talk read is dropped");
  } finally { globalThis.addEventListener = realAdd; globalThis.dispatchEvent = realDispatch; }
});

test("CodeRabbit on #5770: 'Restart it' is a button only where the page has a Restart to press", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(at < 0 \|\| !target\(\)\) \{ tl\.textContent = frontLine \?\? idle\(\); return; \}/);
});
