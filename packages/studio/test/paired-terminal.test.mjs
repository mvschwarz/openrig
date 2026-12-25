// A paired machine's Terminal, against Core's relay: GET /api/terminal/<seat>?host=<registry id>, with
// GET /api/hosts saying per machine terminal: true or terminalReason. Studio's half: the machines list passes the capability through, the
// host checks the machine and the seat before it opens anything, and the page draws a Terminal tab only where it can work.
// Invented machines and seats only; Core isn't run here.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { createHost } from "../server/host.mjs";
import { createMachines, WORDS, TERMINAL_REASONS, AGENTS_MS } from "../server/places/machines.mjs";
import { createMachineTalk } from "../server/places/machinetalk.mjs";
import { pairedTerminal, relayClose, pairedTermInfo, pairedTypingAt, MTWORDS, RELAY_CLOSE } from "../web/places/agents/machine-term.mjs";
import { pairedTypeChosen, pairedTypedNow, endTypeWhenLeft } from "../web/places/agents/index.mjs";

const HOSTS = [
  { id: "harbor", transport: "http", url: "http://harbor.example.test:7433", status: "reachable", terminal: true, notes: "name Harbor box" },
  { id: "rosa", transport: "http", url: "http://rosa.example.test:7433", status: "reachable", terminal: false, terminalReason: "refused" },
  { id: "elder", transport: "http", url: "http://elder.example.test:7433", status: "reachable" },   // an older Core: no field at all
  { id: "odd", transport: "http", url: "http://odd.example.test:7433", status: "reachable", terminal: "yes", terminalReason: "the bearer at /home/x/token" },
  { id: "shell", transport: "ssh", target: "shell.example.test", terminal: false, terminalReason: "ssh-only" },
];
const node = (seat) => ({ nodeId: `n-${seat}`, rigId: "r1", rigName: "team", logicalId: `dev.${seat.split("@")[0]}`, canonicalSessionName: seat, nodeKind: "agent", runtime: "claude-code", sessionStatus: "running" });

function core(state) {
  const json = (body, status = 200) => ({ status, body });
  const get = async (p) => {
    const u = new URL(p, "http://core");
    if (u.pathname === "/api/hosts") return json({ ownName: "home", selected: "local", hosts: HOSTS });
    const host = u.searchParams.get("host");
    if (state.down.has(host)) return json({ error: "remote_read_failed" }, 502);
    if (u.pathname === "/api/ps") return json(host === "harbor" || host === "rosa" || host === "elder" ? [{ rigId: "r1", rigName: "team" }] : []);
    if (u.pathname === "/api/rigs/r1/nodes") return json([node("builder@team"), node("checker@team")]);
    return json({}, 404);
  };
  const fetchImpl = async (input) => { const r = await get(new URL(String(input)).pathname + new URL(String(input)).search); return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } }); };
  return { get, fetchImpl };
}
const fresh = () => ({ t: 1_000_000, down: new Set() });

test("the machines list passes Core's terminal capability through: terminal: true, or only the contract's reason words", async () => {
  const s = fresh(), m = createMachines({ now: () => s.t }), { get } = core(s);
  const list = (await m.machines(get)).machines;
  assert.deepEqual(list.map((x) => [x.id, x.terminal ?? null, x.terminalReason ?? null]),
    [["harbor", true, null], ["rosa", null, "refused"], ["elder", null, null], ["odd", null, null]], "an ssh entry isn't listed at all; odd values never pass");
  assert.deepEqual(TERMINAL_REASONS, ["ssh-only", "refused", "credential", "unavailable", "invalid-entry"]);
  // The machine on an agents read carries it too, for the agent's page.
  assert.equal((await m.agents(get, "harbor")).body.machine.terminal, true);
  assert.equal((await m.agents(get, "rosa")).body.machine.terminalReason, "refused", "About retains Core's reason");
  assert.equal("terminal" in (await m.agents(get, "elder")).body.machine, false, "an older Core: no terminal");
});

test("the host's check: an id home lists now with terminal: true, and a seat that machine lists now", async () => {
  const s = fresh(), m = createMachines({ now: () => s.t }), { get } = core(s);
  for (const id of ["nobody", "-bad", "local", "", "shell"]) assert.equal((await m.terminalSeat(get, id, "builder@team")).status, 404, `unknown id ${id}`);
  assert.deepEqual(await m.terminalSeat(get, "rosa", "builder@team"), { ok: false, status: 409, why: WORDS.noTerminal("rosa") }, "terminal: false");
  assert.equal((await m.terminalSeat(get, "elder", "builder@team")).status, 409, "an older Core says nothing: no terminal");
  assert.deepEqual(await m.terminalSeat(get, "harbor", "ghost@team"), { ok: false, status: 409, why: WORDS.notNow("Harbor box") }, "a seat it doesn't list");
  assert.equal((await m.terminalSeat(get, "harbor", "not a seat")).status, 409);
  assert.deepEqual(await m.terminalSeat(get, "harbor", "builder@team"), { ok: true, machine: { id: "harbor", name: "Harbor box" }, seat: "builder@team" });
  // Its agents as last seen (the machine can't be read now; the place keeps its last good list) are refused.
  s.down.add("harbor"); s.t += AGENTS_MS + 1;
  assert.ok((await m.agents(get, "harbor")).body.readAt, "the place serves a last-seen list");
  assert.equal((await m.terminalSeat(get, "harbor", "builder@team")).status, 409, "a last-seen list is refused");
});

async function world(t, extra = {}) {
  const s = fresh(), upstream = [];
  const daemon = net.createServer((sock) => { let b = ""; sock.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { upstream.push(b); sock.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n"); } }); });
  await new Promise((r) => daemon.listen(0, "127.0.0.1", r)); t.after(() => daemon.close());
  const cfg = { port: 0, daemon: `http://127.0.0.1:${daemon.address().port}`, bearer: "", workspace: "W", lead: "lead@team", customer: null, owner: { name: "Rosa" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null, terminalWs: true, terminalBearer: "term-secret-for-test", ...extra };
  const machines = createMachines({ now: () => s.t });
  const places = { machines, machinetalk: createMachineTalk({ machines }) };
  const h = await createHost(cfg, { places, boxChat: { handle: async () => [200, { groups: [{ agents: [] }] }] }, fetchImpl: core(s).fetchImpl });
  const srv = http.createServer(h); srv.on("upgrade", h.upgrade);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); cfg.port = srv.address().port;
  const base = `http://127.0.0.1:${cfg.port}`;
  const up = (path, headers = {}) => new Promise((ok) => {
    const c = net.connect(cfg.port, "127.0.0.1", () => c.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${cfg.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${Object.entries({ Origin: base, ...headers }).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`));
    let b = ""; c.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { ok(b.split("\r\n")[0]); c.destroy(); } }); c.on("error", () => ok("error"));
  });
  const get = async (p) => { const r = await fetch(base + p, { headers: { origin: base } }); return { status: r.status, body: await r.json().catch(() => null) }; };
  return { s, up, get, upstream };
}
const WS = (id, seat) => `/api/studio/machines/${encodeURIComponent(id)}/agents/${encodeURIComponent(seat)}/terminal/ws`;

test("a good one: Core's /api/terminal/<seat>?host=<id>, byte for byte as a local terminal, with the terminal bearer added by the host", async (t) => {
  const w = await world(t);
  assert.match(await w.up(WS("harbor", "builder@team")), /101/);
  assert.equal(w.upstream.length, 1);
  assert.equal(w.upstream[0].split("\r\n")[0], "GET /api/terminal/builder%40team?host=harbor HTTP/1.1");
  assert.match(w.upstream[0], /\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer term-secret-for-test\r\n\r\n$/);
});

test("refused plainly, and nothing opens upstream: unknown id, terminal false, an older Core, a seat not current, a last-seen list, another site, socket off", async (t) => {
  const w = await world(t);
  assert.match(await w.up(WS("nobody", "builder@team")), /^HTTP\/1\.1 404 /);
  assert.match(await w.up(WS("local", "builder@team")), /^HTTP\/1\.1 404 /, "Core's own name for this machine is never a paired machine");
  assert.match(await w.up(WS("rosa", "builder@team")), /^HTTP\/1\.1 409 /);
  assert.match(await w.up(WS("elder", "builder@team")), /^HTTP\/1\.1 409 /);
  assert.match(await w.up(WS("harbor", "ghost@team")), /^HTTP\/1\.1 409 /);
  assert.match(await w.up(WS("harbor", "builder@team"), { Origin: "https://elsewhere.example" }), /^HTTP\/1\.1 403 /);
  assert.match(await w.up("/api/studio/machines/harbor/agents/%E0%A4%A/terminal/ws"), /^HTTP\/1\.1 400 /);
  await w.get("/api/places/machines/harbor/agents");   // a good read is kept...
  w.s.down.add("harbor"); w.s.t += AGENTS_MS + 1;     // ...and served as last seen once the machine can't be read
  assert.match(await w.up(WS("harbor", "builder@team")), /^HTTP\/1\.1 409 /);
  assert.equal(w.upstream.length, 0, "nothing reached Core");
  const off = await world(t, { terminalWs: false });
  assert.match(await off.up(WS("harbor", "builder@team")), /^HTTP\/1\.1 404 /);
  assert.equal(off.upstream.length, 0);
});

test("its info route names the machine's socket (no screen text, no size); refusals say why; /api/studio/info says when the socket is on", async (t) => {
  const w = await world(t);
  const good = await w.get(pairedTermInfo("harbor", "builder@team"));
  assert.deepEqual(good, { status: 200, body: { watch: true, type: true, ws: WS("harbor", "builder@team"), session: "builder@team", text: "" } });
  assert.deepEqual(await w.get(pairedTermInfo("rosa", "builder@team")), { status: 409, body: { ok: false, why: WORDS.noTerminal("rosa") } });
  assert.deepEqual(await w.get(pairedTermInfo("harbor", "ghost@team")), { status: 409, body: { ok: false, why: WORDS.notNow("Harbor box") } });
  assert.equal((await w.get(pairedTermInfo("nobody", "builder@team"))).status, 404);
  assert.equal((await w.get("/api/studio/info")).body.terminalWs, true);
  const off = await world(t, { terminalWs: false });
  assert.equal((await off.get(pairedTermInfo("harbor", "builder@team"))).status, 404);
  assert.equal("terminalWs" in (await off.get("/api/studio/info")).body, false);
  assert.equal(off.upstream.length + w.upstream.length, 0, "an info read never opens a socket");
});

test("an unreadable current roster offers a retry without opening a socket; recovery checks the seat again", async (t) => {
  const w = await world(t);
  await w.get("/api/places/machines/harbor/agents");
  w.s.down.add("harbor"); w.s.t += AGENTS_MS + 1;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await w.get(pairedTermInfo("harbor", "builder@team"));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 4503);
    assert.equal(r.body.ws, undefined);
    assert.match(await w.up(WS("harbor", "builder@team")), /^HTTP\/1\.1 409 /);
  }
  assert.equal(w.upstream.length, 0, "the current-seat guard stays closed during the outage");
  w.s.down.delete("harbor");
  assert.equal((await w.get(pairedTermInfo("harbor", "builder@team"))).body.watch, true);
  assert.match(await w.up(WS("harbor", "builder@team")), /101/);
  assert.equal(w.upstream.length, 1);
});

test("the page's tab rule: the machine says terminal: true AND this Studio's terminal socket is on", () => {
  const on = { has: (k) => k === "terminalWs" }, off = { has: () => false };
  assert.equal(pairedTerminal({ id: "harbor", terminal: true }, on), true);
  assert.equal(pairedTerminal({ id: "harbor", terminal: true }, off), false, "no terminal socket here");
  assert.equal(pairedTerminal({ id: "rosa", terminalReason: "refused" }, on), false);
  assert.equal(pairedTerminal({ id: "elder" }, on), false, "an older Core: no tab");
  assert.equal(pairedTerminal({ id: "odd", terminal: "true" }, on), false);
  assert.equal(pairedTerminal(null, on), false); assert.equal(pairedTerminal({ terminal: true }, {}), false);
  assert.equal(pairedTermInfo("harbor", "builder@team"), "/api/studio/machines/harbor/agents/builder%40team/terminal");
});

test("the relay's close words: one per code, Reconnect only for 4503, and Studio's own closes stay Studio's", () => {
  const who = { machine: "Harbor box", agent: "builder" };
  assert.deepEqual(relayClose(4503, who), { words: "Harbor box isn't answering.", retry: true });
  assert.deepEqual(relayClose(4403, who), { words: "Harbor box didn't let this Studio in.", retry: false });
  assert.deepEqual(relayClose(4401, who), { words: "This Studio has lost its key for Harbor box. Pair Harbor box again to open its terminal here.", retry: false });
  assert.deepEqual(relayClose(4409, who), { words: "Harbor box is only reachable over ssh, so Studio can't open its terminal.", retry: false });
  assert.deepEqual(relayClose(4404, who), { words: "Harbor box isn't connected to this Studio any more.", retry: false });
  // The target's own closes, by Core's exact reasons: only what Studio knows. A close that says
  // the session is gone is stopped: the page then reads the agent as Offline (the chip kept saying running).
  assert.deepEqual(relayClose(1011, { ...who, reason: "terminal attach failed" }), { words: "builder isn't running.", retry: true, stopped: true });
  assert.deepEqual(relayClose(1011, { ...who, reason: "terminal broker unavailable" }), { words: "builder's terminal closed. Reconnect to open it again.", retry: true, quiet: true },
    "the broker race: the seat still runs; one quiet reconnect, then these words with Reconnect");
  assert.deepEqual(relayClose(1011, who), { words: "builder's terminal closed. Reconnect to open it again.", retry: true }, "a 1011 Studio can't read never says 'isn't running'");
  assert.deepEqual(relayClose(1001, { ...who, reason: "tmux session terminated" }), { words: "builder isn't running.", retry: true, stopped: true }, "the seat stopped under an open view");
  assert.deepEqual(relayClose(1008, { ...who, reason: "session not found: helper@team" }), { words: "builder isn't running.", retry: true, stopped: true }, "a fresh attach to a stopped seat");
  for (const [c, why] of [[1001, ""], [1001, "going away"], [1008, ""], [1008, "policy"]]) assert.equal(relayClose(c, { ...who, reason: why }), null, `${c} '${why}' keeps Studio's handling`);
  for (const c of [1000, 1006, 0]) assert.equal(relayClose(c, who), null, `close ${c} keeps Studio's handling`);
  assert.equal(Object.values(MTWORDS).filter((v) => typeof v === "function").every((f) => !/Running|workspace|server/.test(f("X"))), true);
});

test("the page: a Terminal tab only under the rule, as the same terminal() at that machine's address, with no size poll", () => {
  const page = fs.readFileSync(new URL("../web/places/agents/machines.mjs", import.meta.url), "utf8");
  const fn = page.slice(page.indexOf("export async function machineAgent("), page.indexOf("\n}\n", page.indexOf("export async function machineAgent(")));
  assert.match(fn, /const canTerm = pairedTerminal\(r\.machine, ctx\) && typeof ui\.terminal === "function";/, "last-seen agents keep the capability's retry path");
  // In daily use the Terminal tab is always there. Without the relay it says plainly that typing doesn't work from this
  // Studio yet, with the exact step on that machine; the terminal itself opens ONLY under the rule.
  assert.match(fn, /const TAB_LIST = \[\["conv", PWORDS\.conversation\], \["term", MTWORDS\.terminal\], \["work", PWORDS\.work\], \["knows", KNOWS\.label\], \["about", MTWORDS\.about\]\];/, "the Terminal tab always, and What it knows as on this machine's agents");
  assert.match(fn, /tab === "term" && canTerm \? html`<div class="v2a-body" data-machine-term><\/div>`/, "the terminal itself only under the rule");
  assert.match(fn, /: tab === "term" \? html`<div class="pad"><div data-term-gap-slot><\/div>/, "otherwise the gap, said in the tab (its own slot: 'off here' for an agent this Studio never types into)");
  assert.match(fn, /off \? TWORDS\.typingOff\(a\.name, name\) : MWORDS\.termGap\(a\.name\)/);
  assert.match(fn, /const tab = TAB_LIST\.some\(\(\[id\]\) => id === route\.tab\) \? route\.tab : "conv";/, "Conversation by default; an unknown tab falls back");
  assert.match(fn, /const tabs = html`<nav class="or-tabs v2a-tabs"/);
  assert.match(fn, /if \(tab === "term" && canTerm\) return ui\.terminal\(el\.querySelector\("\[data-machine-term\]"\), a, ctx, signal, null, \{ info: pairedTermInfo\(r\.machine\?\.id \?\? machine, a\.seat\), typingAt: pairedTypingAt\(r\.machine\?\.id \?\? machine, a\.seat\), machine: /);
  const index = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(index, /machineAgent\(el, route, ctx, signal, \{ APP, stateWord, missing, terminal, conversation, tabsLabel: PWORDS\.tabs, typed \}\)/);
  const term = index.slice(index.indexOf("async function terminal("), index.indexOf("\n}\n", index.indexOf("async function terminal(")));
  assert.match(term, /const infoPath = paired\?\.info \?\? `\/api\/studio\/agents\/\$\{encodeURIComponent\(a\.id\)\}\/terminal`;/);
  assert.match(term, /if \(known && !paired\) sizeTimer = setTimeout\(followSize, 3000\);/, "no size poll for a remote seat");
  // a paired terminal always opens in Watch (Type a choice each visit); a local one keeps the remembered choice.
  assert.match(term, /const mode = !r\.ws \|\| typingOff \? "watch" : paired \? \(typedNow \? "type" : "watch"\) : ctx\.store\.get\("termMode", "watch"\);/, "Watch first for a paired terminal");
  // The relay's words come before the generic 'Disconnected' ones, and only a retry-able close draws Reconnect.
  assert.ok(term.indexOf("relayClose(") < term.indexOf("TERM_DOWN.down(a.name)"));
  // The quiet reconnect comes before any words, passes Core's reason, and is bounded (no loop).
  assert.match(term, /relayClose\(Number\(info\?\.code\), \{ machine: paired\.machine, agent: a\.name, reason: String\(info\?\.reason \?\? ""\) \}\)/);
  assert.match(term, /if \(relay\?\.quiet && !quietTried\) \{ quietTried = true; conn\.reconnect\(\); return; \}/, "one quiet reconnect per mount");
  // The Type flag is consumed before the first await, and Reconnect clears it.
  const main = index.slice(index.indexOf("async main(el, route, ctx, signal) {"));
  assert.ok(main.indexOf("pairedTypedNow(pairedTermInfo(") < 0 && main.indexOf("pairedTypedNow(pm ? pairedTermInfo(") > 0 && main.indexOf("pairedTypedNow(pm ? pairedTermInfo(") < main.indexOf("await roster("), "the Type flag is taken at the agent page's mount, before its first await");
  assert.match(term, /typedNow = paired\?\.typed === true/);
  assert.match(term, /const retryPaired = \(\) => \{ pairedTyping\.delete\(pairedKey\);/);
  assert.match(term, /relay\.retry \? html`<button[^`]*data-relay-retry @click=\$\{retryPaired\}>/);
});

test("no terminal from this Studio: no tab, and the reason in a Terminal row on About", async () => {
  const { terminalWhyNot } = await import("../web/places/agents/machine-term.mjs");
  assert.equal(terminalWhyNot({ terminal: false, terminalReason: "ssh-only" }, "Harbor box"), "Not from this Studio: Harbor box only opens its terminal over SSH.");
  assert.equal(terminalWhyNot({ terminal: false, terminalReason: "refused" }, "Harbor box"), "Not from this Studio: Harbor box didn't let this Studio in.");
  assert.equal(terminalWhyNot({ terminal: false, terminalReason: "credential" }, "Harbor box"), "Not from this Studio yet: pair Harbor box again to open it here.");
  assert.equal(terminalWhyNot({ terminal: false, terminalReason: "unavailable" }, "Harbor box"), "Not available right now.");
  assert.equal(terminalWhyNot({ terminal: false, terminalReason: "invalid-entry" }, "Harbor box"), "Not from this Studio yet: pair Harbor box again to open it here.");
  assert.equal(terminalWhyNot({}, "Harbor box"), "", "an older Core gives no reason: no row");
  assert.equal(terminalWhyNot({ terminal: true }, "Harbor box"), "", "a terminal that works needs no row");
  assert.equal(terminalWhyNot({ terminal: false, terminalReason: "<b>x</b>" }, "Harbor box"), "", "only the contract's words");
});

test("4400 invalid-entry closes with its own words and no retry", async () => {
  const { relayClose } = await import("../web/places/agents/machine-term.mjs");
  assert.deepEqual(relayClose(4400, { machine: "Harbor box", agent: "builder" }), { words: "This Studio's saved details for Harbor box don't work. Pair Harbor box again to open its terminal here.", retry: false });
});

test("Needs you's machine names (handle.names) match the tree: the note's name, else the one rig as last read; a bare id is never a name", async () => {
  const s = fresh(), m = createMachines({ now: () => s.t }), { get } = core(s);
  await m.machines(get);
  assert.equal(m.names(get).get("harbor"), "Harbor box", "a named machine: its name");
  assert.equal(m.names(get).has("rosa"), false, "no name and nothing read yet: left out (the card says Unnamed / One of your machines)");
  await m.agents(get, "rosa");   // its one rig, 'team', is read now
  assert.equal(m.names(get).get("rosa"), "team", "the card reads 'on <rig>', as the tree does");
});

test("right after a restart, asking for the names reads an unnamed machine's agents in the background, so the next answer names it", async () => {
  const s = fresh(), m = createMachines({ now: () => s.t }), { get } = core(s);
  await m.machines(get);
  assert.equal(m.names(get).has("rosa"), false, "nothing read yet: no name to give");
  await new Promise((r) => setTimeout(r, 20));   // the background read lands
  assert.equal(m.names(get).get("rosa"), "team", "the next answer names it by its one rig, with no Agents visit");
});

test("a down machine's background name read waits a minute before it's tried again", async () => {
  const { NAME_RETRY_MS } = await import("../server/places/machines.mjs");
  const s = fresh(); s.down.add("rosa");
  let reads = 0; const base = core(s), get = async (p) => { if (String(p).includes("host=rosa")) reads++; return base.get(p); };
  const m = createMachines({ now: () => s.t });
  await m.machines(get);
  m.names(get); await new Promise((r) => setTimeout(r, 20));
  const first = reads; assert.ok(first >= 1, "tried once");
  m.names(get); m.names(get); await new Promise((r) => setTimeout(r, 20));
  assert.equal(reads, first, "not again within the minute");
  s.t += NAME_RETRY_MS + 1; await m.machines(get); m.names(get); await new Promise((r) => setTimeout(r, 20));
  assert.ok(reads > first, "tried again after it");
});

// One navigation draws the agent page twice (cached, then fresh). The Type flag the first draw took left the
// second in Watch, so a person's Type flipped back within ~0.2 s, on both linked machines. The choice now lasts while that terminal stays
// the page, and still ends for a new visit, Watch or a Reconnect.
test("a paired terminal's Type lasts through the page drawing again, and ends with the visit, Watch or a Reconnect", () => {
  const k = pairedTermInfo("dara-desk", "advisor-lead@kernel"), other = pairedTermInfo("office-lane", "advisor-lead@kernel");
  assert.equal(pairedTypedNow(k, true), false, "a paired terminal opens in Watch");
  pairedTypeChosen(k);
  assert.equal(pairedTypedNow(k, true), true, "Type: the draw right after the choice");
  assert.equal(pairedTypedNow(k, true), true, "and the page drawing again for the same navigation");
  assert.equal(pairedTypedNow(k, true), true, "and any later redraw while the terminal stays the page");
  assert.equal(pairedTypedNow(k, false), false, "another tab ends it");
  assert.equal(pairedTypedNow(k, true), false, "so coming back opens in Watch");
  pairedTypeChosen(k); pairedTypedNow(k, true);
  assert.equal(pairedTypedNow(other, true), false, "another machine's terminal opens in Watch");
  assert.equal(pairedTypedNow(k, true), false, "and so does this one, coming back");
  pairedTypeChosen(k); pairedTypedNow(k, true);
  assert.equal(pairedTypedNow("", false), false, "a place that isn't an agent ends it");
  assert.equal(pairedTypedNow(k, true), false);
  pairedTypeChosen(k); pairedTypedNow(k, true); pairedTypeChosen("");
  assert.equal(pairedTypedNow(k, true), false, "Watch or a Reconnect ends it");
});
test("the page: Type, Watch and Reconnect go through the one choice", () => {
  const index = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const term = index.slice(index.indexOf("async function terminal("), index.indexOf("\n}\n", index.indexOf("async function terminal(")));
  assert.match(term, /const choose = \(\/\*\* @type \{string\} \*\/ m\) => \{ if \(paired\) pairedTypeChosen\(m === "type" \? pairedKey : ""\);/);
  assert.match(term, /const retryPaired = \(\) => \{ pairedTyping\.delete\(pairedKey\); pairedTypeChosen\(""\);/);
});

// The listener that ends Type on leaving is registered at the mount, before any await, so leaving while the
// terminal's info read is slow (over a dial-in channel) or refused still ends the choice.
test("leaving a paired terminal during the mount's first wait ends Type; a redraw at the same address keeps it", () => {
  const k = pairedTermInfo("dara-desk", "queue-worker@kernel");
  let at = "/agents/m%3Adana-desk%3Aqueue-worker%40kernel?tab=term";
  const where = () => at;
  pairedTypeChosen(k); assert.equal(pairedTypedNow(k, true), true);
  let draw = new AbortController(); endTypeWhenLeft(draw.signal, where);
  draw.abort();   // the double draw: same address
  assert.equal(pairedTypedNow(k, true), true, "kept through a redraw of the same address");
  draw = new AbortController(); endTypeWhenLeft(draw.signal, where);
  at = "/work"; draw.abort();   // left for a place that never draws the Agents page, before the terminal drew
  at = "/agents/m%3Adana-desk%3Aqueue-worker%40kernel?tab=term";
  assert.equal(pairedTypedNow(k, true), false, "coming back opens in Watch");
});

// An agent this Studio doesn't type into: its machine's entry in Core's host registry lists it in typing_off (Core's field). The info
// route says so (Watch only), and a seat of the same machine that isn't listed keeps Type.
test("typing_off on the machine's entry: that agent's info says Watch only; another agent on the same machine keeps Type", async (t) => {
  HOSTS[0].typing_off = ["builder@team"];
  t.after(() => { delete HOSTS[0].typing_off; });
  const w = await world(t);
  assert.deepEqual(await w.get(pairedTermInfo("harbor", "builder@team")),
    { status: 200, body: { watch: true, type: false, typing: "off", ws: WS("harbor", "builder@team"), session: "builder@team", text: "" } });
  assert.equal((await w.get(pairedTermInfo("harbor", "checker@team"))).body.type, true, "not listed: Type stays");
  // A tab already open in Type asks again while it's open: the same answer, from the route it asks.
  assert.equal((await w.get(pairedTypingAt("harbor", "builder@team"))).body.typing, "off");
  assert.equal((await w.get(pairedTypingAt("harbor", "checker@team"))).body.typing, "on");
  const index = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const term = index.slice(index.indexOf("async function terminal("), index.indexOf("\n}\n", index.indexOf("async function terminal(")));
  assert.match(term, /const typingOff = r\.type === false && \(\(!!paired && \(r\.typing === "off" \|\| r\.typing === "unknown"\)\) \|\| r\.typing === "gone" \|\| \(!paired && r\.typing === "unknown"\)\);/);
  assert.match(term, /\$\{typingOff \? nothing : html`<button type="button" data-wm="type"/, "no Type control");
  assert.match(term, /typingOff \? html`<span>\$\{r\.typing === "gone" \? WATCH_WORDS\.gone\(a\.name\) : r\.typing === "unknown" \? \(paired \? WATCH_WORDS\.unchecked\(paired\.machine \|\| "that machine"\) : WATCH_WORDS\.unsure\(a\.name\)\) : WATCH_WORDS\.off\(a\.name\)\}<\/span>`/, "the line, with no Type button");
  // Open in Type when the list changes: back to Watch (the socket already refuses its keys), asked again only while open and shown.
  assert.match(term, /if \(unsure \? said === "on" : \(said === "off" \|\| said === "unknown" \|\| said === "gone"\)\) \{ if \(paired\) pairedTypeChosen\(""\); ctx\.go\(location\.pathname \+ location\.search, \{ replace: true \}\); return; \}/);
  assert.match(term, /const typingAt = paired\?\.typingAt \?\? \(typeof r\.typingAt === "string" \? r\.typingAt : ""\), typingEvery = paired \? TYPING_RECHECK_MS : LOCAL_TYPING_RECHECK_MS;/);
  assert.match(term, /if \(typingAt && \(mode === "type" \|\| unsure\)\) typeTimer = setTimeout\(recheckTyping, typingEvery\);/);
  assert.match(term, /clearTimeout\(typeTimer\)/, "stops when the tab goes");
});
