// Live's stuck follower (web/places/work/live-stuck.mjs followStuck): one read when a page opens, even on a stream that's already up, and
// one more when the stream comes back.
import test from "node:test";
import assert from "node:assert/strict";
import { followStuck } from "../web/places/work/live-stuck.mjs";
import { liveClient } from "../web/live.mjs";

test("opening on a stream that's already up reads the stuck judgement once, not twice", async (t) => {
  let es; class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
  const win = { EventSource: ES }, ac = new AbortController();
  const keep = liveClient(win).listen(() => {});   // another page holds the shared stream open
  t.after(() => { ac.abort(); keep(); });
  es.listeners.status({ data: JSON.stringify({ status: "up" }) });
  let reads = 0; const ctx = { api: async () => { reads++; await new Promise((r) => setTimeout(r, 10)); return { stuck: {}, at: new Date().toISOString(), more: false }; } };
  const seen = []; followStuck(ctx, ac.signal, (m) => seen.push(m), { win });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(reads, 1, "one opening read"); assert.equal(seen.length, 1);
  es.listeners.status({ data: JSON.stringify({ status: "up" }) });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(reads, 2, "and one more when the stream says up again");
});

// Live's reader keeps what a cut-short read still establishes, as Work does: when only the waiting list was cut, the claimed list was read
// whole, so its stalled judgements stand and only "unclaimed" isn't known. Anything else cut short (or a host that doesn't say which list)
// is not known at all.
import { readStuck } from "../web/places/work/live-stuck.mjs";
test("a read cut short only in its waiting list keeps the stalled judgements and drops the unclaimed ones", async () => {
  const at = "2026-12-21T13:10:36.000Z", stuck = { s1: { kind: "stalled", since: at, at }, u1: { kind: "unclaimed", since: at, at } };
  const r = (body) => readStuck({ api: async () => body });
  const kept = await r({ stuck, at, more: true, cut: { waiting: true, claimed: false } });
  assert.deepEqual([...kept.keys()], ["s1"], "stalled kept, unclaimed dropped");
  assert.equal(await r({ stuck, at, more: true, cut: { waiting: false, claimed: true } }), null, "the claimed list cut: not known");
  assert.equal(await r({ stuck, at, more: true }), null, "a host that doesn't say which list: not known");
  assert.deepEqual([...(await r({ stuck, at, more: false })).keys()].sort(), ["s1", "u1"], "a whole read: as before");
});
