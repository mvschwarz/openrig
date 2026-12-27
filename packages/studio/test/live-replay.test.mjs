// Live's replay (web/places/work/live-replay.mjs): a stretch plays in its time, quickly through normal stretches and slowly near trouble;
// wall and log time map both ways; the timeline marks the unusual moments; last night runs from 22:00.
import test from "node:test";
import assert from "node:assert/strict";
import { troubleOf, paceOf, lastNight } from "../web/places/work/live-replay.mjs";

const H = 3_600_000, T0 = Date.parse("2026-12-19T22:00:00Z");
const steps = [{ t: T0 + 1 * H, k: "ask", id: "a" }, { t: T0 + 5 * H, k: "back", id: "a" }, { t: T0 + 5 * H + 60_000, k: "back", id: "a" }, { t: T0 + 6 * H, k: "need", id: "b" }];

test("trouble: sent back, handed on, waiting on a person, answered; once per request and kind", () => {
  assert.deepEqual(troubleOf(steps).map((x) => [x.k, x.id]), [["back", "a"], ["need", "b"]]);
});

test("the pace: the whole stretch in playMs; trouble gets more wall time than its share; both directions agree", () => {
  const p = paceOf(steps, T0, T0 + 10 * H, { playMs: 40_000 });
  assert.equal(p.at(0), T0); assert.equal(p.at(40_000), T0 + 10 * H);
  const quiet = p.wallOf(T0 + 3 * H) - p.wallOf(T0 + 2 * H), busy = p.wallOf(T0 + 5.5 * H) - p.wallOf(T0 + 4.5 * H);
  assert.ok(busy > quiet * 3, `an hour near trouble plays slower (${busy} vs ${quiet} ms)`);
  for (const t of [T0 + H, T0 + 4.9 * H, T0 + 9 * H]) assert.ok(Math.abs(p.at(p.wallOf(t)) - t) < 2_000, "wall and log time map both ways");
  assert.deepEqual(p.marks.map((m) => Math.round(m.at * 100)), [50, 60]);
});

test("last night runs from 22:00", () => {
  const n = new Date(2026, 11, 20, 8, 40).getTime(), r = lastNight(n);
  assert.equal(new Date(r.from).getHours(), 22); assert.equal(new Date(r.from).getDate(), 19); assert.equal(r.to, n);
  assert.equal(new Date(lastNight(new Date(2026, 11, 20, 23, 0).getTime()).from).getDate(), 20);
});

// The night plays once per tab: the first Live page plays it; every later one (another view, another level, a reload) opens where the
// person left the time.
import { tabTime, startOf } from "../web/places/work/live-replay.mjs";
const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };

test("the first Live page in a tab plays the night; with reduced motion it opens at Now", () => {
  assert.deepEqual(startOf(tabTime({ sessionStorage: store() }), false), { live: false, playing: true, at: null });
  assert.deepEqual(startOf(tabTime({ sessionStorage: store() }), true), { live: true, playing: false, at: null });
});

test("after the night has played, a later page keeps the person's time: Now stays Now, a stopped moment stays put", () => {
  const win = { sessionStorage: store() }, mem = tabTime(win);
  mem.played = true; mem.live = true; mem.at = null;
  assert.deepEqual(startOf(tabTime(win), false), { live: true, playing: false, at: null }, "pressed Now: the next view opens at Now");
  mem.live = false; mem.playing = false; mem.at = 1_000;
  assert.deepEqual(startOf(tabTime(win), false), { live: false, playing: false, at: 1_000 }, "paused on a moment: it stays there");
  mem.playing = true; mem.at = 2_000;
  assert.deepEqual(startOf(tabTime(win), false), { live: false, playing: true, at: 2_000 }, "mid-replay: it carries on from the moment shown");
});

test("a reload in the same tab doesn't play the night again; another tab does; no storage means this page only", () => {
  const s = store(), first = tabTime({ sessionStorage: s }); first.played = true; s.setItem("openrig.live.played", "1");
  assert.deepEqual(startOf(tabTime({ sessionStorage: s }), false), { live: true, playing: false, at: null }, "reloaded: opens at Now");
  assert.deepEqual(startOf(tabTime({ sessionStorage: store() }), false).playing, true, "another tab plays it");
  const broken = { get sessionStorage() { throw new Error("denied"); } };
  assert.deepEqual(startOf(tabTime(broken), false).playing, true, "storage that throws: the night still plays here");
});
