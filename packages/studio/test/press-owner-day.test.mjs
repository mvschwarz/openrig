// The owner's day: studio-ui.json's owner.timeZone sets Home's Today and which day folder is today's; with none (or one this
// machine doesn't know), the machine's local time. The Press skill reads the same key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { zoneOf, localDay, ownerDay, readPress } from "../server/places/lib/press-read.mjs";

const AT = new Date("2026-12-05T03:30:00Z");   // 19:30 on the 4th in Los Angeles, 04:30 on the 5th in Paris

test("owner.timeZone: an IANA name this machine knows, else none", () => {
  assert.equal(zoneOf({ owner: { name: "Maya", timeZone: "America/Los_Angeles" } }), "America/Los_Angeles");
  for (const cfg of [null, {}, { owner: null }, { owner: { name: "Maya" } }, { owner: { timeZone: "" } }, { owner: { timeZone: "Mars/Olympus" } }, { owner: { timeZone: 7 } }]) {
    assert.equal(zoneOf(cfg), null, JSON.stringify(cfg));
  }
});

test("the owner's day follows their time zone; with none, the machine's local day", () => {
  assert.equal(localDay(AT, "America/Los_Angeles"), "2026-12-04");
  assert.equal(localDay(AT, "Europe/Paris"), "2026-12-05");
  assert.equal(localDay(AT, "UTC"), "2026-12-05");
  assert.equal(ownerDay({ owner: { timeZone: "America/Los_Angeles" } }, AT), "2026-12-04");
  assert.equal(ownerDay({ owner: { timeZone: "Mars/Olympus" } }, AT), localDay(AT), "an unknown zone: the machine's day");
  assert.equal(ownerDay({}, AT), localDay(AT));
});

test("readPress takes the owner's day as Today by default", () => {
  const cfg = { roots: {}, owner: { timeZone: "Pacific/Kiritimati" } };   // UTC+14: often a day ahead of the machine
  assert.equal(readPress(cfg).today, ownerDay(cfg));
});

test("through the host: Home's Today follows studio-ui.json's owner.timeZone", async (t) => {
  const http = await import("node:http"), { createHost } = await import("../server/host.mjs");
  const today = async (owner) => {
    const fetchImpl = async () => new Response("{}", { status: 404 });
    const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Home", lead: null, owner, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
    const s = http.createServer(await createHost(cfg, { fetchImpl }));
    await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
    cfg.port = s.address().port;
    return (await (await fetch(`http://127.0.0.1:${cfg.port}/api/places/home/press`)).json()).today;
  };
  const east = await today({ name: "Maya", timeZone: "Pacific/Kiritimati" }), west = await today({ name: "Maya", timeZone: "Pacific/Pago_Pago" });
  assert.equal(east, localDay(new Date(), "Pacific/Kiritimati"));
  assert.equal(west, localDay(new Date(), "Pacific/Pago_Pago"));
  assert.notEqual(east, west, "UTC+14 and UTC-11 are always on different days");
  assert.equal(await today({ name: "Maya" }), localDay(), "none set: the machine's day");
});

// With no owner.timeZone in the config, a person's browser reports its zone once and Studio keeps it in its own data folder (the owner
// record); the config still wins when it names one. Studio never rewrites its config.
const { recordOwnerZone, recordedZone } = await import("../server/places/lib/owner-zone.mjs");
const { createStore, FILES } = await import("../server/places/lib/store.mjs");
const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
const lease = () => ({ writer: true, owns: () => true, release() {} });
const folder = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "owner-zone-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const NIGHT = new Date("2026-12-17T01:00:00Z");   // Wednesday 17:00 in Los Angeles, already Thursday in UTC

test("a browser's zone is recorded once: the first one wins, and it's kept in the owner record", async (t) => {
  const dataDir = folder(t), cfg = { dataDir, owner: { name: "Maya" } }, store = createStore(dataDir, { lease });
  assert.equal(zoneOf(cfg), null, "nothing yet");
  assert.deepEqual(await recordOwnerZone(cfg, store, "America/Los_Angeles", Date.parse("2026-12-16T22:00:00Z")), { ok: true, recorded: true, timeZone: "America/Los_Angeles" });
  assert.deepEqual(await recordOwnerZone(cfg, store, "Europe/Paris"), { ok: true, recorded: false, timeZone: "America/Los_Angeles" }, "a second report changes nothing");
  const rec = JSON.parse(fs.readFileSync(path.join(dataDir, FILES.owner), "utf8"));
  assert.deepEqual(rec, { timeZone: "America/Los_Angeles", recordedAt: "2026-12-16T22:00:00.000Z", recordedFrom: "browser", schema: "openrig.studio-owner.v1" });
  assert.equal(recordedZone(cfg), "America/Los_Angeles");
  assert.equal(zoneOf(cfg), "America/Los_Angeles");
});

test("a browser reporting bare UTC records nothing, and the owner's real zone is still taken after it", async (t) => {
  const dataDir = folder(t), cfg = { dataDir, owner: {} }, store = createStore(dataDir, { lease });
  for (const z of ["UTC", "utc", "Etc/UTC", "GMT", "Etc/GMT+0", "Universal", "Zulu"]) assert.deepEqual(await recordOwnerZone(cfg, store, z), { ok: true, recorded: false, timeZone: null }, z);
  assert.equal(fs.existsSync(path.join(dataDir, FILES.owner)), false, "nothing written");
  assert.deepEqual(await recordOwnerZone(cfg, store, "America/Los_Angeles"), { ok: true, recorded: true, timeZone: "America/Los_Angeles" });
  assert.equal(zoneOf(cfg), "America/Los_Angeles");
  const london = { dataDir: folder(t), owner: {} };
  assert.deepEqual(await recordOwnerZone(london, createStore(london.dataDir, { lease }), "Europe/London"), { ok: true, recorded: true, timeZone: "Europe/London" }, "a real zone at +0 is kept");
});

test("a zone this machine doesn't know is refused and nothing is written", async (t) => {
  const dataDir = folder(t), cfg = { dataDir, owner: {} }, store = createStore(dataDir, { lease });
  for (const z of ["Mars/Olympus", "", null, 7, "x".repeat(80)]) assert.equal((await recordOwnerZone(cfg, store, z)).ok, false, JSON.stringify(z));
  assert.equal(fs.existsSync(path.join(dataDir, FILES.owner)), false);
});

test("the config's owner.timeZone wins: nothing is recorded over it, and readers take it before the record", async (t) => {
  const dataDir = folder(t), store = createStore(dataDir, { lease });
  const set = { dataDir, owner: { timeZone: "Asia/Tokyo" } };
  assert.deepEqual(await recordOwnerZone(set, store, "America/Los_Angeles"), { ok: true, recorded: false, timeZone: "Asia/Tokyo" });
  assert.equal(fs.existsSync(path.join(dataDir, FILES.owner)), false, "no record while the config names a zone");
  // A record from before the config named one: the config still wins.
  await recordOwnerZone({ dataDir, owner: {} }, store, "America/Los_Angeles");
  assert.equal(zoneOf(set), "Asia/Tokyo");
  assert.equal(zoneOf({ dataDir, owner: {} }), "America/Los_Angeles");
});

test("the owner's day follows the recorded zone: a Pacific Wednesday evening isn't UTC's Thursday", async (t) => {
  const dataDir = folder(t), cfg = { dataDir, owner: { name: "Maya" } };
  assert.equal(localDay(NIGHT, "UTC"), "2026-12-17");
  await recordOwnerZone(cfg, createStore(dataDir, { lease }), "America/Los_Angeles");
  assert.equal(ownerDay(cfg, NIGHT), "2026-12-16");
  assert.equal(readPress({ ...cfg, roots: {} }).today, ownerDay(cfg));
  // A record that can't be read, or one with a zone this machine doesn't know: the machine's day, as with none.
  fs.writeFileSync(path.join(dataDir, FILES.owner), "{not json");
  assert.equal(ownerDay(cfg, NIGHT), localDay(NIGHT));
  fs.writeFileSync(path.join(dataDir, FILES.owner), JSON.stringify({ timeZone: "Mars/Olympus" }));
  assert.equal(zoneOf(cfg), null);
});

test("through the host: info says ownerZoneKnown until a browser reports one; the report is kept once and Home's Today follows it", async (t) => {
  const http = await import("node:http"), { createHost } = await import("../server/host.mjs");
  const { _closeStores } = await import("../server/places/lib/context.mjs");
  t.after(() => _closeStores());
  const serve = async (owner, dataDir) => {
    const fetchImpl = async () => new Response("{}", { status: 404 });
    const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Home", lead: null, owner, writes: true, appsRoot: null, roots: {}, origins: [], dataDir };
    const s = http.createServer(await createHost(cfg, { fetchImpl }));
    await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
    cfg.port = s.address().port; const base = `http://127.0.0.1:${cfg.port}`;
    return {
      info: async () => (await fetch(`${base}/api/studio/info`)).json(),
      post: (timeZone) => fetch(`${base}/api/studio/owner-zone`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ timeZone }) }),
      today: async () => (await (await fetch(`${base}/api/places/home/press`)).json()).today,
    };
  };
  const dataDir = folder(t), h = await serve({ name: "Maya" }, dataDir);
  let info = await h.info();
  assert.equal(info.ownerZoneKnown, false); assert.equal(info.teamZone, undefined);
  assert.equal((await h.post("Mars/Base")).status, 400, "not a zone: refused");
  const first = await h.post("Pacific/Kiritimati");
  assert.equal(first.status, 200); assert.deepEqual(await first.json(), { ok: true, recorded: true, timeZone: "Pacific/Kiritimati" });
  assert.deepEqual(await (await h.post("Pacific/Pago_Pago")).json(), { ok: true, recorded: false, timeZone: "Pacific/Kiritimati" }, "first write wins");
  info = await h.info();
  assert.equal(info.ownerZoneKnown, undefined); assert.equal(info.teamZone, "Pacific/Kiritimati");
  assert.equal(await h.today(), localDay(new Date(), "Pacific/Kiritimati"));
  // The config names a zone: info never asks, and a report records nothing.
  const set = await serve({ name: "Maya", timeZone: "Pacific/Pago_Pago" }, folder(t));
  assert.equal((await set.info()).ownerZoneKnown, undefined);
  assert.deepEqual(await (await set.post("Pacific/Kiritimati")).json(), { ok: true, recorded: false, timeZone: "Pacific/Pago_Pago" });
  assert.equal(await set.today(), localDay(new Date(), "Pacific/Pago_Pago"));
  // No data folder to keep one in: info doesn't ask.
  assert.equal((await (await serve({ name: "Maya" }, null)).info()).ownerZoneKnown, undefined);
});
