// The page reports its browser's time zone once per browser session, and only when the host says it knows none (ownerZoneKnown: false).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { reportOwnerZone, OWNER_ZONE_KEY } from "../web/shell/owner-zone.mjs";

const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
const poster = () => { const sent = []; return { sent, post: async (p, init) => { sent.push([p, init]); return { ok: true, timeZone: init?.body?.timeZone ?? null }; } }; };

test("posts this browser's zone when the host knows none, once per session", async () => {
  const storage = memory(), { sent, post } = poster(), zone = () => "America/Los_Angeles";
  assert.equal(await reportOwnerZone({ ownerZoneKnown: false }, { post, storage, zone }), true);
  assert.deepEqual(sent, [["/api/studio/owner-zone", { method: "POST", body: { timeZone: "America/Los_Angeles" } }]]);
  assert.equal(storage.getItem(OWNER_ZONE_KEY), "1");
  assert.equal(await reportOwnerZone({ ownerZoneKnown: false }, { post, storage, zone }), false, "the same session: not again");
  assert.equal(sent.length, 1);
});

test("never posts when the host knows a zone, says nothing (an older host), or the browser can't say", async () => {
  const { sent, post } = poster();
  for (const info of [{ teamZone: "Asia/Tokyo" }, {}, null, { ownerZoneKnown: true }]) assert.equal(await reportOwnerZone(info, { post, storage: memory(), zone: () => "Europe/Paris" }), false, JSON.stringify(info));
  assert.equal(await reportOwnerZone({ ownerZoneKnown: false }, { post, storage: memory(), zone: () => "" }), false);
  assert.equal(sent.length, 0);
});

test("a failed post or no session storage never throws", async () => {
  assert.equal(await reportOwnerZone({ ownerZoneKnown: false }, { post: async () => { throw new Error("down"); }, storage: null, zone: () => "Europe/Paris" }), true);
  const broken = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
  assert.equal(await reportOwnerZone({ ownerZoneKnown: false }, { post: async () => ({}), storage: broken, zone: () => "Europe/Paris" }), true);
});

test("the shell reports it after its first info read", () => {
  const src = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(src, /import \{ reportOwnerZone \} from "\.\/owner-zone\.mjs";/);
  const info = src.indexOf('S.info = await api("/api/studio/info")'), report = src.indexOf('await reportOwnerZone(S.info, { post: api,');
  assert.ok(info >= 0 && report > info, "the first report uses the host's info");
});

test("a host that recorded no zone (bare UTC) doesn't mark the session: a later zone is still reported", async () => {
  const storage = memory(); let calls = 0;
  const post = async () => { calls++; return { ok: true, timeZone: null }; };
  let zoned = null;
  assert.equal(await reportOwnerZone({ ownerZoneKnown: false }, { post, storage, zone: () => "UTC", onZone: (z) => { zoned = z; } }), true);
  assert.equal(storage.getItem(OWNER_ZONE_KEY), null, "not marked");
  assert.equal(zoned, null);
  assert.equal(await reportOwnerZone({ ownerZoneKnown: false }, { post, storage, zone: () => "Europe/Paris" }), true, "tried again");
  assert.equal(calls, 2);
});
