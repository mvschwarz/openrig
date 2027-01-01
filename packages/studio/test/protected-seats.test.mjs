// Protected seats: watchable and messageable, never typed into. Studio's reading of the one list Core keeps for each paired machine.
import test from "node:test";
import assert from "node:assert/strict";
import { watchFrame, protectedSeats, PROTECTED_CODE, FIND_TEXT_MAX } from "../server/places/lib/protected-seats.mjs";

test("a watcher's frame: only scroll-back and Find pass; keys, text, unknown types and anything malformed are refused", () => {
  assert.equal(watchFrame(JSON.stringify({ type: "scroll", offset: 40 })), true);
  // Find is read-only and per viewer, like scroll-back: bounded words and a whole-number index.
  assert.equal(watchFrame(JSON.stringify({ type: "find", text: "error", index: 2 })), true);
  assert.equal(watchFrame(JSON.stringify({ type: "find", text: "x".repeat(FIND_TEXT_MAX), index: -1 })), true);
  assert.equal(watchFrame(JSON.stringify({ type: "find", text: "error" })), true, "no index: the newest match");
  assert.equal(watchFrame(Buffer.from(JSON.stringify({ type: "scroll", offset: 0 }))), true, "a Buffer frame reads the same");
  for (const f of [
    { type: "keys", keys: ["Enter"] }, { type: "text", text: "rm -rf ~" }, { type: "paste", text: "x" }, { type: "resize", cols: 80 },
    { type: "scroll", offset: "40" }, { type: "scroll", offset: 1, text: "smuggled" }, { type: "scroll" }, { type: "SCROLL", offset: 1 },
    { type: "find", text: "x".repeat(FIND_TEXT_MAX + 1), index: 0 }, { type: "find", text: 7, index: 0 }, { type: "find", index: 0 },
    { type: "find", text: "x", index: 1.5 }, { type: "find", text: "x", index: 2_000_000 }, { type: "find", text: "x", index: "1" },
    { type: "find", text: "x", index: 0, keys: ["Enter"] },
    [{ type: "scroll", offset: 1 }], null, 7,
  ]) assert.equal(watchFrame(JSON.stringify(f)), false, JSON.stringify(f));
  for (const raw of ["", "not json", "{", undefined, null, 12, {}]) assert.equal(watchFrame(raw), false, String(raw));
});

test("Core's refusal code, so Core's own refusal reads as typing off", () => {
  assert.equal(PROTECTED_CODE, "protected_target");
});

test("a seat is protected by its machine AND its session: the same name elsewhere is open", async () => {
  const lists = { "station-b": ["front-a@ops", "admin-c@ops"], "station-a": [] };
  const p = protectedSeats({ read: async (h) => lists[h] });
  assert.equal(await p.state("station-b", "front-a@ops"), "protected");
  assert.equal(await p.state("station-b", "admin-c@ops"), "protected");
  assert.equal(await p.state("station-b", "builder-1@team-x"), "open", "an ordinary seat on the same machine");
  assert.equal(await p.state("station-a", "front-a@ops"), "open", "the same name on another machine");
  assert.equal(await p.state("station-b", "Front-A@ops"), "open", "a different session string is a different seat");
});

test("an older Core with no list: nothing is protected, nothing is said to be; a Core that keeps the list but can't answer: unknown", async () => {
  const older = protectedSeats({ read: async () => null });
  assert.equal(await older.state("station-b", "front-a@ops"), "open");
  const down = protectedSeats({ read: async () => { throw new Error("timeout"); } });
  assert.equal(await down.state("station-b", "front-a@ops"), "unknown");
  const odd = protectedSeats({ read: async () => ["not a session"] });
  assert.equal(await odd.state("station-b", "front-a@ops"), "unknown", "an answer it can't read is not a list");
  assert.equal(await older.state("bad host!", "x@y"), "unknown"); assert.equal(await older.state("station-b", "no-rig"), "unknown");
});

test("each machine's list is kept briefly, so a change reaches an open terminal within that time; forget() asks again", async () => {
  let t = 0, reads = 0, list = ["front-a@ops"];
  const p = protectedSeats({ read: async () => { reads++; return list; }, ttlMs: 5000, now: () => t });
  assert.equal(await p.state("station-b", "front-a@ops"), "protected");
  list = [];
  t = 4999; assert.equal(await p.state("station-b", "front-a@ops"), "protected", "still the kept answer"); assert.equal(reads, 1);
  t = 5000; assert.equal(await p.state("station-b", "front-a@ops"), "open", "the change arrives"); assert.equal(reads, 2);
  list = ["front-a@ops"]; p.forget();
  assert.equal(await p.state("station-b", "front-a@ops"), "protected"); assert.equal(reads, 3);
});

// An open terminal socket asks for every message. Core's read tests every paired machine, so it can take seconds when one doesn't
// answer: the socket's ask answers from the last read at once and refreshes behind it, one read per machine at a time.
test("an open socket's ask (stale) never waits on a slow read across an expiry, and still sees a change within the window", { timeout: 3000 }, async () => {
  let t = 0, reads = 0, list = [], release = () => {};
  const slow = () => new Promise((r) => { release = r; });
  const p = protectedSeats({ read: async () => { reads++; if (reads > 1) await slow(); return list; }, ttlMs: 5000, maxStaleMs: 30_000, now: () => t });
  assert.equal(await p.state("station-b", "lead@team", { stale: true }), "open", "no read yet: it waits for the first");
  assert.equal(reads, 1);
  list = ["lead@team"]; t = 6000;   // expired; the next read hangs
  const started = Date.now();
  assert.equal(await p.state("station-b", "lead@team", { stale: true }), "open", "answered from the last read at once");
  assert.equal(await p.state("station-b", "lead@team", { stale: true }), "open");
  assert.ok(Date.now() - started < 50, "no wait on the slow read");
  assert.equal(reads, 2, "one refresh in flight, however many messages");
  release(); await new Promise((r) => setImmediate(r));
  assert.equal(await p.state("station-b", "lead@team", { stale: true }), "protected", "the refresh lands: the next message is refused");
});

test("without stale (Talk, the terminal's info) the ask waits for a fresh read; a stale ask waits too once the last read is too old", async () => {
  let t = 0, reads = 0, list = [];
  const p = protectedSeats({ read: async () => { reads++; return list; }, ttlMs: 5000, maxStaleMs: 30_000, now: () => t });
  await p.state("station-b", "lead@team");
  list = ["lead@team"]; t = 6000;
  assert.equal(await p.state("station-b", "lead@team"), "protected", "a send waits for the fresh list");
  list = []; t = 6000 + 31_000;
  assert.equal(await p.state("station-b", "lead@team", { stale: true }), "open", "older than maxStaleMs: waits for the fresh list");
  const before = reads;
  await Promise.all([p.state("other", "a@b"), p.state("other", "a@b"), p.state("other", "c@d")]);
  assert.equal(reads - before, 1, "callers at the same moment share one read");
});

test("a failed refresh behind a stale answer makes the next message unknown, which refuses input", async () => {
  let t = 0, fail = false;
  const p = protectedSeats({ read: async () => { if (fail) throw new Error("timeout"); return []; }, ttlMs: 5000, now: () => t });
  assert.equal(await p.state("station-b", "lead@team", { stale: true }), "open");
  fail = true; t = 6000;
  assert.equal(await p.state("station-b", "lead@team", { stale: true }), "open", "this message: the last read");
  await new Promise((r) => setImmediate(r));
  assert.equal(await p.state("station-b", "lead@team", { stale: true }), "unknown", "the next: the failed read");
});

test("Core's read-back: the machine's entry in GET /api/hosts, its typing_off list; no field is no list; a failed read or a missing entry can't answer", async () => {
  const { readProtected } = await import("../server/places/lib/protected-seats.mjs");
  const hosts = { status: 200, body: { hosts: [{ id: "station-b", url: "http://x", typing_off: ["front-a@ops"] }, { id: "station-a", url: "http://y" }] } };
  const asked = [];
  const get = async (p) => { asked.push(p); return hosts; };
  assert.deepEqual(await readProtected(get, "station-b"), ["front-a@ops"]);
  assert.deepEqual(asked, ["/api/hosts"]);
  assert.equal(await readProtected(get, "station-a"), null, "an entry without typing_off: an older Core, or none set");
  await assert.rejects(readProtected(get, "nope"), /isn't in Core's host registry/);
  await assert.rejects(readProtected(async () => ({ status: 503, body: {} }), "station-b"), /couldn't be read/);
  await assert.rejects(readProtected(async () => null, "station-b"));
  const p = protectedSeats({ read: (h) => readProtected(get, h) });
  assert.equal(await p.state("station-b", "front-a@ops"), "protected");
  assert.equal(await p.state("station-a", "front-a@ops"), "open");
  assert.equal(await p.state("nope", "front-a@ops"), "unknown");
});
