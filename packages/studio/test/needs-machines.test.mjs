// Multi-machine: Needs you across machines. Home's Core fans the person's open asks in from each machine home subscribes to
// (GET /api/queue/attention-aggregate: { items: rows stamped with hostId, hosts: [{ hostId, status }] }, feed/attention-aggregator.ts),
// and an answer, a reply or a Withdraw goes back to that machine through mission-control's hostId forward. Invented daemon and machines.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as needs, MACHINES_WORDS, remoteRevision, forgetKeptAsks, KEPT_ASKS_MS, keptAsksSize } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); forgetKeptAsks(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const HOME = "qitem-20261123000000-aaaaaaaa", REMOTE = "qitem-20261123000001-bbbbbbbb", SAMS = "qitem-20261123000002-cccccccc", DONE = "qitem-20261123000003-dddddddd";
const row = (qitemId, extra) => ({ qitemId, summary: "Approve the plan", state: "pending", destinationSession: "maya@external", sourceSession: "lead@team", tags: [], tsUpdated: "2026-11-23T00:00:00Z", decisionRevision: "r1", humanIntent: "decision", ...extra });

function fake({ aggregate = true } = {}) {
  const home = new Map([[HOME, row(HOME)]]);
  // As Core answers: the aggregate's rows carry no decisionRevision.
  const bare = (r) => { const { decisionRevision: _r, ...rest } = r; return rest; };
  const laptop = new Map([[REMOTE, bare(row(REMOTE, { summary: "Merge the laptop's branch", sourceSession: "builder@team" }))], [SAMS, bare(row(SAMS, { destinationSession: "sam@external" }))], [DONE, bare(row(DONE, { state: "done" }))]]);
  const hosts = { laptop: "ok" }, posts = [], reads = [], creates = [];
  const attention = () => [...home.values()].filter((r) => r.state === "pending").map((r) => ({ id: `queue:${r.qitemId}`, kind: "action", asker: r.sourceSession, revision: r.decisionRevision }));
  const d = async (p) => {
    const u = new URL(p, "http://d"); reads.push(u.pathname + u.search);
    // A home Core before the queue read-through (0.7.25-0.7.28): a queue path for another machine is refused, never read at home.
    if (u.searchParams.has("host") && u.pathname.startsWith("/api/queue/") && u.pathname !== "/api/queue/attention-aggregate") return { status: 403, body: { error: "read_through_path_not_allowed" } };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { readAt: "x", perspective: { basis: "chosen-here" }, items: attention(), sources: [{ source: "queue", state: "available" }] } };
    if (u.pathname === "/api/queue/attention-aggregate") {
      if (!aggregate) return { status: 404, body: null };
      const items = [...[...home.values()].map((r) => ({ ...r, hostId: "local" }))];
      for (const [id, st] of Object.entries(hosts)) if (st === "ok") items.push(...[...laptop.values()].filter((r) => r.state !== "done").map((r) => ({ ...r, hostId: id })));
      return { status: 200, body: { items, hosts: [{ hostId: "local", status: "ok" }, ...Object.entries(hosts).map(([hostId, status]) => ({ hostId, status }))] } };
    }
    if (u.pathname === "/api/queue/list") { const dd = u.searchParams.get("destinationSession"); return { status: 200, body: [...home.values()].filter((r) => !dd || r.destinationSession === dd) }; }
    const m = u.pathname.match(/^\/api\/queue\/([^/]+)$/);
    if (m) { const r = home.get(decodeURIComponent(m[1])); return r ? { status: 200, body: r } : { status: 404, body: null }; }
    return { status: 404, body: null };
  };
  d.post = async (_p, b) => {
    // The withdraw notice: a queue row to the asker, forwarded by hostId. d.createFails makes it not go through.
    if (_p === "/api/queue/create") { creates.push(b); return d.createFails ? { status: 502, body: { error: "remote_queue_write_failed", failureClass: "unreachable" } } : { status: 200, body: { qitemId: "qitem-20261123120000-eeeeeeeeeeeeeeee" } }; }
    posts.push(b);
    // Home's Core relays the other machine's failure as 502 remote_action_failed (routes/mission-control.ts on Core main).
    if (b.hostId && d.relay) return d.relay(b);
    const where = b.hostId ? laptop : home, r = where.get(b.qitemId);
    if (!r) return { status: 404, body: { error: "not found" } };
    if (b.verb === "answer") { if (b.expectedRevision !== undefined && r.decisionRevision !== b.expectedRevision) return { status: 409, body: { message: "stale" } }; where.set(r.qitemId, { ...r, state: "done", decisionRevision: "r2" }); }
    return { status: 200, body: { ok: true } };
  };
  return { d, home, laptop, hosts, posts, reads, creates };
}
const cfgOf = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), "needs-machines-")); dirs.push(x); return { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, "data"), daemonId: "d-machines", roots: { work: x } }; };
async function call(d, cfg, { method = "GET", p, body, who = "maya" }) {
  const r = {};
  await needs({ method, url: `http://x/api/places/needs/${p}`, body }, {}, { path: p.split("?")[0], viewer: { owner: true, entityId: who }, daemon: d, cfg,
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => JSON.stringify(body ?? {}) });
  return r;
}
const OP = (n) => `op-machines-${String(n).padStart(4, "0")}`;

test("Needs you lists the team's open asks on another machine beside home's, each with its machine and whose it is; nothing closed", async () => {
  const f = fake(), cfg = cfgOf();
  const r = await call(f.d, cfg, { p: "items" });
  assert.equal(r.body.known, true);
  const byId = new Map(r.body.items.map((i) => [i.id, i]));
  assert.ok(byId.has(HOME) && byId.has(REMOTE), [...byId.keys()].join(","));
  assert.equal(byId.get(HOME).machine, undefined, "home's own item names no machine");
  assert.equal(byId.get(REMOTE).machine, "laptop");
  assert.equal(byId.get(REMOTE).title, "Merge the laptop's branch");
  assert.deepEqual([byId.get(REMOTE).from.kind, byId.get(REMOTE).from.name], ["agent", "builder"], "another machine's seat reads as its name");
  assert.equal(byId.get(REMOTE).for, undefined, "Maya's own: no 'For' label");
  assert.equal(byId.get(SAMS)?.for?.id, "sam", "another person's ask on that machine is in the team's list, labelled for them");
  assert.ok(!byId.has(DONE));
  assert.equal(r.body.partial, null);
});

test("a machine that can't be read is said, and home's list still shows; a Core without the aggregate adds nothing", async () => {
  const f = fake(); f.hosts.laptop = "unreachable"; f.hosts["hosted-2"] = "auth-failed";
  const r = await call(f.d, cfgOf(), { p: "items" });
  assert.deepEqual(r.body.items.map((i) => i.id), [HOME]);
  assert.match(r.body.partial ?? "", /^2 of your machines couldn't be checked just now, so their questions for you may be missing/, "no names known: counted, never raw ids");
  assert.doesNotMatch(r.body.partial ?? "", /laptop|hosted-2/);
  assert.equal(MACHINES_WORDS.down(["Research team"]), "Research team couldn't be checked just now, so its questions for you may be missing. Check again in a moment.");
  assert.equal(MACHINES_WORDS.down([], 1), "One of your machines couldn't be checked just now, so its questions for you may be missing. Check again in a moment.");
  assert.match(MACHINES_WORDS.down(["Research team"], 1), /^Research team and 1 other machine couldn't be checked just now, so their/);
  assert.match(MACHINES_WORDS.down(["A", "B"], 2), /^A, B and 2 other machines couldn't/);
  // Named machines alone read as a list, never "A, B couldn't" (as the not-connected line names them).
  assert.match(MACHINES_WORDS.down(["Barn Mac", "Office"]), /^Barn Mac and Office couldn't be checked just now, so their/);
  assert.match(MACHINES_WORDS.down(["A", "B", "C"]), /^A, B and C couldn't/);
  const old = fake({ aggregate: false });
  const o = await call(old.d, cfgOf(), { p: "items" });
  assert.deepEqual(o.body.items.map((i) => i.id), [HOME]); assert.equal(o.body.partial, null);
});

test("answering another machine's ask goes to that machine (hostId), as the person; it then leaves the list as Decided", async () => {
  const f = fake(), cfg = cfgOf();
  const drawn = (await call(f.d, cfg, { p: "items" })).body.items.find((i) => i.id === REMOTE);
  assert.match(drawn.revision, /^s1:[0-9a-f]{32}$/, "no Core revision on the aggregate's row: Studio's own");
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", revision: drawn.revision, text: "Merge it", operationId: OP(1) } });
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(r.body.outcome, "recorded");
  assert.equal(r.body.item.open, false, "closed there: it left that machine's open list");
  assert.deepEqual([r.body.item.state, r.body.item.stateWords], ["done", "Done"]);
  const post = f.posts.at(-1);
  assert.equal(post.verb, "answer"); assert.equal(post.hostId, "laptop"); assert.equal(post.qitemId, REMOTE); assert.equal(post.actorSession, "maya@external");
  assert.equal(post.expectedRevision, undefined, "Core can't check Studio's revision, so none is sent");
  assert.equal(f.laptop.get(REMOTE).state, "done");
  assert.ok(!f.reads.some((x) => x === `/api/queue/${REMOTE}`), "never read as if it were home's own row");
  const after = await call(f.d, cfg, { p: "items" });
  assert.ok(!after.body.items.some((i) => i.id === REMOTE));
});

test("a machine that was read and then can't be keeps its last asks, with when they were read, so the count doesn't drop (22 then '5+')", async () => {
  const f = fake(), cfg = cfgOf();
  const first = await call(f.d, cfg, { p: "items" });
  assert.ok(first.body.items.some((i) => i.id === REMOTE && !i.asOf), "read: the laptop's ask, current");
  f.hosts.laptop = "unreachable";
  const second = await call(f.d, cfgOf(), { p: "items" });
  const kept = second.body.items.find((i) => i.id === REMOTE);
  assert.ok(kept, "still listed while its machine can't be read");
  assert.ok(Number.isFinite(Date.parse(kept.asOf)), "with the time it was last read");
  assert.match(second.body.partial ?? "", /couldn't be checked just now/, "and the machine is still said to be unread");
});

test("a down machine's kept asks last KEPT_ASKS_MS, then leave the list (still unread, never as current)", async () => {
  const f = fake();
  await call(f.d, cfgOf(), { p: "items" });
  f.hosts.laptop = "unreachable";
  const real = Date.now;
  try {
    Date.now = () => real() + KEPT_ASKS_MS - 60_000;
    assert.ok((await call(f.d, cfgOf(), { p: "items" })).body.items.some((i) => i.id === REMOTE && i.asOf), "inside the window: kept, with its time");
    Date.now = () => real() + KEPT_ASKS_MS + 60_000;
    const late = await call(f.d, cfgOf(), { p: "items" });
    assert.ok(!late.body.items.some((i) => i.id === REMOTE), "after it: gone");
    assert.match(late.body.partial ?? "", /couldn't be checked just now/, "and the machine is still said to be unread");
  } finally { Date.now = real; }
});

test("an entry past its window goes on anyone's read: a person who never comes back leaves nothing kept", async () => {
  const f = fake();
  await call(f.d, cfgOf(), { p: "items" });   // maya's read keeps her machines' asks
  assert.ok(keptAsksSize() > 0);
  const real = Date.now;
  try {
    Date.now = () => real() + KEPT_ASKS_MS + 60_000;
    f.hosts.laptop = "unreachable";
    await call(f.d, cfgOf(), { p: "items", who: "sam" });   // only sam reads, later
    assert.equal(keptAsksSize(), 0, "maya's old entries are gone though she never read again");
  } finally { Date.now = real; }
});

test("kept asks are the team's: another viewer of a shared Studio gets them too, labelled with whose they are", async () => {
  const f = fake();
  await call(f.d, cfgOf(), { p: "items" });   // maya's read keeps her laptop ask
  f.hosts.laptop = "unreachable";
  const sam = await call(f.d, cfgOf(), { p: "items", who: "sam" });
  const kept = sam.body.items.find((i) => i.id === REMOTE);
  assert.ok(kept?.asOf, "maya's kept ask is listed for sam, as of when it was read");
  assert.equal(kept.for?.id, "maya");
  assert.ok((await call(f.d, cfgOf(), { p: "items" })).body.items.some((i) => i.id === REMOTE && i.asOf), "maya still has hers");
});

test("an answer must name the item's own machine; a stale revision is refused; an unreachable machine sends nothing", async () => {
  const f = fake(), cfg = cfgOf();
  let r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: REMOTE, revision: "r1", text: "x", operationId: OP(2) } });
  assert.notEqual(r.code, 200, "without its machine it's read as home's, where it isn't");
  r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: REMOTE, machine: "../laptop", revision: "r1", text: "x", operationId: OP(3) } });
  assert.equal(r.code, 400); assert.equal(r.body.why, "Which machine?");
  r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: HOME, machine: "laptop", revision: "r1", text: "x", operationId: OP(4) } });
  assert.equal(r.code, 404, "home's item isn't on the laptop");
  const seen = remoteRevision(f.laptop.get(REMOTE));
  f.laptop.set(REMOTE, { ...f.laptop.get(REMOTE), body: "Changed: merge into release instead?", tsUpdated: "2026-11-23T00:05:00Z" });
  r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", revision: seen, text: "x", operationId: OP(5) } });
  assert.equal(r.code, 409, "it changed on the laptop since the page drew it"); assert.equal(r.body.outcome, "changed");
  const now = remoteRevision(f.laptop.get(REMOTE));
  r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: SAMS, machine: "laptop", revision: remoteRevision(f.laptop.get(SAMS)), text: "x", operationId: OP(6) } });
  assert.equal(r.code, 200, "another person's ask is answered from here too (no walls inside): " + JSON.stringify(r.body));
  f.hosts.laptop = "unreachable"; const before = f.posts.length;
  r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", revision: now, text: "x", operationId: OP(7) } });
  assert.equal(r.code, 503); assert.equal(r.body.outcome, "unread", "read first, so nothing went: a definite no, never \"not confirmed\""); assert.equal(f.posts.length, before, "nothing was sent");
});

test("a reply (a note) and Withdraw on another machine's ask go to that machine too", async () => {
  const f = fake(), cfg = cfgOf();
  let r = await call(f.d, cfg, { method: "POST", p: "reply", body: { viewKey: "maya", id: REMOTE, machine: "laptop", text: "Which branch?", operationId: OP(8), revision: remoteRevision(f.laptop.get(REMOTE)) } });
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(f.posts.at(-1).verb, "annotate"); assert.equal(f.posts.at(-1).hostId, "laptop");
  r = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", layer: "withdrawn", reason: "Not needed now" } });
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(f.posts.at(-1).hostId, "laptop");
  // Withdraw answers through Core (Core replies to the asking seat once and closes the ask), on its machine.
  const wd = f.posts.at(-1);
  assert.deepEqual([wd.verb, wd.hostId, wd.decision, wd.expectedRevision], ["answer", "laptop", "Declined by maya: Not needed now", undefined], JSON.stringify(wd));
  assert.deepEqual(r.body.tell, { told: true, name: "builder" });
  const n = f.posts.length;
  r = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", layer: "withdrawn", reason: "Not needed now" } });
  assert.equal(r.code, 200); assert.equal(f.posts.length, n, "withdrawing again with the same reason sends nothing twice");
  // Closed in Core now (it left the laptop's open list), it still lists under Withdrawn, from Studio's record, and not under Decided.
  const listed = (await call(f.d, cfg, { p: "items?layer=withdrawn" })).body.items.find((i) => i.id === REMOTE && i.machine === "laptop");
  assert.ok(listed, "listed under Withdrawn"); assert.equal(listed.title, "Merge the laptop's branch"); assert.equal(listed.readOnly, true);
  r = await call(f.d, cfg, { method: "POST", p: "reply", body: { viewKey: "maya", id: HOME, text: "Home note", operationId: OP(9), revision: "r1" } });
  assert.equal(r.code, 200); assert.equal(f.posts.at(-1).hostId, undefined, "home's own item stays home's");
});

// Two machines can hold the same qitem id. Each is the person's own question, so the
// list keys on (machine, id), and an action goes to the card's own machine.
test("the same qitem id on home and on two other machines is three questions, each with its machine; an action reaches its own machine", async () => {
  const f = fake(), cfg = cfgOf();
  f.laptop.set(HOME, { ...row(HOME, { summary: "The laptop's own question" }), decisionRevision: undefined });
  f.hosts["station-b"] = "ok";   // the fake's second machine answers the same rows: REMOTE and HOME exist on both
  const r = await call(f.d, cfg, { p: "items" });
  const keys = r.body.items.map((i) => `${i.machine ?? "home"}:${i.id}`).sort();
  assert.deepEqual(keys, [`station-b:${HOME}`, `station-b:${REMOTE}`, `station-b:${SAMS}`, `home:${HOME}`, `laptop:${HOME}`, `laptop:${REMOTE}`, `laptop:${SAMS}`].sort(), keys.join(" "));
  const deskRemote = r.body.items.find((i) => i.id === REMOTE && i.machine === "station-b");
  const a = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: REMOTE, machine: "station-b", revision: deskRemote.revision, text: "Station B: yes", operationId: OP(90) } });
  assert.equal(a.code, 200, JSON.stringify(a.body));
  assert.equal(f.posts.at(-1).hostId, "station-b", "station-b's card answers on station-b, never the laptop");
});

test("the page keys a card by (machine, id): home's by its id, another machine's as '<machine>/<id>' (never equal to a home id, even one with ':')", async () => {
  const { keyOf } = await import("../web/places/needs/index.mjs");
  assert.equal(keyOf({ id: HOME }), HOME);
  assert.equal(keyOf({ id: HOME, machine: "laptop" }), `laptop/${HOME}`);
  // A qitem id may contain ':' (Core takes a caller's --id), so home's "laptop:<id>" must never equal laptop's "<id>".
  assert.notEqual(keyOf({ id: `laptop:${REMOTE}` }), keyOf({ id: REMOTE, machine: "laptop" }));
  assert.notEqual(keyOf({ id: REMOTE, machine: "laptop" }), keyOf({ id: REMOTE, machine: "station-b" }));
});

// A laptop asleep on the tailnet doesn't refuse the connection, so Core's aggregate waits its 5 s for it on every
// read (a Withdraw took 10.1 s on the laptop's ask and 5.6 s on home's own; 0.18 s with that machine gone).
const aggReads = (f) => f.reads.filter((x) => x === "/api/queue/attention-aggregate").length;

test("an action on home's own ask never waits on the other machines", async () => {
  for (const [p, extra] of [["reply", { text: "Home note", operationId: OP(20), revision: "r1" }], ["layer", { layer: "withdrawn", reason: "Not now" }], ["answer", { text: "Yes", operationId: OP(21), revision: "r1" }]]) {
    const f = fake(), cfg = cfgOf(); const before = aggReads(f);
    const r = await call(f.d, cfg, { method: "POST", p, body: { viewKey: "maya", id: HOME, ...extra } });
    assert.equal(r.code, 200, `${p}: ${JSON.stringify(r.body)}`);
    assert.equal(aggReads(f) - before, 0, `${p} on home's ask read the other machines`);
  }
});

test("an action on another machine's ask reads the other machines once per check, never again to ask 'is it yours'", async () => {
  for (const [p, extra, most] of [["reply", { text: "Which branch?", operationId: OP(22) }, 1], ["layer", { layer: "withdrawn", reason: "Not now" }, 1], ["answer", { text: "Merge it", operationId: OP(23) }, 2]]) {
    const f = fake(), cfg = cfgOf();
    const rev = remoteRevision(f.laptop.get(REMOTE)); const before = aggReads(f);
    const r = await call(f.d, cfg, { method: "POST", p, body: { viewKey: "maya", id: REMOTE, machine: "laptop", revision: rev, ...extra } });
    assert.equal(r.code, 200, `${p}: ${JSON.stringify(r.body)}`);
    assert.equal(aggReads(f) - before, most, `${p}: one read before${most === 2 ? " and one after" : ""}`);
  }
  // Another person's ask on that machine takes the same action from the same single read (no walls inside).
  const f = fake(), cfg = cfgOf(); const before = aggReads(f);
  const r = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: SAMS, machine: "laptop", layer: "withdrawn", reason: "x" } });
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(f.posts.at(-1).qitemId, SAMS); assert.equal(aggReads(f) - before, 1);
});

test("with another machine unchecked, the badge is never a sure count", async () => {
  const f = fake(), cfg = cfgOf();
  let b = await call(f.d, cfg, { p: "badge" });
  assert.equal(b.body.partial, undefined, "every machine checked: a sure count");
  const g = fake(); g.hosts.laptop = "unreachable";
  // Read a moment ago (above): the laptop's last asks are kept, still counted, and the count still says some may be missing.
  b = await call(g.d, cfgOf(), { p: "badge" });
  assert.equal(b.body.count, 2, "home's own ask and the laptop's kept one"); assert.equal(b.body.partial, true, "laptop unread now: 'n+'");
  // Never read: only home's own counts, as before.
  forgetKeptAsks();
  b = await call(g.d, cfgOf(), { p: "badge" });
  assert.equal(b.body.count, 1, "home's own ask still counts"); assert.equal(b.body.partial, true, "laptop's asks may be missing: 'n+'");
});

test("an ask reworded on its machine (only its title changed) is refused, never answered against the old card", async () => {
  const f = fake(), cfg = cfgOf();
  const seen = remoteRevision(f.laptop.get(REMOTE));
  // Core 0.7.21: `rig queue update --summary` changes the title and leaves tsUpdated as it was.
  f.laptop.set(REMOTE, { ...f.laptop.get(REMOTE), summary: "Merge the laptop's branch into release" });
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", revision: seen, text: "Merge it", operationId: OP(24) } });
  assert.equal(r.code, 409, JSON.stringify(r.body)); assert.equal(r.body.outcome, "changed"); assert.equal(f.posts.length, 0);
});

// Later / Withdrawn were stored by bare qitem id, so setting laptop's qitem-X aside also hid home's
// qitem-X. They're stored by (machine, id) now; home's records keep their bare id (so older records still read).
async function itemsIn(d, cfg, layer) {
  const r = {};
  await needs({ method: "GET", url: `http://x/api/places/needs/items?layer=${layer}` }, {}, { path: "items", viewer: { owner: true, entityId: "maya" }, daemon: d, cfg,
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => "{}" });
  return r.body.items;
}
test("Later on another machine's item sets aside only that machine's; home's item with the same id stays waiting, and home's records read as before", async () => {
  const f = fake(), cfg = cfgOf();
  f.home.set(REMOTE, row(REMOTE, { summary: "Home's own question with the laptop's id" }));
  const all = (await call(f.d, cfg, { p: "items" })).body.items;
  const lap = all.find((i) => i.id === REMOTE && i.machine === "laptop"), home = all.find((i) => i.id === REMOTE && !i.machine);
  assert.ok(lap && home, "both are listed");
  const r = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", layer: "later" } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const now = (await call(f.d, cfg, { p: "items" })).body.items;
  assert.ok(now.some((i) => i.id === REMOTE && !i.machine), "home's item with the same id is still waiting");
  assert.ok(!now.some((i) => i.id === REMOTE && i.machine === "laptop"), "the laptop's is set aside");
  const later = await itemsIn(f.d, cfg, "later");
  assert.deepEqual(later.map((i) => `${i.machine ?? "home"}:${i.id}`), [`laptop:${REMOTE}`]);
  // Home's own Later keeps its bare-id record.
  const h = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: HOME, layer: "later" } });
  assert.equal(h.code, 200, JSON.stringify(h.body));
  const ids = (await itemsIn(f.d, cfg, "later")).map((i) => `${i.machine ?? "home"}:${i.id}`).sort();
  assert.deepEqual(ids, [`home:${HOME}`, `laptop:${REMOTE}`].sort());
});

// A refusal on the other machine comes back from home's Core as 502 remote_action_failed. Only 'unreachable' (or a 5xx
// there) is unknown; anything else sent nothing that was recorded, and says so.
const failed = (failureClass, remoteStatus, detail = "") => () => ({ status: 502, body: { error: "remote_action_failed", hostId: "laptop", failureClass, ...(remoteStatus !== undefined ? { remoteStatus } : {}), detail } });

test("an answer the other machine refused is a definite refusal, a changed one is 'changed', and only an unreachable machine is unknown", async () => {
  for (const [fail, code, outcome] of [
    [failed("remote-error", 400, "That option isn't on this question."), 400, "refused"],
    [failed("remote-error", 409, "stale revision"), 409, "changed"],
    [failed("auth-failed", 401), 403, "refused"],
    [failed("unknown-host"), 400, "refused"],
    [failed("unreachable"), 200, "unknown"],
    [failed("unreachable", 504), 200, "unknown"],
    [failed("remote-error", 500), 200, "unknown"],
  ]) {
    const f = fake(), cfg = cfgOf(); f.d.relay = fail;
    const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", revision: remoteRevision(f.laptop.get(REMOTE)), text: "Merge it", operationId: OP(40) } });
    const label = `${fail().body.failureClass} ${fail().body.remoteStatus ?? ""}`;
    assert.equal(r.code, code, `${label}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.outcome, outcome, label);
    if (outcome === "refused") assert.doesNotMatch(r.body.why, /isn't confirmed/, label);
  }
  const f = fake(), cfg = cfgOf(); f.d.relay = failed("unknown-host");
  const r = await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", revision: remoteRevision(f.laptop.get(REMOTE)), text: "Merge it", operationId: OP(41) } });
  assert.equal(r.body.why, "That machine isn't connected to your Studio, so nothing was sent.", "no name known: That machine, never the id");
  assert.equal(MACHINES_WORDS.gone("Research team"), "Research team isn't connected to your Studio, so nothing was sent.");
  assert.equal(MACHINES_WORDS.tookIt(null), "That machine didn't take it, so nothing changed there."); assert.match(MACHINES_WORDS.key("Research team"), /^Research team didn't accept your Studio's key/);
});

test("a reply the other machine refused frees its words to send again; an unreachable one stays reserved and is never re-posted", async () => {
  const f = fake(), cfg = cfgOf(), rev = remoteRevision(f.laptop.get(REMOTE));
  const send = (op) => call(f.d, cfg, { method: "POST", p: "reply", body: { viewKey: "maya", id: REMOTE, machine: "laptop", revision: rev, text: "Which branch?", operationId: op } });
  f.d.relay = failed("remote-error", 403, "Not yours to annotate.");
  let r = await send(OP(42));
  assert.equal(r.code, 403, JSON.stringify(r.body)); assert.equal(r.body.outcome, "refused"); assert.equal(r.body.why, "Not yours to annotate.");
  f.d.relay = null;
  r = await send(OP(42));
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(r.body.outcome, "sent", "the same words, once the machine takes them");
  f.d.relay = failed("unreachable");
  r = await send(OP(43));
  assert.equal(r.body.outcome, "unknown");
  const before = f.posts.length; f.d.relay = null;
  r = await send(OP(43));
  assert.equal(r.body.outcome, "unknown", "it may have landed, so it's never posted twice"); assert.equal(f.posts.length, before);
});

test("a Withdraw the other machine refused says why and sets nothing aside", async () => {
  const f = fake(), cfg = cfgOf(); f.d.relay = failed("remote-error", 404, "No such item.");
  const r = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", layer: "withdrawn", reason: "Not now" } });
  assert.equal(r.code, 404, JSON.stringify(r.body)); assert.equal(r.body.why, "No such item.");
  f.d.relay = null;
  assert.ok((await call(f.d, cfg, { p: "items" })).body.items.some((i) => i.id === REMOTE && i.machine === "laptop"), "still waiting");
});

test("the other machines' read starts beside home's own, so a slow machine never adds its wait to home's", async () => {
  // The overlap itself, not a clock (a loaded machine stretched the old 'under 2 x SLOW' check past its bound, 731 ms): both slow reads
  // start before either ends.
  const f = fake(), cfg = cfgOf(), inner = f.d, SLOW = 300, events = [];
  const slow = async (p) => { const u = new URL(p, "http://d"); const k = u.pathname; if (k === "/api/queue/attention-aggregate" || k === "/api/attention") { events.push(`start ${k}`); await new Promise((ok) => setTimeout(ok, SLOW)); events.push(`end ${k}`); } return inner(p); };
  slow.post = inner.post;
  const r = await call(slow, cfg, { p: "items" });
  assert.ok(r.body.items.some((i) => i.machine === "laptop"), "the other machine's ask is there");
  assert.ok(f.reads.indexOf("/api/queue/attention-aggregate") < f.reads.findIndex((x) => x.startsWith("/api/attention?")), f.reads.join(" "));
  const firstEnd = events.findIndex((e) => e.startsWith("end ")), starts = events.slice(0, firstEnd).filter((e) => e.startsWith("start "));
  assert.deepEqual(new Set(starts), new Set(["start /api/queue/attention-aggregate", "start /api/attention"]), `home's read and the machines' read overlap: ${events.join(", ")}`);
});

test("low: another machine's item gets its own interim number, never home's for the same id", async () => {
  const f = fake(), cfg = cfgOf();
  f.home.set(REMOTE, row(REMOTE, { summary: "Home's own question with the laptop's id" }));
  const items = (await call(f.d, cfg, { p: "items" })).body.items;
  const refOf = (m) => items.find((i) => i.id === REMOTE && (i.machine ?? null) === m)?.reference?.ref;
  assert.ok(refOf(null) && refOf("laptop"), JSON.stringify(items.map((i) => [i.id, i.machine, i.reference])));
  assert.notEqual(refOf(null), refOf("laptop"));
  const again = (await call(f.d, cfg, { p: "items" })).body.items;
  assert.equal(again.find((i) => i.id === REMOTE && i.machine === "laptop").reference.ref, refOf("laptop"), "stable across reads");
});

test("low: 'Your replies' keeps a reply's machine and never reads home's history for it", async () => {
  const f = fake(), cfg = cfgOf();
  f.home.set(REMOTE, row(REMOTE, { summary: "Home's own question with the laptop's id" }));
  const r = await call(f.d, cfg, { method: "POST", p: "reply", body: { viewKey: "maya", id: REMOTE, machine: "laptop", revision: remoteRevision(f.laptop.get(REMOTE)), text: "Which branch?", operationId: OP(50) } });
  assert.equal(r.body.outcome, "sent", JSON.stringify(r.body));
  const before = f.reads.length;
  const sent = (await call(f.d, cfg, { p: "sent" })).body;
  assert.deepEqual(sent.items.map((x) => [x.id, x.machine, x.status]), [[REMOTE, "laptop", "sent"]], JSON.stringify(sent));
  assert.ok(!f.reads.slice(before).some((x) => x.startsWith(`/api/queue/${REMOTE}`)), f.reads.slice(before).join(" "));
});

// Last in this file: the Machines place keeps its list 15 s in the process, so a list with names stays out of the tests above.
test("another machine reads by its noted name on cards, the 'may be missing' line and Your replies; the id stays the key and is never the name", async () => {
  const f = fake(), cfg = cfgOf(); f.hosts["hosted-2"] = "unreachable";
  const d0 = f.d, d = Object.assign(async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts: [
    { id: "laptop", transport: "http", url: "https://d.example.test", notes: "added machine (set up by hand); page https://laptop.example.test; name Maya's laptop", status: "reachable" },
    { id: "hosted-2", transport: "http", url: "https://d2.example.test", notes: "added machine (set up by hand)", status: "unreachable" }] } } : d0(p)), { post: d0.post });
  // Names come from the last good machines list, never a wait; the first read starts it in the background.
  await call(d, cfg, { p: "items" }); await new Promise((ok) => setTimeout(ok, 20));
  const r = await call(d, cfg, { p: "items" });
  const it = r.body.items.find((i) => i.id === REMOTE);
  assert.equal(it.machine, "laptop"); assert.equal(it.machineName, "Maya's laptop");
  assert.match(r.body.partial ?? "", /^Computer 1 couldn't be checked/, "no name noted: the list's default, never the id");
  const sent = await call(d, cfg, { method: "POST", p: "reply", body: { viewKey: "maya", id: REMOTE, machine: "laptop", text: "Which one?", operationId: OP(77), revision: it.revision } });
  assert.equal(sent.body.outcome, "sent", JSON.stringify(sent.body));
  const mine = (await call(d, cfg, { p: "sent" })).body.items.find((x) => x.id === REMOTE);
  assert.deepEqual([mine.machine, mine.machineName], ["laptop", "Maya's laptop"]);
});

test("a withdraw home can't confirm on the other machine isn't recorded, and says so", async () => {
  const f = fake(), cfg = cfgOf();
  await call(f.d, cfg, { p: "items" });
  f.d.relay = async () => ({ status: 502, body: { error: "remote_action_failed", failureClass: "unreachable" } });
  const r = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", layer: "withdrawn", reason: "Not needed now" } });
  assert.equal(r.code, 502); assert.equal(r.body.outcome, "unknown");
  const w = (await call(f.d, cfg, { p: "items?layer=withdrawn" })).body.items;
  assert.ok(!w.some((i) => i.id === REMOTE), "nothing recorded as withdrawn");
});

test("home's own ask: Withdraw answers with Core's revision, the asker is told, and it lists under Withdrawn from Core's row, not Decided", async () => {
  const f = fake(), cfg = cfgOf();
  await call(f.d, cfg, { p: "items" });
  const r = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: HOME, layer: "withdrawn", reason: "Plan changed" } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const wd = f.posts.filter((x) => x.verb !== "feedback").at(-1);
  assert.deepEqual([wd.verb, wd.hostId, wd.decision, wd.expectedRevision], ["answer", undefined, "Declined by maya: Plan changed", "r1"]);
  assert.equal(f.posts.at(-1).signal, "declined", "Maya's own Decline of her own card teaches her notes");
  assert.deepEqual(r.body.tell, { told: true, name: "lead" });
  assert.equal(f.home.get(HOME).state, "done", "Core closed the ask");
  assert.equal((await call(f.d, cfg, { p: "items" })).body.counts.withdrawn, 1, "the sidebar still counts the person's closed decline");
  const view = (await call(f.d, cfg, { p: "items?layer=withdrawn" })).body;
  assert.equal(view.counts.withdrawn, 1, "the declined view and sidebar agree");
  const w = view.items.find((i) => i.id === HOME && !i.machine);
  assert.ok(w, "listed under Withdrawn"); assert.equal(w.title, "Approve the plan");
  const dec = (await call(f.d, cfg, { p: "items?layer=decided" })).body.items ?? [];
  assert.ok(!dec.some((i) => i.id === HOME && !i.machine), "not also under Decided");
});

test("a declined item still open in Core is counted once, not once for the row and again for the person's record", async () => {
  const f = fake(), cfg = cfgOf();
  f.home.get(HOME).humanIntent = "update"; // no answer revision: the existing annotate path leaves this row open
  await call(f.d, cfg, { p: "items" });
  const r = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: HOME, layer: "withdrawn", reason: "Not now" } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(f.home.get(HOME).state, "pending");
  assert.equal((await call(f.d, cfg, { p: "items" })).body.counts.withdrawn, 1);
});

test("a machines list that never answers doesn't hold Needs you (names fall back to ids)", async () => {
  const f = fake(), cfg = cfgOf(); f.hosts["hosted-2"] = "unreachable";
  const d0 = f.d, d = Object.assign(async (p) => (p === "/api/hosts" ? new Promise(() => {}) : d0(p)), { post: d0.post });
  const t0 = Date.now(), r = await call(d, cfg, { p: "items" });
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
  assert.ok(r.body.items.some((i) => i.id === REMOTE && i.machine === "laptop"));
});

test("two machines: another machine's unclaimed-reminder notice isn't the person's; its plain sign-in ask still is", async () => {
  const f = fake(), cfg = cfgOf();
  // As Core writes it (parked-owner-escalation.ts) when that machine has nobody else to tell: to the person, from the reminded seat.
  const NOTICE = "qitem-parked-unclaimed-0123456789abcdef0123", SIGNIN = "qitem-20261204100000-eeeeeeee";
  f.laptop.set(NOTICE, row(NOTICE, { sourceSession: "workshop-lead@hosted", tags: ["parked-owner-escalation"], humanIntent: undefined,
    summary: "workshop-lead@hosted was reminded of qitem-20261203095737-9d05ccbb at 2026-12-03T10:00:00.000Z; it is still unclaimed",
    body: "qitem-20261203095737-9d05ccbb was named in a parked-owner reminder delivered to workshop-lead@hosted … Check the seat (rig capture 'workshop-lead@hosted') and the row (rig queue show <id>)…" }));
  f.laptop.set(SIGNIN, row(SIGNIN, { sourceSession: "box@hosted", summary: "Research machine: sign in Claude", body: "Sign in Claude here: https://box.example/accounts" }));
  const r = await call(f.d, cfg, { p: "items" });
  const ids = r.body.items.map((i) => i.id);
  assert.ok(!ids.includes(NOTICE), "Core's own notice is hidden: " + ids.join(","));
  assert.ok(ids.includes(SIGNIN) && ids.includes(REMOTE) && ids.includes(HOME), ids.join(","));
  assert.equal(r.body.items.find((i) => i.id === SIGNIN).title, "Research machine: sign in Claude");
  assert.equal(r.body.items.find((i) => i.id === SIGNIN).machine, "laptop");
});

test("a code forwarded from the other machine is never the words: answer_not_recorded says what's missing; other codes get the usual words", async () => {
  // Core relays the origin's error code as detail (QA Q1: a collaborator who wasn't a person on that machine saw "answer_not_recorded").
  const answer = async (relay, n) => { const f = fake(), cfg = cfgOf(); f.d.relay = relay;
    return (await call(f.d, cfg, { method: "POST", p: "answer", body: { viewKey: "maya", id: REMOTE, machine: "laptop", revision: remoteRevision(f.laptop.get(REMOTE)), text: "Merge it", operationId: OP(n) } })).body; };
  const nr = await answer(failed("remote-error", 400, "answer_not_recorded"), 60);
  assert.equal(nr.outcome, "refused");
  assert.match(nr.why, /didn't record your answer\. Usually that's because it doesn't know you as a person yet: whoever runs it can add you there with the same id you use here\.$/);
  for (const [code, status, n] of [["qitem_not_found", 404, 61], ["not_an_update", 409, 62], ["decision_revision_changed", 409, 63]]) {
    const r = await answer(failed("remote-error", status, code), n);
    assert.doesNotMatch(JSON.stringify(r), new RegExp(`"why":"${code}"`), code);
    assert.ok(typeof r.why === "string" && !/^[a-z0-9_]+$/.test(r.why), `${code}: ${r.why}`);
  }
  // A sentence from Core still passes through as it was said.
  assert.equal((await answer(failed("remote-error", 400, "Not yours to answer."), 64)).why, "Not yours to answer.");
  assert.equal(MACHINES_WORDS.notRecorded("Maya's laptop").startsWith("Maya's laptop didn't record your answer."), true);
});

test("Undo of a save names that save: once the card was brought back and saved again, or declined, it's refused as changed; Bring back still needs nothing", async () => {
  const f = fake(), cfg = cfgOf();
  const later = async () => (await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: HOME, layer: "later" } })).body;
  const back = (extra = {}) => call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: HOME, layer: "current", ...extra } });
  const first = await later();
  assert.equal(first.ok, true, JSON.stringify(first)); assert.equal(typeof first.record?.at, "string", "the save says when it was made");
  let r = await back({ ifSavedAt: first.record.at });
  assert.equal(r.code, 200, "the save it names is the record: brought back " + JSON.stringify(r.body));
  const second = await later(); await new Promise((ok) => setTimeout(ok, 5));
  r = await back(); assert.equal(r.code, 200, "Bring back from Saved for later names no save");
  const third = await later();
  assert.notEqual(third.record.at, second.record.at);
  r = await back({ ifSavedAt: second.record.at });
  assert.equal(r.code, 409, "an Undo of an earlier save never undoes a newer one: " + JSON.stringify(r.body)); assert.equal(r.body.outcome, "changed");
  assert.equal((await call(f.d, cfg, { p: "items?layer=later" })).body.items.some((i) => i.id === HOME), true, "the newer save stands");
});

test("an Undo checks the save it names in the store's own turn: a card saved again while the Undo read Core keeps its newer save", async () => {
  const f = fake(), cfg = cfgOf();
  const later = async () => (await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: HOME, layer: "later" } })).body;
  const first = await later(); await new Promise((ok) => setTimeout(ok, 5));
  // The Undo's read of the card waits until another tab has brought it back and saved it again.
  let release = () => {}, waiting = () => {};
  const held = new Promise((ok) => { release = ok; }), reached = new Promise((ok) => { waiting = ok; });
  const slow = async (p) => { if (new URL(p, "http://d").pathname === `/api/queue/${encodeURIComponent(HOME)}`) { waiting(); await held; } return f.d(p); };
  slow.post = f.d.post;
  const undo = call(slow, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: HOME, layer: "current", ifSavedAt: first.record.at } });
  await reached;
  assert.equal((await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: HOME, layer: "current" } })).code, 200, "brought back elsewhere");
  const again = await later(); assert.notEqual(again.record.at, first.record.at);
  release();
  const r = await undo;
  assert.equal(r.code, 409, "the Undo names the first save, which is gone: " + JSON.stringify(r.body)); assert.equal(r.body.outcome, "changed");
  assert.equal((await call(f.d, cfg, { p: "items?layer=later" })).body.items.some((i) => i.id === HOME), true, "the newer save stands");
});

test("an Undo whose save isn't named as a time is refused as malformed, never run without its check", async () => {
  const f = fake(), cfg = cfgOf();
  await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: HOME, layer: "later" } });
  for (const bad of [null, 0, { at: "x" }, ["x"]]) {
    const r = await call(f.d, cfg, { method: "POST", p: "layer", body: { viewKey: "maya", id: HOME, layer: "current", ifSavedAt: bad } });
    assert.equal(r.code, 400, JSON.stringify(bad) + " " + JSON.stringify(r.body));
  }
  assert.equal((await call(f.d, cfg, { p: "items?layer=later" })).body.items.some((i) => i.id === HOME), true, "still saved for later");
});
