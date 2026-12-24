// Live's reads beside the stream (server/live.mjs createLiveReads): what's usual, cached so reopening Live costs the daemon nothing new;
// bounded pages of the log with Live's types forced; and where the viewer left off, kept and never moved back.
import test from "node:test";
import assert from "node:assert/strict";
import { createLiveReads, USUAL_TTL_MS, STUCK_TTL_MS, WAITING_TTL_MS, LIVE_TYPES, OPEN_MAX, OPEN_FIRST, OPEN_READ_MS, STUCK_READ_MS } from "../server/live.mjs";
import { stuckOf } from "../server/places/work.mjs";

test("usual is read once per TTL; a daemon without it says so; pages force Live's types; seen is kept and never moves back", async () => {
  let t = 1_000, calls = [];
  const daemon = async (p) => { calls.push(p); return p.startsWith("/api/queue/usual") ? { status: 200, body: { agents: [], teams: [] } } : { status: 200, body: { events: [], next: 9 } }; };
  const files = new Map();
  const r = createLiveReads({ daemon, now: () => t, file: "/d/live-seen.json", readFile: (f) => { if (!files.has(f)) throw new Error("none"); return files.get(f); }, writeFile: (f, v) => files.set(f, v) });
  assert.equal((await r.usual()).status, 200);
  await r.usual(); t += USUAL_TTL_MS - 1; await r.usual();
  assert.equal(calls.filter((p) => p === "/api/queue/usual").length, 1, "cached");
  t += 2; await r.usual();
  assert.equal(calls.filter((p) => p === "/api/queue/usual").length, 2, "read again after the TTL");

  await r.page(new URLSearchParams("after=5&limit=50&types=evil.&rigId=x"));
  const asked = new URL(calls.at(-1), "http://d").searchParams;
  assert.deepEqual([asked.get("after"), asked.get("limit"), asked.get("types"), asked.get("rigId")], ["5", "50", LIVE_TYPES.join(","), null]);

  assert.deepEqual(r.seen(), { seq: 0 });
  assert.equal(r.setSeen(40), true); assert.equal(r.setSeen(12), true);
  assert.deepEqual(r.seen(), { seq: 40 }, "a second tab behind can't move it back");
  assert.equal(r.setSeen(-1), false); assert.equal(r.setSeen("7"), false);
  const again = createLiveReads({ daemon, file: "/d/live-seen.json", readFile: (f) => files.get(f), writeFile: () => {} });
  assert.deepEqual(again.seen(), { seq: 40 }, "kept across a restart");

  const old = createLiveReads({ daemon: async () => ({ status: 404, body: null }) });
  const u = await old.usual();
  assert.equal(u.status, 501); assert.match(u.body.why, /can't say what's usual/);
});

test("open: the requests open now as the log's own steps (an ask, and a claim while worked), with mission and slice from tags", async () => {
  const { stepOf, applyLog } = await import("../web/live-log.mjs");
  const items = [
    { qitemId: "q1", tsCreated: "2026-12-18T09:00:00.000Z", tsUpdated: "2026-12-18T10:00:00.000Z", state: "in-progress", sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "Old work", tags: ["mission:launch", "slice:s1"] },
    { qitemId: "q2", tsCreated: "2026-12-20T08:00:00.000Z", tsUpdated: "2026-12-20T08:00:00.000Z", state: "pending", sourceSession: "maker@ops", destinationSession: "rosa@external", summary: "Which logo?", tags: null },
  ];
  let asked = "";
  const r = createLiveReads({ daemon: async (p) => { asked = p; return { status: 200, body: items }; } });
  const out = await r.open();
  assert.match(asked, /state=pending,in-progress,blocked&compact=1/);
  const steps = out.body.events.map((e) => stepOf(e, { isPerson: (a) => a.endsWith("@external") }));
  assert.deepEqual(steps.map((s) => [s.k, s.id]), [["ask", "q1"], ["claim", "q1"], ["need", "q2"]]);
  const st = applyLog(steps.sort((a, b) => a.t - b.t));
  assert.deepEqual([st.requests.get("q1").st, st.requests.get("q1").mission, st.requests.get("q2").need], ["claim", "launch", true]);
  assert.equal((await createLiveReads({ daemon: async () => ({ status: 503, body: null }) }).open()).status, 502);
});

test("open includes a backlog older than the replay window when it exceeds the initial read size", async () => {
  const rows = Array.from({ length: 901 }, (_, i) => ({ qitemId: `q${i}`, tsCreated: "2026-10-01T09:00:00.000Z", state: "blocked", tags: ["mission:orders", "slice:checkout"] }));
  const limits = [];
  const r = createLiveReads({ daemon: async (p) => { const n = Number(new URL(p, "http://d").searchParams.get("limit")); limits.push(n); return { status: 200, body: rows.slice(0, n) }; } });
  const out = await r.open();
  assert.equal(out.body.events.filter((e) => e.type === "queue.created").length, rows.length);
  assert.equal(out.body.more, false);
  assert.deepEqual(limits, [OPEN_FIRST, OPEN_MAX], "a first page, then the whole list in one read: never growing re-reads");
});

test("a very large open snapshot keeps its bound and reports that more requests remain", async () => {
  const rows = Array.from({ length: OPEN_MAX + 1 }, (_, i) => ({ qitemId: `q${i}`, tsCreated: "2026-10-01T09:00:00.000Z", state: "pending" }));
  const limits = [];
  const r = createLiveReads({ daemon: async (p) => { const n = Number(new URL(p, "http://d").searchParams.get("limit")); limits.push(n); return { status: 200, body: rows.slice(0, n) }; } });
  const out = await r.open();
  assert.equal(out.body.events.length, OPEN_MAX);
  assert.equal(out.body.more, true);
  assert.deepEqual(limits, [OPEN_FIRST, OPEN_MAX], "a first page, then one whole read");
});

test("stuck is Work's own rule over Core's waiting rows (in full, for the backstop) and claimed rows, one read shared by every tab for its TTL", async () => {
  let t = Date.parse("2026-12-21T10:00:00Z"), calls = [];
  const iso = (minAgo) => new Date(t - minAgo * 60_000).toISOString();
  const waiting = [
    { qitemId: "u", state: "pending", tsCreated: iso(400), pickup: { state: "unclaimed" }, waiting: { nextBackstop: { dueAt: iso(10) } } },
    { qitemId: "w", state: "pending", tsCreated: iso(5), pickup: { state: "unclaimed" }, waiting: { nextBackstop: { dueAt: new Date(t + 600_000).toISOString() } } },
  ];
  const claimed = [
    { qitemId: "s", state: "in-progress", claimedAt: iso(200), tsCreated: iso(300), pickup: { state: "stalled-after-claim" } },
    { qitemId: "k", state: "in-progress", claimedAt: iso(30), pickup: { state: "working" } },
  ];
  const daemon = async (p) => { calls.push(p); const q = new URL(p, "http://d").searchParams; return { status: 200, body: q.get("state") === "pending" ? waiting : claimed }; };
  const r = createLiveReads({ daemon, now: () => t });
  const [a, b] = await Promise.all([r.stuck(), r.stuck()]);
  assert.equal(calls.length, 2, "two tabs at once share one read (its two lists)");
  const qs = calls.map((c) => new URL(c, "http://d").searchParams);
  assert.ok(qs.some((q) => q.get("state") === "pending" && !q.has("compact")), "waiting rows in full: compact leaves out the waiting view's backstop");
  assert.ok(qs.some((q) => q.get("state") === "in-progress"), "claimed rows, with Core's pickup");
  assert.deepEqual(a.body, b.body);
  const rows = [...waiting, ...claimed];
  assert.deepEqual(a.body.stuck, Object.fromEntries(rows.filter((x) => stuckOf(x, t)).map((x) => [x.qitemId, { ...stuckOf(x, t), at: new Date(t).toISOString() }])), "exactly Work's stuckOf, row by row, each with its read's start");
  assert.deepEqual(Object.keys(a.body.stuck).sort(), ["s", "u"]);
  assert.equal(a.body.more, false);
  t += STUCK_TTL_MS - 1; await r.stuck(); assert.equal(calls.length, 2, "cached for its TTL");
  t += 2; const again = await r.stuck();
  assert.deepEqual(calls.slice(2).map((c) => new URL(c, "http://d").searchParams.get("state")), ["in-progress"], "a minute on: the claimed rows again; the waiting rows' full read is kept");
  assert.equal(again.body.stuck.u.at, a.body.stuck.u.at, "a judgement from the kept read carries that read's start");
  assert.notEqual(again.body.stuck.s.at, a.body.stuck.s.at);
  t += WAITING_TTL_MS; await r.stuck();
  assert.ok(calls.slice(3).some((c) => new URL(c, "http://d").searchParams.get("state") === "pending"), "every few minutes, the waiting rows in full again");
  const old = createLiveReads({ daemon: async () => ({ status: 500, body: null }) });
  assert.equal((await old.stuck()).status, 502);
});

test("a busy machine's stuck read isn't cut short at the first page: each list is one read of up to OPEN_MAX rows, and says more only at it", async () => {
  const many = (n, state) => Array.from({ length: n }, (_, i) => ({ qitemId: `${state}${i}`, state, tsCreated: "2026-12-21T09:00:00Z", pickup: { state: "unclaimed" } }));
  const lists = { pending: many(700, "pending"), "in-progress": many(40, "in-progress") }, limits = [];
  const daemon = async (p) => { const q = new URL(p, "http://d").searchParams, n = Number(q.get("limit")); limits.push(n); return { status: 200, body: lists[q.get("state")].slice(0, n) }; };
  const busy = await createLiveReads({ daemon }).stuck();
  assert.equal(busy.body.more, false, "700 waiting rows, past 500: read whole");
  assert.deepEqual(limits, [OPEN_MAX, OPEN_MAX], "one read per list, never the first rows again");
  const full = createLiveReads({ daemon: async (p) => ({ status: 200, body: many(Number(new URL(p, "http://d").searchParams.get("limit")), "pending") }) });
  assert.equal((await full.stuck()).body.more, true, "full at OPEN_MAX: not whole, so the page says nothing about stuck");
});

test("the open snapshot says when its reads began, by this machine's clock, so a reader infers nothing for requests asked after", async () => {
  const t = Date.parse("2026-12-21T10:00:00Z");
  const r = createLiveReads({ daemon: async () => ({ status: 200, body: [] }), now: () => t });
  assert.equal((await r.open()).body.at, new Date(t).toISOString());
});

test("the open snapshot carries every mission a row is in, as the daemon's events do (a service's row has both homes)", async () => {
  const rows = [{ qitemId: "d", tsCreated: "2026-12-21T09:00:00Z", state: "pending", sourceSession: "a@t", destinationSession: "b@t", tags: ["project:p", "mission:site", "slice:01-menu", "mission:support", "mission:site"] }];
  const r = createLiveReads({ daemon: async () => ({ status: 200, body: rows }) });
  const [created] = (await r.open()).body.events;
  assert.deepEqual([created.mission, created.missions, created.slice], ["site", ["site", "support"], "01-menu"]);
});

test("the stuck read is dated when its reads began, not when they finished, so a move made while they ran retires it", async () => {
  let t = Date.parse("2026-12-21T10:00:00.200Z");
  const daemon = async () => { t += 1_300; return { status: 200, body: [] }; };   // each list takes a while; the clock moves on
  const r = createLiveReads({ daemon, now: () => t });
  assert.equal((await r.stuck()).body.at, "2026-12-21T10:00:00.200Z");
});

// Which list was cut short is said (cut), so a reader can keep what the whole list still establishes: a stalled claim when only the waiting
// list reached OPEN_MAX.
test("a cut-short stuck read says which list reached its limit", async () => {
  const many = (n, state, pickup) => Array.from({ length: n }, (_, i) => ({ qitemId: `${state}${i}`, state, tsCreated: "2026-12-21T09:00:00Z", claimedAt: "2026-12-21T09:00:00Z", pickup: { state: pickup } }));
  const read = async (w, c) => (await createLiveReads({ daemon: async (p) => { const q = new URL(p, "http://d").searchParams; return { status: 200, body: (q.get("state") === "pending" ? w : c).slice(0, Number(q.get("limit"))) }; } }).stuck()).body;
  const waitingCut = await read(many(OPEN_MAX, "pending", "unclaimed"), many(3, "in-progress", "stalled-after-claim"));
  assert.equal(waitingCut.more, true); assert.deepEqual(waitingCut.cut, { waiting: true, claimed: false });
  const claimedCut = await read(many(2, "pending", "unclaimed"), many(OPEN_MAX, "in-progress", "stalled-after-claim"));
  assert.deepEqual(claimedCut.cut, { waiting: false, claimed: true });
  const whole = await read(many(2, "pending", "unclaimed"), many(2, "in-progress", "stalled-after-claim"));
  assert.equal(whole.more, false); assert.deepEqual(whole.cut, { waiting: false, claimed: false });
});

test("the shared stuck read waits longer than a page's own read, so a busy machine's read finishes (cut short, and saying so) instead of failing", async () => {
  const asked = [];
  const r = createLiveReads({ daemon: async (p, timeoutMs) => { asked.push([new URL(p, "http://d").searchParams.get("state"), timeoutMs]); return { status: 200, body: [] }; } });
  await r.stuck();
  assert.deepEqual(asked.sort(), [["in-progress", STUCK_READ_MS], ["pending", STUCK_READ_MS]]);
  assert.ok(STUCK_READ_MS > 15_000, "longer than the host's usual 15 s per read");
  // A page's own reads keep the host's usual limit (no second argument).
  const page = [];
  const p2 = createLiveReads({ daemon: async (p, timeoutMs) => { page.push(timeoutMs); return { status: 200, body: [] }; } });
  await p2.open(); await p2.usual();
  assert.deepEqual(page, [undefined, undefined]);
});

// The bounded read (a busy machine, where one read of 10,000 rows passed the host's 15 s and Calm showed nothing open): a first page under
// the usual wait, then the whole list with longer to finish; a whole read that fails still answers the first page as a partial list.
test("open: a small list is one read; a full first page is followed by the whole list with OPEN_READ_MS; a failed whole read answers the first page as partial", async () => {
  const many = (n) => Array.from({ length: n }, (_, i) => ({ qitemId: `q${i}`, tsCreated: "2026-01-01T09:00:00.000Z", state: "pending" }));
  const reads = [];
  const small = await createLiveReads({ daemon: async (p, ms) => { reads.push([Number(new URL(p, "http://d").searchParams.get("limit")), ms]); return { status: 200, body: many(12) }; } }).open();
  assert.deepEqual(reads, [[OPEN_FIRST, undefined]], "a list shorter than the first page is whole after one read, at the usual wait");
  assert.equal(small.body.more, false);
  reads.length = 0;
  const big = many(OPEN_FIRST + 40);
  const slow = await createLiveReads({ daemon: async (p, ms) => { const n = Number(new URL(p, "http://d").searchParams.get("limit")); reads.push([n, ms]);
    return n === OPEN_FIRST ? { status: 200, body: big.slice(0, n) } : { status: 504, body: null }; } }).open();
  assert.deepEqual(reads, [[OPEN_FIRST, undefined], [OPEN_MAX, OPEN_READ_MS]], "the whole list gets longer to finish");
  assert.equal(slow.status, 200, "red before: the one 10,000-row read failed and the page read nothing");
  assert.equal(slow.body.events.filter((e) => e.type === "queue.created").length, OPEN_FIRST, "the first page is answered");
  assert.equal(slow.body.more, true, "said as not whole, so nothing reads it as everything open");
  const whole = await createLiveReads({ daemon: async (p) => { const n = Number(new URL(p, "http://d").searchParams.get("limit")); return { status: 200, body: big.slice(0, n) }; } }).open();
  assert.equal(whole.body.events.length, big.length); assert.equal(whole.body.more, false);
  // A first page that can't be read is the only failure.
  assert.equal((await createLiveReads({ daemon: async () => ({ status: 504, body: null }) }).open()).status, 502);
});

test("the open snapshot keeps an update for a person (Core's humanIntent) apart from an ask: an FYI, never a need", async () => {
  const { stepOf, applyLog } = await import("../web/live-log.mjs");
  const rows = [{ qitemId: "f", tsCreated: "2026-12-21T09:00:00Z", state: "pending", sourceSession: "maker@ops", destinationSession: "rosa@external", summary: "The menu page is live", humanIntent: "update", tags: [] },
    { qitemId: "a", tsCreated: "2026-12-21T09:01:00Z", state: "pending", sourceSession: "maker@ops", destinationSession: "rosa@external", summary: "Which logo?", humanIntent: "decision", tags: [] }];
  const r = createLiveReads({ daemon: async () => ({ status: 200, body: rows }) });
  const events = (await r.open()).body.events;
  assert.deepEqual(events.map((e) => e.humanIntent), ["update", "decision"], "passed through as Core says it");
  const steps = events.map((e) => stepOf(e, { isPerson: (a) => a.endsWith("@external") }));
  assert.deepEqual(steps.map((s) => [s.k, !!s.fyi]), [["ask", true], ["need", false]]);
  const st = applyLog(steps);
  assert.deepEqual([st.requests.get("f").need, st.requests.get("f").fyi, st.requests.get("a").need], [false, true, true]);
});
