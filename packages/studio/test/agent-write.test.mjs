// An agent drives, focuses and annotates this machine's apps through this machine's OpenRig (rig studio drive|focus|annotate, behind the
// daemon's bearer): the daemon carries the request with the key it gave Studio at start. Studio takes it only with that key, from a live
// seat, for a registered app, and never from a browser; the contract's own body goes to the apps runtime with the seat as `by`.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
// The module whole, so each test fails on its own assertion where an export is missing.
import * as hostModule from "../server/host.mjs";
const { createHost } = hostModule;

const KEY = "k-0123456789abcdef0123456789abcdef";
const SEAT = "dev-impl@team";

async function host(t, { daemonKey = KEY, live = [SEAT], apps = [{ id: "quickstart", frame: "/surfaces/quickstart.html" }], cut = false, huge = false, board = [], liveBoard = false, writeMs = 0, budgetMs, focus = null, ack = null, door = null, needCookie = null } = {}) {
  const seen = [], persons = [];
  const sdk = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => { body += c; }); req.on("end", () => {
      seen.push({ method: req.method, url: req.url, origin: req.headers.origin, ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}), body: body ? JSON.parse(body) : null });
      persons.push(req.headers["x-openrig-person"] ?? null);
      // needCookie: the apps runtime behind its own door, which refuses a request without the person's cookie (a redirect to sign in).
      if (needCookie && req.headers.cookie !== needCookie) { res.writeHead(302, { location: "https://signin.example.test/start" }); res.end(); return; }
      // cut: the runtime sends its 200 headers, then the connection drops before the body is done.
      if (cut) { res.writeHead(200, { "content-type": "application/json", "content-length": "100" }); res.write('{"ok":'); setTimeout(() => res.destroy(), 20); return; }
      // huge: an answer longer than Studio carries back (1 MB), sent in pieces with no length given.
      if (huge) { res.writeHead(200, { "content-type": "application/json" }); for (let i = 0; i < 17; i++) res.write("x".repeat(64 * 1024)); res.end(); return; }
      // liveBoard: the runtime keeps the last whole-board write (after writeMs), as the real one does, and reads give what it holds.
      if (liveBoard && req.method === "POST" && req.url.startsWith("/api/annotations")) {
        const next = JSON.parse(body).records; setTimeout(() => { board = next; res.writeHead(200, { "content-type": "application/json" }); res.end(ack ?? '{"ok":true}'); }, writeMs); return;
      }
      // focus: the runtime's one focus record, whichever app last wrote it.
      if (focus && req.method === "GET" && req.url.startsWith("/api/focus")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, focus })); return; }
      // The runtime's read of a board: the marks it holds for a scope (board).
      if (req.method === "GET" && req.url.startsWith("/api/annotations")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, scope: new URL(req.url, "http://x").searchParams.get("scope"), records: board })); return; }
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, gen: 1 }));
    });
  });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  // Core's own record of which seats run here: /api/ps, then a rig's nodes.
  const fetchImpl = async (u) => {
    const p = new URL(String(u)).pathname;
    if (p === "/api/ps") return new Response(JSON.stringify([{ rigId: "r1" }]), { status: 200 });
    if (p === "/api/rigs/r1/nodes") return new Response(JSON.stringify(live.map((s) => ({ canonicalSessionName: s, sessionStatus: "running" }))), { status: 200 });
    return new Response("{}", { status: 404 });
  };
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, owner: { name: "Owner" }, writes: true, appsRoot: null,
    roots: {}, origins: [], dataDir: null, studioDir: null, sdkRuntime: `http://127.0.0.1:${sdk.address().port}`, daemonKey,
    apps, ...(budgetMs !== undefined ? { agentWriteBudgetMs: budgetMs } : {}), ...(door ? { door } : {}) };
  const h = await createHost(cfg, { fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const send = async (path, { method = "POST", body, key = KEY, seat = SEAT, origin } = {}) => {
    const headers = { "content-type": "application/json", ...(key !== null ? { "x-openrig-daemon-key": key } : {}), ...(seat ? { "x-openrig-session": seat } : {}), ...(origin ? { origin } : {}) };
    const r = await fetch(`http://127.0.0.1:${cfg.port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { send, seen, persons, cfg, board: () => board };
}

test("the key compare: the same secret matches; another, an empty one or none never does", () => {
  const { sameSecret, AGENT_WRITE } = hostModule;
  assert.equal(typeof sameSecret, "function", "host.mjs exports the key compare");
  assert.equal(sameSecret(KEY, KEY), true);
  assert.equal(sameSecret("k-x", KEY), false);
  assert.equal(sameSecret(undefined, KEY), false);
  assert.equal(sameSecret("", ""), false, "no key configured: nothing matches");
  assert.equal(sameSecret([KEY], KEY), false);
  assert.deepEqual(AGENT_WRITE.exec("/api/studio/agent-write/quickstart/drive")?.slice(1), ["quickstart", "drive"]);
  assert.equal(AGENT_WRITE.exec("/api/studio/agent-write/quickstart/delete"), null);
});

test("with the daemon's key, a live seat's drive reaches the app's runtime with the seat as `by` and the app's surface", async (t) => {
  const h = await host(t);
  const r = await h.send("/api/studio/agent-write/quickstart/drive", { body: { open: { team: "cafe" }, by: "someone-else" } });
  assert.deepEqual([r.status, r.body], [200, { ok: true, gen: 1 }]);
  assert.deepEqual(h.seen.at(-1), { method: "POST", url: "/api/drive", origin: undefined, body: { open: { team: "cafe" }, surface: "quickstart", by: SEAT } },
    "the contract's body unchanged, its surface filled in, and `by` is the seat whatever the body said");
  // A surface the body names stays; focus and annotations go to their own verbs.
  await h.send("/api/studio/agent-write/quickstart/drive", { body: { surface: "quickstart-board", say: "hi" } });
  assert.equal(h.seen.at(-1).body.surface, "quickstart-board");
  await h.send("/api/studio/agent-write/quickstart/focus", { body: { selection: "row-3" } });
  assert.deepEqual([h.seen.at(-1).url, h.seen.at(-1).body], ["/api/focus", { selection: "row-3", surface: "quickstart", by: SEAT }],
    "a focus write with no surface is this app's (so the agent's own read and --since find it)");
  await h.send("/api/studio/agent-write/quickstart/focus", { body: { selection: "row-4", surface: null } });
  assert.deepEqual(h.seen.at(-1).body, { selection: "row-4", surface: null, by: SEAT }, "an explicit null stays no app's");
  await h.send("/api/studio/agent-write/quickstart/annotations", { body: { scope: "quickstart", records: [] } });
  assert.deepEqual([h.seen.at(-1).url, h.seen.at(-1).body.by], ["/api/annotations", SEAT]);
  // Reading what the app reports: focus and drive's state, through the same route.
  const read = await h.send("/api/studio/agent-write/quickstart/focus?since=0", { method: "GET" });
  assert.equal(read.status, 200);
  assert.deepEqual([h.seen.at(-1).method, h.seen.at(-1).url], ["GET", "/api/focus?since=0"]);
});

test("refused: no key or the wrong one, a browser's Origin, a seat that isn't live, an app that isn't registered, a verb that isn't the contract's", async (t) => {
  const h = await host(t);
  const drive = "/api/studio/agent-write/quickstart/drive";
  assert.equal((await h.send(drive, { body: {}, key: null })).status, 403, "no key");
  assert.equal((await h.send(drive, { body: {}, key: "k-wrong" })).status, 403, "the wrong key");
  assert.equal((await h.send(drive, { body: {}, origin: `http://127.0.0.1:${h.cfg.port}` })).status, 403, "a browser never carries this, even from this Studio's own page");
  assert.deepEqual((await h.send(drive, { body: {}, seat: "gone@team" })).body, { ok: false, why: "That isn't a live agent on this machine." });
  assert.equal((await h.send(drive, { body: {}, seat: null })).status, 403, "no seat");
  assert.deepEqual((await h.send("/api/studio/agent-write/other/drive", { body: {} })).body, { ok: false, why: "That isn't one of this machine's apps." });
  assert.equal((await h.send("/api/studio/agent-write/quickstart/annotations?scope=quickstart", { method: "GET", seat: "gone@team" })).status, 403, "a board is read by a live seat only");
  assert.equal((await h.send(drive, { body: [1, 2] })).status, 400, "the contract's body is an object");
  assert.deepEqual(h.seen, [], "nothing refused reaches the runtime");
  const keyless = await host(t, { daemonKey: "" });
  assert.equal((await keyless.send(drive, { body: {}, key: "" })).status, 403, "a Studio given no key takes no agent's request");
});

// The project app's catalog id is local-preview, but its page polls drive under its own surface (environments.local.surface): a drive
// with no surface goes there, whether the preview has its own address (surface) or only its frame (/surfaces/<surface>.html).
// An agent reads a board as it writes one: through the daemon's key, as a live seat, for a registered app. It reads every mark on the
// board (a person's, another agent's, its own): inside the room nothing is hidden, and an agent must see a person's comment to answer it.
test("annotations: an agent reads a whole board by its scope, or its app's own board with none, up to a board's 4 MB", async (t) => {
  const marks = [{ id: "c1", by: "owner", note: "Is this the final copy?" }, { id: "a1", by: "other@team", source: "agent" }, { id: "x1" }];
  const h = await host(t, { board: marks });
  const scope = "files:home:notes/plan.md";
  const r = await h.send(`/api/studio/agent-write/quickstart/annotations?scope=${encodeURIComponent(scope)}`, { method: "GET" });
  assert.deepEqual([r.status, r.body], [200, { ok: true, scope, records: marks }]);
  assert.deepEqual([h.seen.at(-1).method, h.seen.at(-1).url], ["GET", `/api/annotations?scope=${encodeURIComponent(scope)}`]);
  // No scope: the app's own board (its catalog id, as the page's layer keys a board with no context), never the runtime's empty list.
  await h.send("/api/studio/agent-write/quickstart/annotations", { method: "GET" });
  assert.equal(h.seen.at(-1).url, "/api/annotations?scope=quickstart");
  // The project preview's surface isn't its id: its own board is still the one the page keys it by, the app's catalog id.
  const pv = await host(t, { apps: [{ id: "local-preview", surface: "site", frame: "/surfaces/site.html" }] });
  await pv.send("/api/studio/agent-write/local-preview/annotations", { method: "GET" });
  assert.equal(pv.seen.at(-1).url, "/api/annotations?scope=local-preview");
  // A board is carried whole up to 4 MB, as a write's answer is (other reads stop at 1 MB).
  const big = await host(t, { board: [{ id: "long", note: "x".repeat(1.5 * 1024 * 1024) }] });
  const b = await big.send("/api/studio/agent-write/quickstart/annotations?scope=quickstart", { method: "GET" });
  assert.deepEqual([b.status, b.body?.records?.[0]?.id], [200, "long"]);
});

test("the project app's drive with no surface goes to its own surface, not its catalog id", async (t) => {
  const framed = await host(t, { apps: [{ id: "local-preview", frame: "/surfaces/board.html" }] });
  await framed.send("/api/studio/agent-write/local-preview/drive", { body: { say: "hi" } });
  assert.equal(framed.seen.at(-1).body.surface, "board", "the frame's surface");
  await framed.send("/api/studio/agent-write/local-preview/drive", { method: "GET" });
  assert.equal(new URL(framed.seen.at(-1).url, "http://x").searchParams.get("surface"), "board", "a read polls the same surface");
  await framed.send("/api/studio/agent-write/local-preview/drive", { body: { surface: "other" } });
  assert.equal(framed.seen.at(-1).body.surface, "other", "a surface the request names stays");
  const own = await host(t, { apps: [{ id: "local-preview", frame: "/x", own: true, surface: "site" }] });
  await own.send("/api/studio/agent-write/local-preview/drive", { body: {} });
  assert.equal(own.seen.at(-1).body.surface, "site", "a preview with its own address: its registered surface");
});

// A mark names the agent that made it (the contract's optional `by`, which a host that knows the caller sets): every mark NEW to the
// stored board comes from this checked, live seat, so it's the seat's (source agent, by the seat), whatever source or `by` the caller
// sent; so the seat can change or remove it later.
test("annotations: every new mark on the agent path is this seat's (source agent, by the seat); a caller's own by or source is ignored", async (t) => {
  const h = await host(t);
  await h.send("/api/studio/agent-write/quickstart/annotations", { body: { scope: "quickstart", records: [
    { id: "m1", source: "agent", note: "new" }, { id: "m2", source: "agent", by: "someone-else@team", note: "claims another" }, { id: "m3", source: "human", by: "x@team", note: "a person's" }] } });
  assert.deepEqual(h.seen.at(-1).body.records.map((r) => [r.id, r.source, r.by]), [["m1", "agent", SEAT], ["m2", "agent", SEAT], ["m3", "agent", SEAT]]);
});

// Two agents writing marks to one board at once: each write reads the board, merges, and writes it whole, so Studio runs them one at a
// time per board; otherwise the later write would carry a board without the other's mark.
test("annotations: two agents writing one board at once both keep their marks", async (t) => {
  const h = await host(t, { live: [SEAT, "dev-qa@team"], liveBoard: true, writeMs: 40 });
  const send = (seat, id) => h.send("/api/studio/agent-write/quickstart/annotations", { seat, body: { scope: "quickstart", records: [{ id, source: "agent", note: id }] } });
  const [a, b] = await Promise.all([send(SEAT, "a1"), send("dev-qa@team", "b1")]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.deepEqual(h.board().map((r) => [r.id, r.by]).sort(), [["a1", SEAT], ["b1", "dev-qa@team"]]);
});

// Each mark is one JSON object with its own id: a null or a number stored on the board stops the layer drawing it for everyone.
test("annotations: a record that isn't an object, or an id named twice, is refused whole in the contract's words", async (t) => {
  const h = await host(t);
  const write = (records) => h.send("/api/studio/agent-write/quickstart/annotations", { body: { scope: "quickstart", records } });
  assert.deepEqual(await write([{ id: "ok1", source: "agent" }, null, 5]), { status: 400, body: { ok: false, error: "annotations write record 2 is not an object — each mark is one JSON object" } });
  assert.deepEqual(await write([[]]), { status: 400, body: { ok: false, error: "annotations write record 1 is not an object — each mark is one JSON object" } });
  assert.deepEqual(await write([{ id: "d", source: "agent" }, { id: "d", source: "agent" }]), { status: 400, body: { ok: false, error: 'annotations write names mark "d" twice — each mark has its own id' } });
  assert.equal(h.seen.filter((x) => x.method === "POST").length, 0, "nothing written");
});

// A mark with no id gets one from Studio, so its seat can change or remove it later; the answer says which id each such mark got. A
// caller's own id is kept as it came, and any id-less mark of this seat's already on the board goes when the seat replaces its list.
test("annotations: an agent's mark without an id is given one and the answer says which; a caller's own id stays; an old id-less mark goes on replace", async (t) => {
  const h = await host(t, { liveBoard: true, board: [{ note: "old, no id", source: "agent", by: SEAT }, { id: "p1", source: "person", note: "theirs" }] });
  const write = (records) => h.send("/api/studio/agent-write/quickstart/annotations", { body: { scope: "quickstart", records } });
  const r = await write([{ note: "new" }, { id: "mine1", note: "named" }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const given = h.board().find((x) => x.note === "new");
  assert.match(String(given?.id), /^mark-[0-9a-f]{12}$/, "a fresh id, Studio's");
  assert.deepEqual(r.body.assigned, [{ record: 1, id: given.id }], "the answer names it, by the record's place in the write");
  assert.deepEqual(h.board().map((x) => x.id ?? x.note).sort(), ["mine1", given.id, "p1"].sort(), "the old id-less mark of this seat's is gone; the person's stays");
  const again = await write([{ id: given.id, note: "changed" }, { id: "mine1", note: "named" }]);
  assert.equal(again.status, 200); assert.equal(again.body.assigned, undefined, "nothing assigned, nothing added to the answer");
  assert.equal(h.board().find((x) => x.id === given.id)?.note, "changed", "the seat changes it by the id it was given");
});

// A mark the board already holds keeps who made it, or that nobody was named, whatever the caller sends: a later save never moves a
// mark (an older one with no by included) onto the agent that happened to carry it.
test("annotations: a mark the stored board holds keeps its stored by, or its absence; a caller's by on it is ignored", async (t) => {
  const h = await host(t, { board: [{ id: "old", source: "agent", note: "before by" }, { id: "theirs", source: "agent", by: "reviewer@team" }] });
  await h.send("/api/studio/agent-write/quickstart/annotations", { body: { scope: "quickstart", records: [
    { id: "old", source: "agent", note: "moved" }, { id: "theirs", source: "agent", by: SEAT, note: "moved" }, { id: "fresh", source: "agent" }] } });
  assert.deepEqual(h.seen.at(-1).body.records.map((r) => [r.id, "by" in r ? r.by : "(none)"]), [["old", "(none)"], ["theirs", "reviewer@team"], ["fresh", SEAT]]);
});

// The board read before an agent's write is bounded like the write's own answer: a board past 4 MB is a failure, never read whole.
test("annotations: a stored board over 4 MB is refused while it's read, and nothing is written", async (t) => {
  const h = await host(t, { board: [{ id: "big", source: "human", note: "x".repeat(4 * 1024 * 1024 + 1) }] });
  const r = await h.send("/api/studio/agent-write/quickstart/annotations", { body: { scope: "quickstart", records: [{ id: "fresh", source: "agent" }] } });
  assert.deepEqual([r.status, r.body], [502, { ok: false, why: "The apps runtime couldn't say which marks it holds." }]);
  assert.equal(h.seen.filter((x) => x.method === "POST").length, 0, "nothing written");
});

// The runtime replaces a scope's whole board, and an agent's list is only its own marks: written as it came, it would erase the person's.
// So a seat replaces only the marks stored as its own; everything else stays as stored, where it was.
test("annotations: a seat replaces only its own marks; a person's, another agent's and an older unnamed mark stay as stored", async (t) => {
  const person = { id: "h1", source: "human", note: "a person's box" }, other = { id: "o1", source: "agent", by: "reviewer@team", note: "another agent's" };
  const legacy = { id: "l1", source: "agent", note: "an agent mark from before by" };
  const h = await host(t, { board: [person, { id: "a1", source: "agent", by: SEAT, note: "mine, first" }, other, { id: "a2", source: "agent", by: SEAT, note: "mine, dropped" }, legacy] });
  await h.send("/api/studio/agent-write/quickstart/annotations", { body: { scope: "quickstart", records: [
    { id: "a1", source: "agent", note: "mine, changed" },
    { id: "h1", source: "agent", note: "claims the person's" },
    { id: "o1", source: "agent", by: SEAT, note: "claims another agent's" },
    { id: "l1", source: "agent", note: "claims the unnamed one" },
    { id: "a3", source: "agent", by: "someone-else@team", note: "new" },
  ] } });
  assert.deepEqual(h.seen.at(-1).body.records, [
    person, { id: "a1", source: "agent", note: "mine, changed", by: SEAT }, other, legacy, { id: "a3", source: "agent", note: "new", by: SEAT },
  ], "the others as stored and in place, this seat's own mark replaced, the one it left out removed, a new one added with the seat");
  // An empty list removes only this seat's marks.
  await h.send("/api/studio/agent-write/quickstart/annotations", { body: { scope: "quickstart", records: [] } });
  assert.deepEqual(h.seen.at(-1).body.records, [person, other, legacy]);
});

test("a write that isn't a JSON object, or is empty, is refused with the contract's { ok: false, error }", async (t) => {
  const h = await host(t);
  for (const raw of ["[1,2]", "not json", ""]) {
    const r = await fetch(`http://127.0.0.1:${h.cfg.port}/api/studio/agent-write/quickstart/drive`, { method: "POST", headers: { "content-type": "application/json", "x-openrig-daemon-key": KEY, "x-openrig-session": SEAT }, body: raw });
    const b = await r.json();
    assert.deepEqual([r.status, b.ok, typeof b.error], [400, false, "string"], JSON.stringify(raw));
  }
  assert.deepEqual(h.seen.filter((x) => x.method === "POST"), [], "nothing refused reaches the runtime");
});

test("a runtime answer cut off after its headers is a failure, not an empty success", async (t) => {
  const h = await host(t, { cut: true });
  const r = await h.send("/api/studio/agent-write/quickstart/focus", { body: { selection: "row-3" } });
  assert.deepEqual([r.status, r.body], [502, { ok: false, why: "The apps runtime didn't finish its answer." }]);
});

test("a runtime answer longer than 1 MB is refused while it's read, not cut short and passed on", async (t) => {
  const h = await host(t, { huge: true });
  const r = await h.send("/api/studio/agent-write/quickstart/drive", { method: "GET" });
  assert.deepEqual([r.status, r.body], [502, { ok: false, why: "The apps runtime's answer was too long to carry back (over 1 MB)." }]);
});

test("a browser page's own app calls are unchanged: an agent claim on that path is still refused", async (t) => {
  const h = await host(t);
  const r = await fetch(`http://127.0.0.1:${h.cfg.port}/api/drive`, { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": SEAT }, body: "{}" });
  assert.equal(r.status, 403, "no Origin: the page's rule");
  assert.deepEqual(h.seen, []);
});

test("an agent's focus keeps its seat: the seat goes as the identity header, so the apps runtime's verified attribution names it", async (t) => {
  // Core starts the apps runtime with x-openrig-person as its identity header; a verified header wins over the body's `by`, and with none
  // the runtime records no one. So an agent's own write carries its checked seat there too (percent-encoded: a seat has an "@").
  const h = await host(t);
  for (const verb of ["focus", "drive", "annotations"]) {
    await h.send(`/api/studio/agent-write/quickstart/${verb}`, { body: verb === "annotations" ? { scope: "s", records: [] } : { selection: "row-3" } });
    assert.equal(h.persons.at(-1), encodeURIComponent(SEAT), verb);
  }
  await h.send("/api/studio/agent-write/quickstart/focus?since=0", { method: "GET" });
  assert.equal(h.persons.at(-1), encodeURIComponent(SEAT), "a read names the seat too");
});

// A page's save and an agent's write go through one turn per board, and the page's save is merged on this side, in that turn: so a mark
// an agent added after the page last read the board stays, and so do both when they arrive at once. The board is the scope alone, as the
// runtime stores it, so two app routes naming one scope share the turn too.
test("annotations: a page's save is merged in the board's turn, so an agent's mark made after the page's read, or at the same time, stays", async (t) => {
  const h = await host(t, { live: [SEAT, "dev-qa@team"], liveBoard: true, writeMs: 40 });
  const page = (base, records) => fetch(`http://127.0.0.1:${h.cfg.port}/api/annotations`, { method: "POST",
    headers: { "content-type": "application/json", origin: `http://127.0.0.1:${h.cfg.port}` }, body: JSON.stringify({ scope: "quickstart", base, records }) }).then((r) => r.status);
  const agent = (seat, id) => h.send("/api/studio/agent-write/quickstart/annotations", { seat, body: { scope: "quickstart", records: [{ id, source: "agent", note: id }] } });
  // The page read an empty board; an agent then marks it; the page saves its own mark against what it read.
  assert.equal((await agent(SEAT, "a1")).status, 200);
  assert.equal(await page([], [{ id: "p1", source: "person", note: "p1" }]), 200);
  assert.deepEqual(h.board().map((r) => r.id).sort(), ["a1", "p1"], "the agent's mark made after the page's read stays");
  // At the same time: a page save and another agent's write both keep their marks.
  const [p, b] = await Promise.all([page([{ id: "p1", source: "person", note: "p1" }], [{ id: "p1", source: "person", note: "p1" }, { id: "p2", source: "person", note: "p2" }]), agent("dev-qa@team", "b1")]);
  assert.deepEqual([p, b.status], [200, 200]);
  assert.deepEqual(h.board().map((r) => r.id).sort(), ["a1", "b1", "p1", "p2"]);
});

// A write waiting its board's turn is the caller's only while the caller waits: one whose caller has gone (the daemon gave up) is never
// written, and one that would start after this Studio's budget (inside the daemon's own 15 s) is refused with nothing written.
test("annotations: a queued write is never written once its caller has gone, or past this Studio's budget", async (t) => {
  const h = await host(t, { live: [SEAT, "dev-qa@team"], liveBoard: true, writeMs: 400, budgetMs: 250 });
  const path = "/api/studio/agent-write/quickstart/annotations";
  const first = h.send(path, { seat: SEAT, body: { scope: "quickstart", records: [{ id: "a1", source: "agent" }] } });
  await new Promise((r) => setTimeout(r, 30));
  // Queued behind the first write; its caller gives up while it waits.
  const ac = new AbortController();
  const gone = fetch(`http://127.0.0.1:${h.cfg.port}${path}`, { method: "POST", signal: ac.signal,
    headers: { "content-type": "application/json", "x-openrig-daemon-key": KEY, "x-openrig-session": "dev-qa@team" },
    body: JSON.stringify({ scope: "quickstart", records: [{ id: "b1", source: "agent" }] }) }).catch(() => "aborted");
  // Also queued: one whose turn comes after the budget has run out.
  const late = h.send(path, { seat: "dev-qa@team", body: { scope: "quickstart", records: [{ id: "c1", source: "agent" }] } });
  await new Promise((r) => setTimeout(r, 30)); ac.abort();
  assert.equal((await first).status, 200);
  assert.equal(await gone, "aborted");
  const l = await late;
  assert.equal(l.status, 504, JSON.stringify(l.body)); assert.match(String(l.body?.why), /nothing was written/);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(h.board().map((r) => r.id), ["a1"], "neither the abandoned write nor the late one was written");
});

// The runtime keeps one focus record, whichever app wrote it last: an agent asking about one app never gets another app's view or
// selection as that app's. A record from the app's own surface is passed on as it came.
test("focus: an agent's read for one app never answers with another app's focus record", async (t) => {
  const other = await host(t, { focus: { surface: "notes", selection: ["row-9"], view: { page: "x" }, note: null, at: "2026-12-26T03:00:00Z", by: null } });
  const r = await other.send("/api/studio/agent-write/quickstart/focus", { method: "GET" });
  assert.equal(r.status, 200);
  assert.equal(r.body.focus, null, JSON.stringify(r.body)); assert.match(String(r.body.why), /hasn't said what it's showing/);
  const own = await host(t, { focus: { surface: "quickstart", selection: ["row-3"], view: { page: "team" }, note: null, at: "2026-12-26T03:00:00Z", by: null } });
  const o = await own.send("/api/studio/agent-write/quickstart/focus", { method: "GET" });
  assert.deepEqual(o.body.focus.selection, ["row-3"], "its own record passes as it came");
});

// A write waiting behind a long one is refused at this Studio's budget, while the daemon still waits, not only once that one finishes;
// the late write is never written after.
test("annotations: a queued write is refused at the budget even while the write ahead of it is still running", async (t) => {
  const h = await host(t, { live: [SEAT, "dev-qa@team"], liveBoard: true, writeMs: 1500, budgetMs: 250 });
  const path = "/api/studio/agent-write/quickstart/annotations";
  const first = h.send(path, { seat: SEAT, body: { scope: "quickstart", records: [{ id: "a1", source: "agent" }] } });
  await new Promise((r) => setTimeout(r, 30));
  const t0 = Date.now(), l = await h.send(path, { seat: "dev-qa@team", body: { scope: "quickstart", records: [{ id: "c1", source: "agent" }] } });
  assert.equal(l.status, 504, JSON.stringify(l.body)); assert.match(String(l.body?.why), /nothing was written/);
  assert.ok(Date.now() - t0 < 1000, `answered at the budget, not after the write ahead (${Date.now() - t0} ms)`);
  assert.equal((await first).status, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(h.board().map((r) => r.id), ["a1"], "the refused write was never written");
});

// A focus record that names no app (surface null or missing, as a partial focus write can leave it) isn't this app's either.
test("focus: a record with no surface, or a null one, is no app's: the read says the app hasn't said what it's showing", async (t) => {
  for (const focus of [{ surface: null, selection: ["row-9"], view: { page: "x" } }, { selection: ["row-9"], view: { page: "x" } }]) {
    const h = await host(t, { focus });
    const r = await h.send("/api/studio/agent-write/quickstart/focus", { method: "GET" });
    assert.equal(r.status, 200); assert.equal(r.body.focus, null, JSON.stringify(r.body)); assert.match(String(r.body.why), /hasn't said what it's showing/);
  }
});

// The page's merged save still carries the page's Origin to the apps runtime, which keeps its own check of it.
test("annotations: a page's merged save carries the page's Origin on to the apps runtime", async (t) => {
  const h = await host(t, { liveBoard: true });
  const origin = `http://127.0.0.1:${h.cfg.port}`;
  const r = await fetch(`${origin}/api/annotations`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ scope: "quickstart", base: [], records: [{ id: "p1", source: "person" }] }) });
  assert.equal(r.status, 200);
  const post = h.seen.filter((x) => x.method === "POST" && x.url.startsWith("/api/annotations")).at(-1);
  assert.equal(post?.origin, origin);
});

// The runtime answers a board write with the whole board: a board bigger than 1 MB (but within what a merge reads) is a saved board,
// never a failure reported for a write that was made.
test("annotations: a write the runtime answers with a board over 1 MB is reported as saved, on the page's path and the agent's", async (t) => {
  const big = JSON.stringify({ ok: true, records: [{ id: "x", note: "n".repeat(1_200_000) }] });
  const h = await host(t, { liveBoard: true, ack: big });
  const origin = `http://127.0.0.1:${h.cfg.port}`;
  const page = await fetch(`${origin}/api/annotations`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ scope: "quickstart", base: [], records: [{ id: "p1", source: "person" }] }) });
  assert.equal(page.status, 200, (await page.clone().text()).slice(0, 200));
  const agent = await h.send("/api/studio/agent-write/quickstart/annotations", { body: { scope: "quickstart", records: [{ id: "a1", source: "agent" }] } });
  assert.equal(agent.status, 200, JSON.stringify(agent.body)?.slice(0, 200));
});

// A page's save is written even if its page has gone while it waited its board's turn (the tab closed just after a mark): it carries
// only that page's own change, so writing it late harms no one, and dropping it would lose the person's last mark.
test("annotations: a page's save is written even after its page has gone while it waited its board's turn", async (t) => {
  const h = await host(t, { liveBoard: true, writeMs: 400 });
  const origin = `http://127.0.0.1:${h.cfg.port}`;
  const first = h.send("/api/studio/agent-write/quickstart/annotations", { body: { scope: "quickstart", records: [{ id: "a1", source: "agent" }] } });
  await new Promise((r) => setTimeout(r, 30));
  const ac = new AbortController();
  const gone = fetch(`${origin}/api/annotations`, { method: "POST", signal: ac.signal, headers: { "content-type": "application/json", origin }, body: JSON.stringify({ scope: "quickstart", base: [], records: [{ id: "p1", source: "person" }] }) }).catch(() => "aborted");
  await new Promise((r) => setTimeout(r, 30)); ac.abort();
  assert.equal((await first).status, 200); assert.equal(await gone, "aborted");
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(h.board().map((r) => r.id).sort(), ["a1", "p1"], "the person's mark from the closed page is written, beside the agent's");
});

// The runtime accepted the page's save but answered with a board too long to carry back (over 4 MB): said as saved, never as a write
// that may not have happened.
test("annotations: a page's save the runtime accepted, answered with a board over 4 MB, says it was saved", async (t) => {
  const h = await host(t, { liveBoard: true, ack: JSON.stringify({ ok: true, records: [{ id: "x", note: "n".repeat(4_300_000) }] }) });
  const origin = `http://127.0.0.1:${h.cfg.port}`;
  const r = await fetch(`${origin}/api/annotations`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ scope: "quickstart", base: [], records: [{ id: "p1", source: "person" }] }) });
  const b = await r.json();
  assert.equal(r.status, 502); assert.match(String(b.why), /saved the board, but its answer was too long to read/);
  assert.deepEqual(h.board().map((x) => x.id), ["p1"], "and it was written");
});
// A page's save carries both what the page last read and its list, so a board up to 4 MB still saves from a page.
// Behind a door, the apps runtime admits only a request that carries the person's own credentials: a page's merged save reads and
// writes the board with that page's forwarded headers, as any page request through Studio does.
test("annotations: behind a door, a page's merged save carries its own credentials to the board's read and its write", async (t) => {
  const fs = (await import("node:fs")).default, os = (await import("node:os")).default, path = (await import("node:path")).default;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "door-cookie-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const door = path.join(dir, "door.mjs");
  fs.writeFileSync(door, `export default () => ({ admission: { http(req, res, ok) { ok({ id: "rosa", address: "rosa@external" }); }, upgrade(req, socket, head, ok) { ok({ id: "rosa", address: "rosa@external" }); } } });\n`);
  const h = await host(t, { liveBoard: true, door, needCookie: "door=ok" });
  const origin = `http://127.0.0.1:${h.cfg.port}`;
  const r = await fetch(`${origin}/api/annotations`, { method: "POST", headers: { "content-type": "application/json", origin, cookie: "door=ok" },
    body: JSON.stringify({ scope: "quickstart", base: [], records: [{ id: "m1", source: "person", note: "mine" }] }) });
  assert.equal(r.status, 200, (await r.text()).slice(0, 200));
  assert.deepEqual(h.board().map((x) => x.id), ["m1"]);
  assert.ok(h.seen.filter((x) => x.url.startsWith("/api/annotations")).every((x) => x.cookie === "door=ok"), "both requests carried the page's cookie");
});

test("annotations: a page's save of a board over 2 MB (base and list together over 4 MB) is taken", async (t) => {
  const h = await host(t, { liveBoard: true });
  const origin = `http://127.0.0.1:${h.cfg.port}`, big = [{ id: "m1", source: "person", note: "n".repeat(2_200_000) }];
  h.board().push(...big);
  const r = await fetch(`${origin}/api/annotations`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ scope: "quickstart", base: big, records: [...big, { id: "p2", source: "person" }] }) });
  assert.equal(r.status, 200, (await r.text()).slice(0, 200));
});

test("behind a door that sends everyone to its sign-in, OpenRig's key-carrying request reaches the app, never the door's redirect", async (t) => {
  const fs = (await import("node:fs")).default, os = (await import("node:os")).default, path = (await import("node:path")).default;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "door-redirect-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const door = path.join(dir, "door.mjs");
  fs.writeFileSync(door, `export default () => ({ admission: { http(req, res) { res.writeHead(302, { location: "https://signin.example.test/start" }); res.end(); }, upgrade(req, socket) { socket.destroy(); } } });\n`);
  const { send, seen, cfg } = await host(t, { door });
  const r = await send("/api/studio/agent-write/quickstart/drive", { body: { action: "open" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(seen.length, 1, "the app got the drive");
  // Without the key, the door decides: its redirect, and nothing reaches the app.
  const keyless = await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agent-write/quickstart/drive`, { method: "POST", redirect: "manual",
    headers: { "content-type": "application/json", "x-openrig-session": SEAT }, body: "{}" });
  assert.equal(keyless.status, 302); await keyless.body?.cancel();
  assert.equal(seen.length, 1, "nothing more reached the app");
  // The key never passes a Funnel's public request: refused before the door, as without one.
  const relayed = await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agent-write/quickstart/drive`, { method: "POST", redirect: "manual",
    headers: { "content-type": "application/json", "x-openrig-session": SEAT, "x-openrig-daemon-key": KEY, [hostModule.FUNNEL_MARKER]: "1" }, body: "{}" });
  assert.equal(relayed.status, 403); await relayed.body?.cancel();
  assert.equal(seen.length, 1, "the relayed request never reached the app");
});

// The runtime merges a focus write into its one record and keeps the fields the write doesn't name. A write this route makes the app's own
// (no surface named) must not take over another app's selection, view or note with it: the fields it leaves out are cleared then.
test("focus: a write that takes the record over from another app clears the fields it doesn't name; over its own record it keeps them", async (t) => {
  const other = await host(t, { focus: { surface: "notes", selection: ["row-9"], view: { page: "x" }, note: "theirs", at: "2026-12-26T03:00:00Z", by: null } });
  await other.send("/api/studio/agent-write/quickstart/focus", { body: { selection: "row-3" } });
  assert.deepEqual(other.seen.at(-1).body, { selection: "row-3", surface: "quickstart", view: null, note: null, by: SEAT });
  const own = await host(t, { focus: { surface: "quickstart", selection: ["row-1"], view: { page: "team" }, note: "mine", at: "2026-12-26T03:00:00Z", by: null } });
  await own.send("/api/studio/agent-write/quickstart/focus", { body: { view: { page: "home" } } });
  assert.deepEqual(own.seen.at(-1).body, { view: { page: "home" }, surface: "quickstart", by: SEAT }, "its own record: the rest stays");
});
