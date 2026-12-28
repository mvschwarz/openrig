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

/** A home Core with paired machines: `hosts` is each machine's /api/hosts entry and its aggregate status. */
function fake(machines) {
  const d = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/hosts") return { status: 200, body: { hosts: machines.map((m) => ({ id: m.id, transport: m.link ? "reverse" : "http", ...(m.link ? {} : { url: `https://${m.id}.example.test` }),
      notes: `name ${m.name}`, status: m.status === "ok" ? "reachable" : "unreachable", ...(m.link ? { link: m.link } : {}) })) } };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { readAt: "x", perspective: { basis: "chosen-here" }, items: [{ id: `queue:${HOME}`, kind: "action", asker: row.sourceSession, revision: "r1" }], sources: [{ source: "queue", state: "available" }] } };
    if (u.pathname === "/api/queue/attention-aggregate") return { status: 200, body: { items: [{ ...row, hostId: "local" }],
      hosts: [{ hostId: "local", status: "ok" }, ...machines.map((m) => ({ hostId: m.id, status: m.status }))] } };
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
  assert.deepEqual(r.body.machinesOff, [{ name: "Mac-mini", since: null }]);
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
  const day = new Date(twoDays).toLocaleDateString("en-GB", { day: "numeric", month: "short" }).replace(" ", "\u00a0");   // kept together
  assert.equal(NWORDS.notConnected([{ name: "Lab", since: twoDays }]), `Lab hasn't been connected since ${day}, so questions from its teams show here once it's back.`);
  assert.ok(OFF_MS === 86_400_000);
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
  const d27 = "2026-12-27T09:00:00.000Z", d26 = "2026-12-26T09:00:00.000Z";
  assert.equal(NWORDS.notConnected([{ name: "office", since: d27 }, { name: "studio2", since: d27 }]),
    "office and studio2 haven't been connected since 27\u00a0Dec, so questions from their teams show here once they're back.");
  assert.equal(NWORDS.notConnected([{ name: "Mac-mini", since: null }, { name: "office", since: d27 }, { name: "studio2", since: d27 }]),
    "Mac-mini isn't connected yet, and office and studio2 haven't been connected since 27\u00a0Dec, so questions from their teams show here once they are.");
  assert.equal(NWORDS.notConnected([{ name: "office", since: d26 }, { name: "studio2", since: d27 }]),
    "office hasn't been connected since 26\u00a0Dec, and studio2 hasn't been connected since 27\u00a0Dec, so questions from their teams show here once they're back.");
  const four = ["office", "studio2", "Lab", "Dock"];
  assert.equal(NWORDS.notConnected(four.map((name) => ({ name, since: d27 }))), "office, studio2 and 2 more haven't been connected since 27\u00a0Dec, so questions from their teams show here once they're back.");
  assert.equal(NWORDS.notConnected(four.map((name) => ({ name, since: null }))), "office, studio2 and 2 more aren't connected yet, so questions from their teams show here once they are.");
  assert.equal(NWORDS.notConnected(four.map((name, i) => ({ name, since: i ? d27 : null }))), "office, studio2 and 2 more aren't connected now, so questions from their teams show here once they are.");
  assert.doesNotMatch(NWORDS.notConnected([{ name: null, since: null }]), /One of your machines|Unnamed machine/);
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
