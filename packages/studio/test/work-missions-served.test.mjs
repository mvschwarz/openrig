// The Work sidebar's per-project missions read is served at once from its last good answer and refreshed behind (server/places/work.mjs
// servedMissions), so a reload of Work never waits again on one Core read per mission.
import test from "node:test";
import assert from "node:assert/strict";
import { servedMissions, _forgetMissions, MISSIONS_FRESH_MS, MISSIONS_KEEP_MS } from "../server/places/work.mjs";

const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

test("the first read waits; a fresh answer is reused; an older one answers at once while ONE refresh runs behind", async () => {
  _forgetMissions();
  let reads = 0, n = 0;
  const read = async () => { reads++; return { ok: true, missions: [`m${++n}`] }; };
  const t0 = Date.now();
  assert.deepEqual(await servedMissions("p", read, t0), { ok: true, missions: ["m1"] }); assert.equal(reads, 1);
  assert.deepEqual(await servedMissions("p", read, t0 + MISSIONS_FRESH_MS - 1), { ok: true, missions: ["m1"] }); assert.equal(reads, 1, "fresh: no read");
  // Older than fresh: the last good answer at once, with when it was read, and one refresh behind (two calls, one read).
  let slow = gate(); let release;
  const slowRead = async () => { reads++; await slow.p; return { ok: true, missions: ["m-new"] }; };
  const a = await servedMissions("p", slowRead, t0 + MISSIONS_FRESH_MS + 1);
  const b = await servedMissions("p", slowRead, t0 + MISSIONS_FRESH_MS + 2);
  assert.deepEqual(a.missions, ["m1"]); assert.match(a.servedAt, /^\d{4}-\d\d-\d\dT/); assert.deepEqual(b.missions, ["m1"]);
  assert.equal(reads, 2, "one refresh in flight, however many ask");
  slow.open(); await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual((await servedMissions("p", read, Date.now())).missions, ["m-new"], "the refresh's answer is served next");
});

test("a failed refresh keeps the last good answer; one older than the keep window is read again before answering", async () => {
  _forgetMissions();
  const t0 = Date.now();
  await servedMissions("q", async () => ({ ok: true, missions: ["good"] }), t0);
  const r = await servedMissions("q", async () => ({ ok: false, why: "Core is busy" }), t0 + MISSIONS_FRESH_MS + 1);
  assert.deepEqual(r.missions, ["good"]);
  await new Promise((res) => setTimeout(res, 0));
  assert.deepEqual((await servedMissions("q", async () => ({ ok: false }), t0 + MISSIONS_FRESH_MS + 2)).missions, ["good"], "still the good one");
  await new Promise((res) => setTimeout(res, 0));   // that refresh behind has settled
  const late = await servedMissions("q", async () => ({ ok: true, missions: ["read now"] }), t0 + MISSIONS_KEEP_MS + 1);
  assert.deepEqual(late, { ok: true, missions: ["read now"] }, "too old to serve: read, and answered with what was read");
});

test("each project (and roots, and viewer) is its own entry; a failure with nothing kept answers as it is", async () => {
  _forgetMissions();
  const t0 = Date.now();
  await servedMissions(JSON.stringify(["a", {}, "maya"]), async () => ({ ok: true, missions: ["a"] }), t0);
  assert.deepEqual((await servedMissions(JSON.stringify(["b", {}, "maya"]), async () => ({ ok: true, missions: ["b"] }), t0)).missions, ["b"]);
  assert.deepEqual(await servedMissions("none", async () => ({ ok: false, why: "unreadable" }), t0), { ok: false, why: "unreadable" });
  await assert.rejects(servedMissions("throws", async () => { throw new Error("boom"); }, t0), /boom/, "the handler's own 503 still answers a first read that throws");
});

test("join: the page's second ask waits for the refresh its served answer started, never a second read; never served again", async () => {
  _forgetMissions();
  let reads = 0;
  const t0 = Date.now();
  await servedMissions("j", async () => { reads++; return { ok: true, missions: ["old"] }; }, t0);
  let open; const gate = new Promise((r) => { open = r; });
  const slow = async () => { reads++; await gate; return { ok: true, missions: ["new"] }; };
  const served = await servedMissions("j", slow, t0 + MISSIONS_FRESH_MS + 1);
  assert.ok(served.servedAt, "served, with when it was read");
  const joined = servedMissions("j", slow, t0 + MISSIONS_FRESH_MS + 2, { join: true });
  open(); assert.deepEqual((await joined).missions, ["new"]); assert.equal(reads, 2, "the join waited on the same refresh");
  assert.equal((await joined).servedAt, undefined);
  // No refresh running and the answer no longer fresh: a join reads now rather than serving the old answer again.
  const later = await servedMissions("j", async () => { reads++; return { ok: true, missions: ["now"] }; }, t0 + 10 * MISSIONS_FRESH_MS, { join: true });
  assert.deepEqual(later, { ok: true, missions: ["now"] }); assert.equal(reads, 3);
});
