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
