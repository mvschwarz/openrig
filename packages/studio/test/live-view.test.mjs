// Live (web/places/work/live.mjs): the feed from one log. Worth a look is at most three lines, waiting on you first; stuck is Core's
// judgement (Work's own rule), the medians only add "usually N min", and quiet is judged against an agent's own history.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";
import { worthALook, sentence, nameOf, feedNames, dur, liveMain } from "../web/places/work/live.mjs";
import { stepOf, applyLog } from "../web/live-log.mjs";

const MIN = 60_000, NOW = Date.parse("2026-12-20T09:00:00Z");
const req = (o) => ({ id: "q", title: "Draft", from: "lead@ops", to: "maker@ops", st: "wait", need: false, since: NOW - 30 * MIN, backs: 0, ...o });
const usual = { agents: [{ agent: "maker@ops", pickupMs: 5 * MIN, pickupN: 9, finishMs: 20 * MIN, finishN: 9 }], teams: [{ team: "ops", perHour: Array(24).fill(10) }] };

test("Worth a look says what Core judges stuck, in Work's words for it, with the usual only as 'usually N min'; Live never judges it itself", () => {
  const requests = new Map([["c", req({ id: "c", st: "claim", since: NOW - 200 * MIN, title: "Menu page" })], ["w", req({ id: "w", since: NOW - 300 * MIN, title: "Photos" })],
    ["x", req({ id: "x", st: "claim", since: NOW - 600 * MIN, title: "Hours" })]]);
  // Core (stuckOf over its pickup and backstop): c's claim stalled 3 h ago, w unclaimed past its backstop; x Core doesn't call stuck.
  const stuck = new Map([["c", { kind: "stalled", since: new Date(NOW - 180 * MIN).toISOString() }], ["w", { kind: "unclaimed", since: new Date(NOW - 300 * MIN).toISOString() }]]);
  const look = worthALook({ requests }, NOW, usual, [], { stuck }), text = look.map((l) => toHtml(l.text));
  assert.deepEqual(look.filter((l) => l.id).map((l) => l.id), ["c", "w"], "only what Core judges stuck; a long claim Core doesn't call stuck is not a warning");
  assert.match(text[0], /maker has gone quiet on “Menu page”: claimed 3 h ago, no sign of work since, usually done in 20 min\./);
  assert.match(text[1], /“Photos” has waited 5 h for maker; nobody has picked it up, usually picked up in 5 min\./);
  assert.deepEqual(worthALook({ requests }, NOW, null, [], { stuck }).map((l) => toHtml(l.text).includes("usually")), [false, false], "no history: no 'usually'");
  assert.ok(!worthALook({ requests }, NOW, { ...usual, truncated: true }, [], { stuck }).some((l) => toHtml(l.text).includes("usually")), "a usual cut short: no 'usually'");
  assert.deepEqual(worthALook({ requests }, NOW, usual, [], { stuck: null }).filter((l) => l.id), [], "Core's judgement not known: nothing is called stuck");
});

test("no 'quieter than usual' line for an agent: an agent whose work is parked on others is rightly quiet, and Core judges a stalled claim", () => {
  const u = { agents: [{ agent: "maker@ops", pickupMs: null, pickupN: 0, finishMs: null, finishN: 0, perHour: Array(24).fill(9) }], teams: [] };
  const parked = new Map([["a", req({ id: "a", st: "claim", hold: true })], ["b", req({ id: "b" })]]);
  assert.deepEqual(worthALook({ requests: parked }, NOW, u, []), [], "maker's open work, no steps this hour: no line of Live's own");
});

test("a team is the rig, with its location for a seat on another machine, the same reading as the usual's: two machines' same-named rigs aren't merged", async () => {
  const { addressParts, teamWords } = await import("../web/live-log.mjs");
  assert.deepEqual(addressParts("qa-1@website@mac-mini"), { seat: "qa-1", team: "website@mac-mini", rig: "website", location: "mac-mini" });
  assert.deepEqual(addressParts("qa-1@website"), { seat: "qa-1", team: "website", rig: "website", location: "" });
  assert.equal(addressParts("rosa@external").team, ""); assert.equal(addressParts("person:p1").team, "");
  assert.equal(teamWords("website@mac-mini"), "the website team on mac-mini"); assert.equal(teamWords("website"), "the website team");
  const u = { agents: [], teams: [{ team: "website@mac-mini", perHour: Array(24).fill(10) }, { team: "website@vps-2", perHour: Array(24).fill(10) }] };
  const busy = Array.from({ length: 8 }, (_, i) => ({ k: "claim", id: `z${i}`, t: NOW - 5 * MIN, to: "qa-1@website@mac-mini" }));
  const look = worthALook({ requests: new Map() }, NOW, u, busy);
  assert.deepEqual(look.map((l) => l.team), ["website@vps-2"], "the busy machine's team isn't quiet; the other machine's same-named rig is");
  assert.match(toHtml(look[0].text), /The website team on vps-2 is quieter than usual/);
});

test("Studio reads every address in the shared team table as the daemon does (daemon/test/fixtures/live-team-parity.json)", async () => {
  const { addressParts } = await import("../web/live-log.mjs");
  const { readFileSync } = await import("node:fs");
  const table = JSON.parse(readFileSync(new URL("../../daemon/test/fixtures/live-team-parity.json", import.meta.url), "utf8"));
  for (const [address, team] of table.cases) assert.equal(addressParts(address).team, team, address);
});

test("a team quieter than usual only when the last hour was read whole: incomplete history is not zero steps", () => {
  assert.ok(worthALook({ requests: new Map() }, NOW, usual, [], { whole: true }).some((l) => l.team === "ops"), "read whole, no steps against 10 usual: quieter");
  assert.deepEqual(worthALook({ requests: new Map() }, NOW, usual, [], { whole: false }), [], "the last hour not read whole: nothing is called quiet");
});

test("Worth a look: waiting on you first, at most three lines; a team quieter than usual at this hour, only while live and from a whole usual", () => {
  const requests = new Map([["a", req({ id: "a", need: true, from: "maker@ops", to: "rosa@external" })], ["b", req({ id: "b", backs: 3 })],
    ["c", req({ id: "c", st: "claim", since: NOW - 90 * MIN })], ["d", req({ id: "d" })]]);
  const look = worthALook({ requests }, NOW, usual, []);
  assert.equal(look.length, 3); assert.equal(look[0].id, "a"); assert.equal(look[0].you, true);
  assert.match(toHtml(look[1].text), /back and forth 3 times/);
  assert.ok(!look.some((l) => l.id === "c"), "a long claim isn't called quiet or late without Core's judgement");
  assert.ok(worthALook({ requests: new Map() }, NOW, usual, []).some((l) => l.team === "ops"), "no steps in the hour against 10 usual");
  assert.deepEqual(worthALook({ requests: new Map() }, NOW, null, []), [], "no history: nothing to call quiet");
  assert.deepEqual(worthALook({ requests: new Map() }, NOW, usual, [], { live: false }), [], "stream down or paused: nothing new arrives, so nothing is quiet");
  assert.deepEqual(worthALook({ requests: new Map() }, NOW, { ...usual, truncated: true }, []), [], "a usual cut short at its cap is not enough to say");
});

test("words: an agent by its name, a person as you; the feed's sentences", () => {
  assert.equal(nameOf("maker-1@ops@mac"), "maker-1"); assert.equal(nameOf("rosa@external"), "you");
  assert.equal(dur(0), "just now"); assert.equal(dur(75 * MIN), "1 h 15 min");
  assert.match(toHtml(sentence({ k: "ask", from: "lead@ops", to: "maker@ops" }, { title: "Draft" }).text), /<b>lead<\/b> asked <b>maker<\/b>: “Draft”\./);
  assert.equal(sentence({ k: "done", how: "done", by: "maker@ops" }, { title: "Draft" }).cls, "done");
  // Beside its own title, a request's sentence doesn't say it again.
  const own = (/** @type {any} */ s) => toHtml(sentence(s, { title: "Draft", to: "maker@ops" }, true).text).replace(/<[^>]*>/g, "");
  assert.deepEqual([{ k: "ask", from: "lead@ops", to: "maker@ops" }, { k: "claim", to: "maker@ops" }, { k: "back" }].map(own), ["lead asked maker.", "maker claimed it.", "It went back to waiting for maker."]);
});

test("the feed's words: OpenRig's own sender reads OpenRig, a person's address in a title reads as the person, an FYI is told", () => {
  const text = (/** @type {any} */ l) => toHtml(l.text).replace(/<[^>]*>/g, "");
  assert.equal(nameOf("daemon@kernel"), "OpenRig");
  assert.equal(feedNames([[{ from: "daemon@kernel", to: "queue-worker@kernel" }, null]])("daemon@kernel"), "OpenRig");
  assert.equal(text(sentence({ k: "ask", from: "daemon@kernel", to: "maker@ops" }, { title: "Check the backups" })), "OpenRig asked maker: “Check the backups”.");
  // Core's answer row titles the person by address ("<address> answered: …"); the feed names them as it names people.
  assert.equal(text(sentence({ k: "done", how: "done", by: "maker@ops" }, { title: "owner@external answered: Which logo?" })), "maker finished “You answered: Which logo?”.");
  assert.equal(text(sentence({ k: "ask", from: "lead@ops", to: "maker@ops" }, { title: "Ask owner@external about the logo" })), "lead asked maker: “Ask you about the logo”.");
  assert.equal(text(sentence({ k: "ask", from: "lead@ops", to: "maker@ops" }, { title: "Mail bob@external.example" })), "lead asked maker: “Mail bob@external.example”.", "an e-mail address stays");
  // An update for a person is told, never asked and never a need.
  assert.equal(text(sentence({ k: "ask", fyi: true, from: "maker@ops", to: "rosa@external" }, { title: "The menu page is live" })), "maker let you know: “The menu page is live”.");
  const fyi = stepOf({ type: "queue.created", seq: 1, qitemId: "f", createdAt: "2026-12-20T08:00:00Z", sourceSession: "maker@ops", destinationSession: "rosa@external", summary: "Live", humanIntent: "update" }, { isPerson: (a) => a.endsWith("@external") });
  assert.deepEqual([fyi.k, fyi.fyi], ["ask", true]);
  const requests = new Map([["f", req({ id: "f", to: "rosa@external", need: false, fyi: true })]]);
  assert.deepEqual(worthALook({ requests }, NOW, null, []), [], "an FYI is never 'needs you'");
});

test("Core's stream intake row (its bookkeeping for the Queue worker) never reaches the feed", () => {
  const id = "qitem-stream-intake-0123456789abcdef", isPerson = (/** @type {string} */ a) => a.endsWith("@external");
  assert.equal(stepOf({ type: "queue.created", seq: 1, qitemId: id, createdAt: "2026-12-20T08:00:00Z", sourceSession: "daemon@kernel", destinationSession: "queue-worker@kernel",
    summary: "1 new stream observation(s) from owner@external", project: null, mission: null, slice: null }, { isPerson }), null);
  assert.equal(stepOf({ type: "queue.claimed", seq: 2, qitemId: id, createdAt: "2026-12-20T08:01:00Z", destinationSession: "queue-worker@kernel" }, { isPerson }), null);
  assert.ok(stepOf({ type: "queue.created", seq: 3, qitemId: "qitem-stream-intake-not-hex", createdAt: "2026-12-20T08:00:00Z", sourceSession: "lead@ops", destinationSession: "maker@ops" }, { isPerson }), "only Core's own id");
});

test("the page: the opening log is the open requests plus the window's events; the feed marks where you left off; no board yet", async () => {
  const open = [{ type: "queue.created", qitemId: "q1", createdAt: "2026-12-20T07:00:00.000Z", sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "Old draft", mission: "launch" }];
  const page = [{ seq: 41, type: "queue.created", qitemId: "q2", createdAt: "2026-12-20 08:40:00", sourceSession: "lead@ops", destinationSession: "rosa@external", summary: "Which logo?", mission: "launch" },
    { seq: 42, type: "queue.claimed", qitemId: "q1", createdAt: "2026-12-20 08:50:00", destinationSession: "maker@ops" }];
  const calls = [];
  const api = async (p, init) => { calls.push([p, init?.method ?? "GET"]); return p === "/api/live/open" ? { events: open, viewer: { known: true, address: "rosa@external", name: "Rosa" }, people: { "rosa@external": "Rosa" } } : p === "/api/live/seen" ? { seq: 41 } : p === "/api/live/usual" ? usual : p.startsWith("/api/live/page") ? { events: page, next: 42, more: false } : null; };
  const ctx = { api, href: (t) => (t.item ? `/work/item/${t.item}` : `/work/view/${t.work?.view ?? ""}`) };
  {
    const el = fakeEl({}), ac = new AbortController();
    await liveMain(el, ctx, ac.signal, { win: {}, now: () => NOW });
    const h = el.innerHTML;
    assert.match(h, /<h1>Live<\/h1>/); assert.match(h, /2 open · 1 waiting on you/);
    assert.match(h, /needs you/, "Worth a look leads with what's waiting on you");
    assert.match(h, /Since you last looked/); assert.match(h, /claimed/); assert.doesNotMatch(h, /lv-card|Board/, "no board until its shape is settled");
    ac.abort();
  }
  assert.ok(calls.some(([p]) => p.startsWith("/api/live/page?since=")), "the window is read from a time");
  assert.ok(calls.some(([p, m]) => p === "/api/live/seen" && m === "PUT"), "leaving keeps where you left off");
  assert.deepEqual(applyLog([stepOf(open[0])].filter(Boolean)).requests.get("q1").st, "wait");
});

test("the page: an open FYI isn't counted as open or as waiting on you", async () => {
  const open = [{ type: "queue.created", qitemId: "f1", createdAt: "2026-12-20T08:00:00.000Z", sourceSession: "maker@ops", destinationSession: "rosa@external", summary: "The menu page is live", humanIntent: "update" },
    { type: "queue.created", qitemId: "q1", createdAt: "2026-12-20T08:10:00.000Z", sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "Draft" }];
  // Rosa is looking: the FYI to her is told to "you", and isn't counted.
  const api = async (p) => (p === "/api/live/open" ? { events: open, viewer: { known: true, address: "rosa@external" }, people: { "rosa@external": "Rosa" } } : p === "/api/live/seen" ? { seq: 0 } : p.startsWith("/api/live/page") ? { events: [], next: 0, more: false } : null);
  const el = fakeEl({}), ac = new AbortController();
  try {
    await liveMain(el, { api, href: (t) => (t.item ? `/work/item/${t.item}` : "/work") }, ac.signal, { win: {}, now: () => NOW });
    const h = el.innerHTML;
    assert.match(h, /1 open</); assert.doesNotMatch(h, /waiting on|needs you/);
    assert.match(h.replace(/<[^>]*>/g, ""), /maker let you know: “The menu page is live”\./);
  } finally { ac.abort(); }
});

// "Waiting on you" is the person looking. Another person's request stays team work, named; with no viewer
// known, nobody is "you".
test("waiting on you is the viewer's own: another person's request reads by name at team weight, and with no viewer known nobody is you", async () => {
  const { liveWho, waitingCount, feedNames } = await import("../web/places/work/live.mjs");
  const requests = new Map([
    ["a", req({ id: "a", need: true, from: "maker@ops", to: "rosa@external", title: "Which logo?" })],
    ["b", req({ id: "b", need: true, from: "lead@ops", to: "maya@external", title: "Pick a date" })],
    ["c", req({ id: "c" })],
  ]);
  const people = { "rosa@external": "Rosa", "maya@external": "Maya" };
  const text = (l) => toHtml(l.text).replace(/<[^>]*>/g, "");
  // Rosa looking: her own is waiting on her, boosted; Maya's is named and below the boost.
  const rosa = liveWho({ known: true, address: "rosa@external" }, people);
  const asRosa = worthALook({ requests }, NOW, null, [], { who: rosa });
  assert.equal(asRosa[0].id, "a"); assert.equal(asRosa[0].you, true); assert.match(text(asRosa[0]), /^maker needs you: “Which logo\?” · /);
  const maya = asRosa.find((l) => l.id === "b");
  assert.ok(maya && !maya.you, "Maya's request still shows: shared team work"); assert.equal(maya.answer, true, "and any teammate can answer it"); assert.match(text(maya), /^lead needs Maya: “Pick a date” · /);
  assert.deepEqual(waitingCount(requests, rosa), { open: 3, n: 1, words: "waiting on you" });
  // Maya looking at the same requests: the other way round, the same items.
  const asMaya = worthALook({ requests }, NOW, null, [], { who: liveWho({ known: true, address: "maya@external" }, people) });
  assert.equal(asMaya[0].id, "b"); assert.match(text(asMaya.find((l) => l.id === "a")), /^maker needs Rosa: /);
  assert.deepEqual(asMaya.map((l) => l.id).sort(), asRosa.map((l) => l.id).sort(), "the same items for both: ranking, never a filter");
  // No viewer known: nobody is "you", no boost, the neutral count.
  const nobody = liveWho({ known: false }, people);
  assert.ok(!worthALook({ requests }, NOW, null, [], { who: nobody }).some((l) => l.you));
  assert.deepEqual(waitingCount(requests, nobody), { open: 3, n: 2, words: "waiting on a person" });
  assert.equal(liveWho({ known: false }).person("someone@external"), "a person");
  // A machine with no one registered: its one person is every person request's.
  assert.deepEqual(waitingCount(requests, liveWho({ known: true, everyone: true })), { open: 3, n: 2, words: "waiting on you" });
  // The feed: the request to Maya says so; whoever answered is named, "You" only for the viewer.
  const nm = feedNames([], rosa);
  assert.match(toHtml(sentence({ k: "need", from: "lead@ops", to: "maya@external" }, { title: "Pick a date" }, false, nm).text).replace(/<[^>]*>/g, ""), /^lead needs Maya: /);
  assert.match(toHtml(sentence({ k: "answer", by: "maya@external" }, { title: "Pick a date" }, false, nm).text).replace(/<[^>]*>/g, ""), /^Maya answered /);
  assert.match(toHtml(sentence({ k: "answer", by: "rosa@external" }, { title: "Which logo?" }, false, nm).text).replace(/<[^>]*>/g, ""), /^You answered /);
});

test("the page without a viewer says waiting on a person, never you", async () => {
  const open = [{ type: "queue.created", qitemId: "q2", createdAt: "2026-12-20T08:40:00.000Z", sourceSession: "lead@ops", destinationSession: "rosa@external", summary: "Which logo?" }];
  const api = async (p) => (p === "/api/live/open" ? { events: open, viewer: { known: false }, people: {} } : p === "/api/live/seen" ? { seq: 0 } : p === "/api/live/usual" ? usual : p.startsWith("/api/live/page") ? { events: [], next: null } : null);
  const el = fakeEl({}), ac = new AbortController();
  try {
    await liveMain(el, { api, href: () => "/" }, ac.signal, { win: {}, now: () => NOW });
    assert.match(el.innerHTML, /1 open · 1 waiting on a person/); assert.doesNotMatch(el.innerHTML, /needs you/);
  } finally { ac.abort(); }
});

// A TUI or terminal answer is recorded as Core's unattributed person (human@host): never "human answered", and "you" only where this
// machine has no one registered.
test("an answer typed at the terminal: someone at the terminal, or you on a machine with no one registered", async () => {
  const { liveWho, feedNames } = await import("../web/places/work/live.mjs");
  const say = (who, by) => toHtml(sentence({ k: "answer", by }, { title: "Pick a date" }, false, feedNames([[{ from: "lead@ops" }, null]], who)).text).replace(/<[^>]*>/g, "");
  const people = { "rosa@external": "Rosa", "maya@external": "Maya" };
  assert.match(say(liveWho({ known: true, address: "rosa@external" }, people), "human@host"), /^Someone at the terminal answered /);
  assert.match(say(liveWho({ known: false }, people), "human-sam@kernel"), /^Someone at the terminal answered /);
  assert.match(say(liveWho({ known: true, everyone: true }, {}), "human@host"), /^You answered /);
  assert.match(say(null, "human@host"), /^You answered /, "no viewer read at all: the old single-person words");
  assert.match(say(liveWho({ known: true, address: "rosa@external" }, people), "human@ops"), /^Human answered /, "an agent named human is still an agent");
  // The name that opens a sentence: a person's words take a capital, an agent's name keeps its case.
  const line = (s, who) => toHtml(sentence(s, { title: "Pick a date", to: "rosa@external" }, false, feedNames([[s, null]], who)).text).replace(/<[^>]*>/g, "");
  const rosa = liveWho({ known: true, address: "rosa@external" }, people);
  assert.match(line({ k: "done", how: "done", by: "human@host" }, rosa), /^Someone at the terminal finished /);
  assert.match(line({ k: "ask", from: "human@host", to: "lead@ops" }, rosa), /^Someone at the terminal asked lead: /);
  assert.match(line({ k: "ask", from: "rosa@external", to: "lead@ops" }, rosa), /^You asked lead: /);
  assert.match(line({ k: "claim", to: "dev-build@ops" }, rosa), /^dev-build claimed /);
});

test("an answer whose step doesn't say who answered reads a neutral Answered, never You", async () => {
  const { liveWho, feedNames } = await import("../web/places/work/live.mjs");
  const text = (s, nm) => toHtml(sentence(s, { title: "Pick a date" }, false, nm).text).replace(/<[^>]*>/g, "");
  for (const nm of [feedNames([], liveWho({ known: true, address: "rosa@external" }, { "rosa@external": "Rosa" })), feedNames([], liveWho({ known: false })), nameOf])
    assert.equal(text({ k: "answer" }, nm), "Answered “Pick a date”.", "no by: nobody is credited");
  assert.match(text({ k: "answer", by: "rosa@external" }, feedNames([], liveWho({ known: true, address: "rosa@external" }))), /^You answered /, "the viewer's own still says You");
});

test("Work's Live levels drop the last viewer when a later open read fails, so a switch to another person never keeps the first one's 'you'", async () => {
  const { heard, viewerNow } = await import("../web/places/work/live-work.mjs");
  heard({ events: [], viewer: { known: true, address: "rosa@external" }, people: { "rosa@external": "Rosa" } });
  assert.equal(viewerNow().person("rosa@external"), "you");
  heard(null);   // the next view's read failed
  assert.equal(viewerNow().known, false); assert.equal(viewerNow().person("rosa@external"), "a person");
});

test("a request to the person at the terminal (human@host) is a person's request: waiting on you where no one is registered, named otherwise", async () => {
  const open = [{ type: "queue.created", qitemId: "q9", createdAt: "2026-12-20T08:40:00.000Z", sourceSession: "lead@ops", destinationSession: "human@host", summary: "Approve the plan" }];
  const page = async (viewer) => {
    const api = async (p) => (p === "/api/live/open" ? { events: open, viewer, people: {} } : p === "/api/live/seen" ? { seq: 0 } : p === "/api/live/usual" ? usual : p.startsWith("/api/live/page") ? { events: [], next: null } : null);
    const el = fakeEl({}), ac = new AbortController();
    try { await liveMain(el, { api, href: () => "/" }, ac.signal, { win: {}, now: () => NOW }); return el.innerHTML; } finally { ac.abort(); }
  };
  const alone = await page({ known: true, everyone: true });
  assert.match(alone, /1 open · 1 waiting on you/); assert.match(alone, /needs you/);
  const others = await page({ known: true, address: "rosa@external" });
  assert.match(others, /1 open/); assert.doesNotMatch(others, /waiting on you/); assert.match(others, /needs someone at the terminal/);
});

test("a request rerouted from a person to an agent is no longer waiting on a person, and back again", async () => {
  const page = async (events) => {
    const api = async (p) => (p === "/api/live/open" ? { events, viewer: { known: false }, people: {} } : p === "/api/live/seen" ? { seq: 0 } : p === "/api/live/usual" ? usual : p.startsWith("/api/live/page") ? { events: [], next: null } : null);
    const el = fakeEl({}), ac = new AbortController();
    try { await liveMain(el, { api, href: () => "/" }, ac.signal, { win: {}, now: () => NOW }); return el.innerHTML; } finally { ac.abort(); }
  };
  const asked = (to) => ({ type: "queue.created", qitemId: "q7", seq: 1, createdAt: "2026-12-20T08:40:00.000Z", sourceSession: "lead@ops", destinationSession: to, summary: "Approve the plan" });
  const moved = (from, to, seq) => ({ type: "qitem.fallback_routed", qitemId: "q7", seq, createdAt: "2026-12-20T08:45:00.000Z", originalDestination: from, rerouteDestination: to });
  for (const person of ["human@host", "rosa@external"]) {
    const toAgent = await page([asked(person), moved(person, "maker@ops", 2)]);
    assert.match(toAgent, /1 open/, person); assert.doesNotMatch(toAgent, /waiting on a person/, `${person} rerouted to an agent`);
    const back = await page([asked("maker@ops"), moved("maker@ops", person, 2)]);
    assert.match(back, /1 waiting on a person/, `rerouted to ${person}`);
  }
});

test("an update rerouted to another person stays an FYI, and rerouted to an agent is open work: Live recomputes both from its intent", async () => {
  const page = async (events) => {
    const api = async (p) => (p === "/api/live/open" ? { events, viewer: { known: true, address: "maya@external" }, people: { "rosa@external": "Rosa", "maya@external": "Maya" } } : p === "/api/live/seen" ? { seq: 0 } : p === "/api/live/usual" ? usual : p.startsWith("/api/live/page") ? { events: [], next: null } : null);
    const el = fakeEl({}), ac = new AbortController();
    try { await liveMain(el, { api, href: () => "/" }, ac.signal, { win: {}, now: () => NOW }); return el.innerHTML; } finally { ac.abort(); }
  };
  const told = (to) => ({ type: "queue.created", qitemId: "u7", seq: 1, createdAt: "2026-12-20T08:40:00.000Z", sourceSession: "maker@ops", destinationSession: to, summary: "The menu page is live", humanIntent: "update" });
  const moved = (from, to) => ({ type: "qitem.fallback_routed", qitemId: "u7", seq: 2, createdAt: "2026-12-20T08:45:00.000Z", originalDestination: from, rerouteDestination: to });
  const toPerson = await page([told("rosa@external"), moved("rosa@external", "maya@external")]);
  assert.doesNotMatch(toPerson, /needs you|waiting on you/, "still something to read, not a need"); assert.match(toPerson, /0 open|>Live</);
  assert.doesNotMatch(toPerson, /1 open/, "an FYI isn't open work");
  const toAgent = await page([told("rosa@external"), moved("rosa@external", "lead@ops")]);
  assert.match(toAgent, /1 open/, "rerouted to an agent, it's that agent's open work");
  const back = await page([told("lead@ops"), moved("lead@ops", "maya@external")]);
  assert.doesNotMatch(back, /1 open|needs you/, "an update rerouted to a person is an FYI again");
});
