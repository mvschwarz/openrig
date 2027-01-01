// A paired machine that isn't connected (it never has been, or not for a day) isn't a failure to check: Needs you names it once, and the
// badge counts what it can read. One that should answer and doesn't (connected before, recently) still makes the count uncertain ('?',
// 'n+'). Invented daemon and machines; each test uses its own machine ids, since the Machines place keeps its list in the process.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as needs, forgetKeptAsks } from "../server/places/needs.mjs";
import machinesPlace, { OFF_MS } from "../server/places/machines.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { NWORDS } from "../web/places/needs/filters.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); forgetKeptAsks(); machinesPlace.drop(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const HOME = "qitem-20261227000000-aaaaaaaa";
const row = { qitemId: HOME, summary: "Approve the plan", state: "pending", destinationSession: "maya@external", sourceSession: "lead@team", tags: [], tsUpdated: "2026-12-27T00:00:00Z", decisionRevision: "r1", humanIntent: "decision" };

/** A home Core with paired machines: `hosts` is each machine's /api/hosts entry and its aggregate status. A machine's `hostId` is the
 *  host id its entry declares; `sub` is the id its subscription (and so the aggregate) reads it by, its entry id unless given. */
function fake(machines) {
  const d = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/hosts") return { status: 200, body: { hosts: machines.map((m) => ({ id: m.id, ...(m.hostId ? { hostId: m.hostId } : {}), transport: m.link ? "reverse" : "http", ...(m.link ? {} : { url: `https://${m.id}.example.test` }),
      notes: `name ${m.name}`, status: m.status === "ok" ? "reachable" : "unreachable", ...(m.link ? { link: m.link } : {}) })) } };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { readAt: "x", perspective: { basis: "chosen-here" }, items: [{ id: `queue:${HOME}`, kind: "action", asker: row.sourceSession, revision: "r1" }], sources: [{ source: "queue", state: "available" }] } };
    if (u.pathname === "/api/queue/attention-aggregate") return { status: 200, body: { items: [{ ...row, hostId: "local" }],
      hosts: [{ hostId: "local", status: "ok" }, ...machines.map((m) => ({ hostId: m.sub ?? m.id, status: m.status }))] } };
    if (u.pathname === "/api/queue/list") return { status: 200, body: [row] };
    if (u.pathname === `/api/queue/${HOME}`) return { status: 200, body: row };
    return { status: 404, body: null };
  };
  d.post = async () => ({ status: 404, body: null });
  return d;
}
const cfgOf = (/** @type {Record<string, string>} */ answered = {}) => {
  const x = fs.mkdtempSync(path.join(os.tmpdir(), "needs-off-")); dirs.push(x);
  const cfg = { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, "data"), daemonId: "d-offline", roots: { work: x } };
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  if (Object.keys(answered).length) fs.writeFileSync(path.join(cfg.dataDir, "machine-names.json"), JSON.stringify({ names: {}, answered }));
  machinesPlace.useKeepFile(path.join(cfg.dataDir, "machine-names.json"));   // as the host does when it starts
  return cfg;
};
async function call(/** @type {any} */ d, /** @type {any} */ cfg, /** @type {string} */ p) {
  const r = /** @type {any} */ ({});
  await needs({ method: "GET", url: `http://x/api/places/needs/${p}` }, {}, { path: p, viewer: { owner: true, entityId: "maya" }, daemon: d, cfg,
    json: (/** @type {any} */ _r, /** @type {number} */ c, /** @type {any} */ b) => { r.code = c; r.body = b; return true; }, readBody: async () => "{}" });
  return r;
}
// The machines' list comes from the last good read, never a wait: the first read starts it.
const warm = async (/** @type {any} */ d, /** @type {any} */ cfg) => { await call(d, cfg, "items"); await new Promise((ok) => setTimeout(ok, 20)); };

test("a paired machine that has never connected: the badge counts what it can read, and Needs you names it once as not connected yet", async () => {
  const d = fake([{ id: "Mac-mini", name: "Mac-mini", status: "unreachable", link: { state: "never-connected" } }]), cfg = cfgOf();
  await warm(d, cfg);
  const b = await call(d, cfg, "badge");
  assert.deepEqual(b.body, { count: 1 }, "the real count, never '?' or 'n+'");
  const r = await call(d, cfg, "items");
  assert.equal(r.body.partial, null, "not 'couldn't be checked'");
  assert.deepEqual(r.body.machinesDown, []);
  assert.deepEqual(r.body.machinesOff.map((/** @type {any} */ m) => ({ name: m.name, since: m.since })), [{ name: "Mac-mini", since: null }]);
  assert.equal(typeof r.body.machinesOff[0].id, "string", "its id, so a card looked up there reads as not checked");
  assert.equal(NWORDS.notConnected(r.body.machinesOff), "Mac-mini isn't connected yet, so questions from its teams show here once it is.");
});

test("a machine that stops answering is still a failure to check: '?'/'n+' stays, whether it dials in or is reached directly", async () => {
  const d = fake([{ id: "Dock", name: "Dock", status: "unreachable", link: { state: "down", lastConnectedAt: new Date(Date.now() - 3600_000).toISOString(), endedAt: new Date(Date.now() - 60_000).toISOString() } },
    { id: "lab-http", name: "Lab", status: "unreachable" }]), cfg = cfgOf();
  await warm(d, cfg);
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1, partial: true });
  const r = await call(d, cfg, "items");
  assert.match(r.body.partial ?? "", /^Dock and Lab couldn't be checked just now/);
  assert.deepEqual(r.body.machinesOff, []);
});

test("one heard from before (this Studio wrote it down) isn't 'not connected yet' after home's Core restarts and forgets its channel", async () => {
  const machine = { id: "mac-seen", name: "Studio Mac", status: "ok", link: { state: "connected", since: new Date().toISOString() } };
  const d = fake([machine]), cfg = cfgOf();
  await warm(d, cfg);
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1 });
  assert.ok(JSON.parse(fs.readFileSync(path.join(cfg.dataDir, "machine-names.json"), "utf8")).answered["mac-seen"], "its answer is written down");
  // Core restarted: its channel record is empty again, and the machine hasn't dialed back in.
  Object.assign(machine, { status: "unreachable", link: { state: "never-connected" } });
  machinesPlace.drop(); await warm(d, cfg);
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1, partial: true });
  // And after a Studio restart too: the record is read back from the data folder.
  machinesPlace.drop(); machinesPlace.useKeepFile(path.join(cfg.dataDir, "other.json")); machinesPlace.useKeepFile(path.join(cfg.dataDir, "machine-names.json"));
  await warm(d, cfg);
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1, partial: true });
});

test("a machine not heard from for a day is off: said once with when it was last connected, and the count stands", async () => {
  const twoDays = new Date(Date.now() - 2 * 86_400_000).toISOString(), hour = new Date(Date.now() - 3600_000).toISOString();
  const d = fake([{ id: "lab-old", name: "Lab", status: "unreachable" }, { id: "Dock-old", name: "Dock", status: "unreachable", link: { state: "down", lastConnectedAt: twoDays, endedAt: twoDays } },
    { id: "nas-recent", name: "NAS", status: "unreachable" }]);
  const cfg = cfgOf({ "lab-old": twoDays, "nas-recent": hour });
  await warm(d, cfg);
  const r = await call(d, cfg, "items");
  assert.deepEqual(r.body.machinesOff.map((/** @type {any} */ m) => m.name).sort(), ["Dock-old", "Lab"]);
  assert.equal(r.body.machinesOff.find((/** @type {any} */ m) => m.name === "Lab").since, twoDays);
  assert.match(r.body.partial ?? "", /^NAS couldn't be checked just now/, "heard from an hour ago: a failure, not off");
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1, partial: true }, "NAS still makes it uncertain");
  // One reference time for both the words and the expectation: two days back on 1 or 2 January is last year, and says so.
  const now = Date.parse(twoDays) + 2 * 86_400_000, then = new Date(twoDays);
  const day = then.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(then.getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) }).replace(/ /g, "\u00a0");   // kept together
  assert.equal(NWORDS.notConnected([{ name: "Lab", since: twoDays }], now), `Lab hasn't been connected since ${day}, so questions from its teams show here once it's back.`);
  assert.ok(OFF_MS === 86_400_000);
});

test("the not-connected day says its year when it isn't this one (a fixed New Year's Day)", () => {
  const now = Date.parse("2027-01-01T12:00:00Z"), since = "2026-12-30T12:00:00Z";
  assert.equal(NWORDS.notConnected([{ name: "Lab", since }], now), "Lab hasn't been connected since 30\u00a0Dec\u00a02026, so questions from its teams show here once it's back.");
  assert.equal(NWORDS.notConnected([{ name: "Lab", since: "2026-12-30T12:00:00Z" }], Date.parse("2026-12-31T12:00:00Z")),
    "Lab hasn't been connected since 30\u00a0Dec, so questions from its teams show here once it's back.", "the same year: no year");
});

test("a machine Studio knows nothing about (reached directly, never answered here) stays a failure to check: never guessed off", async () => {
  const d = fake([{ id: "lab-unknown", name: "Lab", status: "unreachable" }]), cfg = cfgOf();
  await warm(d, cfg);
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1, partial: true });
});

test("the words: unnamed machines are counted, several never-connected ones are said together", () => {
  assert.equal(NWORDS.notConnected([{ name: null, since: null }]), "1 machine isn't connected yet, so questions from its teams show here once it is.");
  assert.equal(NWORDS.notConnected([{ name: "Mac-mini", since: null }, { name: "Dock", since: null }]), "Mac-mini and Dock aren't connected yet, so questions from their teams show here once they are.");
  assert.equal(NWORDS.notConnected([{ name: "Mac-mini", since: null }, { name: null, since: null }]), "Mac-mini and 1 other machine aren't connected yet, so questions from their teams show here once they are.");
});

test("a forgotten machine whose subscription Core still reads isn't a paired machine: not 'couldn't be checked', not asked, not named 'Unnamed machine'", async () => {
  const live = { id: "laptop-f", name: "Laptop", status: "ok" };
  const d0 = fake([live, { id: "gone-f", name: "Old Mac", status: "unreachable" }]);
  // Core's registry holds only the laptop now (Forget removed the other's entry), while its aggregate still asks the old one.
  const d = Object.assign(async (/** @type {string} */ p) => {
    const r = await d0(p);
    return p === "/api/hosts" ? { status: 200, body: { hosts: r.body.hosts.filter((/** @type {any} */ h) => h.id !== "gone-f") } } : r;
  }, { post: d0.post });
  const cfg = cfgOf();
  // Before the registry has been read (no good list yet), an unknown subscription still counts: nothing is assumed.
  const first = await call(d, cfg, "badge");
  assert.deepEqual(first.body, { count: 1, partial: true });
  await new Promise((ok) => setTimeout(ok, 20));
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1 });
  const r = await call(d, cfg, "items");
  assert.equal(r.body.partial, null);
  assert.deepEqual(r.body.machinesCovered, ["laptop-f"]);
  assert.deepEqual(r.body.machinesDown, []); assert.deepEqual(r.body.machinesOff, []);
});

test("right after Forget, before the list is read again, the forgotten machine's failed read doesn't make the badge uncertain", async () => {
  let forgotten = false;
  const d0 = fake([{ id: "laptop-g", name: "Laptop", status: "ok" }, { id: "gone-g", name: "Old Mac", status: "unreachable" }]);
  const d = Object.assign(async (/** @type {string} */ p) => {
    const r = await d0(p);
    return p === "/api/hosts" && forgotten ? { status: 200, body: { hosts: r.body.hosts.filter((/** @type {any} */ h) => h.id !== "gone-g") } } : r;
  }, { post: d0.post });
  const cfg = cfgOf();
  await warm(d, cfg);
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1, partial: true }, "paired and not answering: uncertain");
  forgotten = true; machinesPlace.drop("gone-g");   // Forget: Core's entry is gone, the list is cleared
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1 }, "at once, not after the next list read");
  await new Promise((ok) => setTimeout(ok, 20));
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1 });
});
test("the words, one sentence: a shared day is one clause, a mix is joined, past three it's two names and how many more", () => {
  // Local noon, so the day reads the same in every timezone the tests run in.
  const d27 = new Date(2026, 11, 27, 12).toISOString(), d26 = new Date(2026, 11, 26, 12).toISOString();
  // A fixed now in 2026: the days are this year's whenever the tests run (from 1 Jan 2027 they'd say their year).
  const now = new Date(2026, 11, 28, 12).getTime();
  assert.equal(NWORDS.notConnected([{ name: "office", since: d27 }, { name: "studio2", since: d27 }], now),
    "office and studio2 haven't been connected since 27\u00a0Dec, so questions from their teams show here once they're back.");
  assert.equal(NWORDS.notConnected([{ name: "Mac-mini", since: null }, { name: "office", since: d27 }, { name: "studio2", since: d27 }], now),
    "Mac-mini isn't connected yet, and office and studio2 haven't been connected since 27\u00a0Dec, so questions from their teams show here once they are.");
  assert.equal(NWORDS.notConnected([{ name: "office", since: d26 }, { name: "studio2", since: d27 }], now),
    "office hasn't been connected since 26\u00a0Dec, and studio2 hasn't been connected since 27\u00a0Dec, so questions from their teams show here once they're back.");
  const four = ["office", "studio2", "Lab", "Dock"];
  assert.equal(NWORDS.notConnected(four.map((name) => ({ name, since: d27 })), now), "office, studio2 and 2 more haven't been connected since 27\u00a0Dec, so questions from their teams show here once they're back.");
  assert.equal(NWORDS.notConnected(four.map((name) => ({ name, since: null })), now), "office, studio2 and 2 more aren't connected yet, so questions from their teams show here once they are.");
  assert.equal(NWORDS.notConnected(four.map((name, i) => ({ name, since: i ? d27 : null })), now), "office, studio2 and 2 more aren't connected now, so questions from their teams show here once they are.");
  assert.doesNotMatch(NWORDS.notConnected([{ name: null, since: null }], now), /One of your machines|Unnamed machine/);
  // The same day a year apart is two days, and a day from another year says its year.
  const lastYear = new Date(2025, 11, 27, 12).toISOString();
  assert.equal(NWORDS.notConnected([{ name: "office", since: lastYear }, { name: "studio2", since: d27 }], now),
    "office hasn't been connected since 27\u00a0Dec\u00a02025, and studio2 hasn't been connected since 27\u00a0Dec, so questions from their teams show here once they're back.");
});

test("a machine that answers every minute is still written down every ten, so after a restart it isn't read as off (and every ten minutes, as before)", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "answered-cadence-"));
  const daemon = async () => ({ status: 200, body: { hosts: [{ id: "lab", name: "Lab", transport: "http", url: "http://127.0.0.1:9999", status: "unreachable" }] } });
  for (const every of [1, 10]) {
    const keepFile = path.join(dir, `names-${every}.json`), start = Date.parse("2026-12-01T00:00:00Z");
    let t = start;
    const m = createMachines({ now: () => t, keepFile });
    await m.machinesOf(daemon); m.noteAnswered(["lab"]);
    for (let minute = every; minute <= 25 * 60; minute += every) { t = start + minute * 60_000; await m.machinesOf(daemon); m.noteAnswered(["lab"]); }
    const saved = Date.parse(JSON.parse(fs.readFileSync(keepFile, "utf8")).answered.lab);
    assert.ok(t - saved < 10 * 60_000, `every ${every} min: written down within the last ten minutes (saved ${new Date(saved).toISOString()})`);
    assert.equal(m.notConnected(daemon).has("lab"), false, `every ${every} min: not off before a restart`);
    const again = createMachines({ now: () => t, keepFile });
    await again.machinesOf(daemon);
    assert.equal(again.notConnected(daemon).has("lab"), false, `every ${every} min: not off after a restart`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("after a restart, a machine's last answer read back from the file gets the ten minutes it may have been written early", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "answered-grace-"));
  const daemon = async () => ({ status: 200, body: { hosts: [{ id: "lab", name: "Lab", transport: "http", url: "http://127.0.0.1:9999", status: "unreachable" }] } });
  const keepFile = path.join(dir, "names.json"), start = Date.parse("2026-12-01T00:00:00Z");
  let t = start;
  const m = createMachines({ now: () => t, keepFile });
  await m.machinesOf(daemon); m.noteAnswered(["lab"]);                 // written down at start
  t = start + 9 * 60_000; m.noteAnswered(["lab"]);                     // its real last answer: not written down (within ten minutes)
  // Restarted just under a day after its real last answer: it hasn't been a day, so it isn't off.
  t = start + 9 * 60_000 + OFF_MS - 60_000;
  const again = createMachines({ now: () => t, keepFile });
  await again.machinesOf(daemon);
  assert.equal(again.notConnected(daemon).has("lab"), false, "not off a few minutes early");
  t = start + OFF_MS + 10 * 60_000;
  assert.equal(again.notConnected(daemon).has("lab"), true, "off once the grace has passed too");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a list read in flight when a machine is forgotten doesn't bring it back", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  let release = () => {}, slow = true;
  const hosts = [{ id: "keep-h", name: "Keep", transport: "http", url: "http://127.0.0.1:9998", status: "reachable" },
    { id: "gone-h", name: "Old", transport: "http", url: "http://127.0.0.1:9997", status: "reachable" }];
  let forgotten = false;
  const daemon = async () => {
    const body = { hosts: forgotten ? hosts.filter((h) => h.id !== "gone-h") : hosts };
    if (slow) { slow = false; await new Promise((ok) => { release = ok; }); }
    return { status: 200, body: { hosts: body.hosts } };
  };
  const m = createMachines({ now: () => Date.now() });
  const inFlight = m.machinesOf(daemon);                 // read the registry as it was: with the machine about to be forgotten
  await new Promise((ok) => setTimeout(ok, 5));
  forgotten = true; m.drop("gone-h");                    // Forget, while that read is out
  release();
  await inFlight;
  const now = await m.machinesOf(daemon);
  assert.deepEqual(now.machines.map((x) => x.id), ["keep-h"], "the list kept is read after the Forget");
  assert.equal(m.registered(daemon)?.has("gone-h"), false);
});

test("a machine linked since the registry was last read is uncertain, not gone, until a read that began after it was named", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  let t = Date.parse("2026-12-01T00:00:00Z");
  const hosts = [{ id: "old-h", name: "Old", transport: "http", url: "http://127.0.0.1:9996", status: "reachable" }];
  const daemon = async () => ({ status: 200, body: { hosts: [...hosts] } });
  const m = createMachines({ now: () => t });
  await m.machinesOf(daemon);                            // the registry before the new machine was linked
  t += 1000; hosts.push({ id: "new-h", name: "New", transport: "http", url: "http://127.0.0.1:9995", status: "unreachable" });
  // The aggregate names it now; the list kept is older: its absence there proves nothing.
  assert.equal(m.registered(daemon, ["old-h", "new-h"])?.has("new-h"), true, "uncertain, so its failed read counts");
  t += 60_000; await m.machinesOf(daemon);               // read again, after it was named: it's listed
  assert.equal(m.registered(daemon, ["old-h", "new-h"])?.has("new-h"), true);
  // One the aggregate names that a later registry read still doesn't hold (a subscription left on after Forget) is gone.
  t += 1000;
  assert.equal(m.registered(daemon, ["stale-h"])?.has("stale-h"), true, "first named: not proof yet");
  t += 60_000; await m.machinesOf(daemon);
  assert.equal(m.registered(daemon, ["stale-h"])?.has("stale-h"), false, "unlisted by a read that began after: gone");
});

test("a card looked up on a machine that isn't connected couldn't be checked: it isn't 'not waiting'", async () => {
  const { offMayHold } = await import("../web/places/needs/index.mjs");
  const x = { machinesOff: [{ id: "lab", name: "Lab", since: null }] };
  assert.equal(offMayHold(x, "lab/qitem-20261227000000-aaaaaaaa"), true, "its key names the machine that's off");
  assert.equal(offMayHold(x, "dock/qitem-20261227000000-aaaaaaaa"), false, "another machine, read: a miss there is a miss");
  assert.equal(offMayHold(x, "qitem-20261227000000-aaaaaaaa"), true, "a bare id may be on any machine");
  assert.equal(offMayHold({ machinesOff: [] }, "qitem-20261227000000-aaaaaaaa"), false, "nothing off: a miss is a miss");
});

test("in the same millisecond, a registry read begun before a machine was named isn't proof it's gone; one begun after it is", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  const t = Date.parse("2026-12-01T00:00:00Z");   // one moment throughout: only the order tells them apart
  let release = () => {};
  const hosts = { status: 200, body: { hosts: [{ id: "old-h", name: "Old", transport: "http", url: "http://127.0.0.1:9996", status: "reachable" }] } };
  let held = true;
  const daemon = async () => { if (held) { held = false; await new Promise((r) => { release = () => r(undefined); }); } return hosts; };
  const m = createMachines({ now: () => t });
  const early = m.machinesOf(daemon);               // a registry read begins
  await new Promise((r) => setTimeout(r, 5));
  m.registered(daemon, ["eq-h"]);                   // then the aggregate names eq-h, unlisted
  release(); await early;
  assert.equal(m.registered(daemon, ["eq-h"])?.has("eq-h"), true, "the read began before it was named: not proof yet");
  // A machine named first, then a read begun after it at the same moment: that read is proof.
  const m2 = createMachines({ now: () => t });
  assert.equal(m2.registered(daemon, ["eq2-h"]), null, "no list yet (and a read begins, after the naming)");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(m2.registered(daemon, ["eq2-h"])?.has("eq2-h"), false, "the read began after it was named: gone");
});

test("a machine subscribed by the host id its registry entry declares is a registered machine, never taken for one forgotten", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  let t = Date.parse("2026-12-01T00:00:00Z");
  const daemon = async () => ({ status: 200, body: { hosts: [{ id: "alias-box", hostId: "self-box", name: "Box", transport: "http", url: "http://127.0.0.1:9994", status: "unreachable" }] } });
  const m = createMachines({ now: () => t });
  await m.machinesOf(daemon);
  t += 1000; assert.equal(m.registered(daemon, ["self-box"])?.has("self-box"), true);
  t += 60_000; await m.machinesOf(daemon);   // a read that began after it was named: the declared id is Core's own name for the entry
  assert.equal(m.registered(daemon, ["self-box"])?.has("self-box"), true, "Core resolves an entry by its declared hostId too");
  assert.equal(m.registered(daemon, ["alias-box"])?.has("alias-box"), true);
});

test("an agents read begun before a machine is linked under the same id answers its own caller, but nothing of it is kept for the new one", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  let t = Date.parse("2026-12-01T00:00:00Z"), psReads = 0, release = () => {}, hold = true;
  const daemon = async (/** @type {string} */ p) => {
    if (p === "/api/hosts") return { status: 200, body: { hosts: [{ id: "box", name: "Box", transport: "http", url: "http://127.0.0.1:9993", status: "reachable" }] } };
    if (p.startsWith("/api/ps?")) { psReads++; if (hold) { hold = false; await new Promise((r) => { release = () => r(undefined); }); } return { status: 200, body: [] }; }
    return { status: 404, body: null };
  };
  const m = createMachines({ now: () => t });
  await m.machinesOf(daemon);
  const early = m.agents(daemon, "box");      // the old machine's agents are being read
  await new Promise((r) => setTimeout(r, 5));
  m.linked("box");                            // a different machine is linked under the same id
  release();
  assert.equal((await early).status, 200, "the early read still answers its own caller");
  await m.agents(daemon, "box");
  assert.equal(psReads, 2, "the next read asks the new machine; the old machine's answer wasn't kept for it");
});

test("a machine Core reads by the host id its entry declares, not heard from for a day, is off under that id too: the count stands", async () => {
  const twoDays = new Date(Date.now() - 2 * 86_400_000).toISOString();
  // Both read by their declared ids (their subscriptions were made with them); one's last answer was written down under that id, the
  // other's under its entry id.
  const d = fake([{ id: "alias-box", hostId: "self-box", sub: "self-box", name: "Box", status: "unreachable" },
    { id: "alias-two", hostId: "self-two", sub: "self-two", name: "Two", status: "unreachable" }]);
  const cfg = cfgOf({ "self-box": twoDays, "alias-two": twoDays });
  await warm(d, cfg);
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1 }, "off, never 'couldn't be checked'");
  const r = await call(d, cfg, "items");
  assert.deepEqual(r.body.machinesDown, []);
  assert.deepEqual(r.body.machinesOff.map((/** @type {any} */ m) => ({ id: m.id, since: m.since })), [{ id: "self-box", since: twoDays }, { id: "self-two", since: twoDays }]);
});

test("two entries declaring one host id: only the first declarer answers to it (Core's resolver order), so an older duplicate never marks it off", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  const t = Date.parse("2026-12-01T00:00:00Z");
  const fresh = { id: "fresh-entry", hostId: "shared-box", name: "Box", transport: "http", url: "http://127.0.0.1:9992", status: "reachable" };
  const stale = { id: "stale-entry", hostId: "shared-box", name: "Old box", transport: "reverse", status: "unreachable", link: { state: "never-connected" } };
  for (const [order, sharedOff] of [[[fresh, stale], false], [[stale, fresh], true]]) {
    const daemon = async () => ({ status: 200, body: { hosts: order } });
    const m = createMachines({ now: () => t });
    await m.machinesOf(daemon);
    m.noteAnswered(["fresh-entry"]);   // the fresh entry answered just now; the stale one never connected
    const off = m.notConnected(daemon);
    assert.deepEqual(off.get("stale-entry"), { since: null }, "the stale entry is off under its own id");
    assert.equal(off.has("fresh-entry"), false, "the fresh entry answered");
    assert.equal(off.has("shared-box"), sharedOff, `${order[0].id} first: Core resolves shared-box to it`);
  }
});

test("an aggregate read on its way when a different machine is linked under the same id: the old machine's answer isn't the new one's", async () => {
  const box = { id: "relink-box", name: "Box", status: "ok", link: { state: "connected" } };
  const d0 = fake([box]);
  let held = /** @type {Promise<void> | null} */ (null), release = () => {}, began = false;
  const d = Object.assign(async (/** @type {string} */ p) => {
    const h = held;
    if (p !== "/api/queue/attention-aggregate" || !h) return d0(p);
    const r = await d0(p); began = true; await h; return r;   // the old machine's answer, read before the link, arrives after it
  }, { post: d0.post });
  const cfg = cfgOf();
  await warm(d, cfg);
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1 }, "the old machine answers");
  held = new Promise((ok) => { release = () => ok(undefined); });
  const inFlight = call(d, cfg, "badge");
  for (let n = 0; n < 50 && !began; n++) await new Promise((ok) => setTimeout(ok, 10));
  assert.ok(began, "the aggregate read began before the link");
  // A different machine is linked under the same id, and it has never connected.
  Object.assign(box, { status: "unreachable", link: { state: "never-connected" } }); machinesPlace.linked("relink-box");
  held = null; release(); await inFlight;
  await warm(d, cfg);
  assert.deepEqual((await call(d, cfg, "badge")).body, { count: 1 }, "the new machine isn't connected yet: said once, and the count stands");
  const r = await call(d, cfg, "items");
  assert.deepEqual(r.body.machinesOff.map((/** @type {any} */ m) => m.since), [null], "not connected yet, never heard from");
});

test("a Forget before the registry was first read: that machine is gone at once, and any other stays unproven", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  const daemon = async () => ({ status: 503, body: null });   // no good list yet
  const m = createMachines({ now: () => Date.parse("2026-12-01T00:00:00Z") });
  assert.equal(m.registered(daemon), null, "nothing read and nothing forgotten: not known");
  m.drop("early-box");
  const reg = m.registered(daemon, ["early-box", "other-box"]);
  assert.equal(reg?.has("early-box"), false, "forgotten here: gone");
  assert.equal(reg?.has("other-box"), true, "the registry wasn't read: not proven gone");
});

test("Forget of an entry that declares a host id: that id goes with it at once; one another entry still declares stays", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  let t = Date.parse("2026-12-01T00:00:00Z");
  const entry = (/** @type {string} */ id, /** @type {string} */ hostId) => ({ id, hostId, name: id, transport: "http", url: `http://${id}.example.test`, status: "unreachable" });
  let hosts = [entry("alias-box", "self-box"), entry("first-twin", "twin-box"), entry("second-twin", "twin-box")];
  const daemon = async () => ({ status: 200, body: { hosts } });
  const m = createMachines({ now: () => t });
  await m.machinesOf(daemon);
  t += 1000;
  assert.equal(m.registered(daemon, ["self-box"])?.has("self-box"), true, "declared by a listed entry");
  hosts = hosts.filter((h) => h.id !== "alias-box"); m.drop("alias-box");   // Forget: Core's entry is gone
  assert.equal(m.registered(daemon, ["self-box"])?.has("self-box"), false, "only the forgotten entry declared it: gone at once, before the list is read again");
  await m.machinesOf(daemon); t += 1000;
  assert.equal(m.registered(daemon, ["self-box"])?.has("self-box"), false, "and after it");
  hosts = hosts.filter((h) => h.id !== "first-twin"); m.drop("first-twin");
  assert.equal(m.registered(daemon, ["twin-box"])?.has("twin-box"), true, "second-twin still declares twin-box, so Core still resolves it");
});

test("Forget of an entry whose own id another entry declares: Core resolves that id to the other entry now, so it stays", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  let t = Date.parse("2026-12-01T00:00:00Z");
  const entry = (/** @type {string} */ id, /** @type {string | undefined} */ hostId) => ({ id, ...(hostId ? { hostId } : {}), name: id, transport: "http", url: `http://${id}.example.test`, status: "unreachable" });
  let hosts = [entry("old-box"), entry("other-entry", "old-box")];
  const daemon = async () => ({ status: 200, body: { hosts } });
  const m = createMachines({ now: () => t });
  await m.machinesOf(daemon);
  t += 1000;
  hosts = hosts.filter((h) => h.id !== "old-box"); m.drop("old-box");   // Forget the entry; other-entry still declares old-box
  assert.equal(m.registered(daemon, ["old-box"])?.has("old-box"), true, "other-entry declares old-box: still resolvable, never gone before the list is read again");
  assert.equal(m.registered(daemon, ["other-entry"])?.has("other-entry"), true);
});

test("a host id that comes to resolve to another entry: the answers its earlier entry gave under it aren't the new one's", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  const entry = (/** @type {string} */ id) => ({ id, hostId: "moved-box", name: id, transport: "reverse", status: "unreachable", link: { state: "down" } });
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  // The first entry declaring moved-box answers under it; then it leaves: Forgotten here, or removed from Core's registry some other way
  // (the next list read sees moved-box resolve to the other entry), or forgotten while this Studio was stopped (a restart, its answers read
  // back from the file).
  const offAfter = /** @type {Record<string, boolean>} */ ({});
  for (const how of ["forget", "registry", "restart"]) {
    let t = t0, hosts = [entry("first-owner"), entry("second-owner")];
    const daemon = async () => ({ status: 200, body: { hosts } });
    const x = fs.mkdtempSync(path.join(os.tmpdir(), "needs-moved-")); dirs.push(x);
    const keepFile = path.join(x, "machine-names.json");
    let m = createMachines({ now: () => t, keepFile });
    await m.machinesOf(daemon);
    m.noteAnswered(["moved-box"]);   // first-owner answers: Core resolves moved-box to the first entry declaring it
    hosts = [entry("second-owner")];
    if (how === "forget") m.drop("first-owner");
    if (how === "restart") m = createMachines({ now: () => t, keepFile });
    t += 2 * OFF_MS; await m.machinesOf(daemon);
    offAfter[how] = m.notConnected(daemon).has("second-owner");
  }
  assert.deepEqual(offAfter, { forget: false, registry: false, restart: false }, "second-owner never answered, so its failed read is a failure, never 'off' since first-owner's answer");
  // A host id whose entry stays keeps its answers: off a day later, since that answer.
  let t = t0;
  const daemon = async () => ({ status: 200, body: { hosts: [entry("only-owner")] } });
  const m = createMachines({ now: () => t });
  await m.machinesOf(daemon);
  m.noteAnswered(["moved-box"]);
  t += 2 * OFF_MS; await m.machinesOf(daemon);
  assert.deepEqual(m.notConnected(daemon).get("only-owner"), { since: new Date(t0).toISOString() });
});
