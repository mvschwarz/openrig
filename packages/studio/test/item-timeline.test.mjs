// A ticket runs as a chain of queue rows (lead → plan → impl → verify → pr), and "where is this
// ticket, and what happened to it?" needed one place. The item page's Timeline walks the item's
// chain (chainOfRecord, handedOffFrom) and lists every transition in time order, each linking to its row.
// replyTo is related, never a chain step. Cross-host rows (pulled:/pushed:) name their origin and
// are never fetched as local ids; they and gaps are said where they sit in the chain, with why. Invented records.
import test from "node:test"; import assert from "node:assert/strict";
import { handle } from "../server/places/work.mjs";
import { displaySummary } from "../server/places/lib/items.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import fs from "node:fs";
test.afterEach(() => { _closeStores(); _resetAgents(); });

const A = "qitem-20261125000500-0123456789abcdef", B = "qitem-20261125000600-0123456789abcde0", C = "qitem-20261125000700-0123456789abcde1";
const row = (id, over = {}) => ({ qitemId: id, sourceSession: "workshop-lead@nwx", destinationSession: "workshop-impl@nwx", state: "done", summary: `Ticket step ${id.slice(-2)}`, tags: [], ...over });
const step = (ts, state, actor = "workshop-lead@nwx") => ({ ts, state, actorSession: actor, identityProvenance: "transport:v1", transitionNote: null });

let fetched = [];
// One entry per line of the Timeline: a step names its row and state; a marker names a row with no steps to show.
const seen = (b) => b.timeline.map((e) => e.kind === "step" ? [e.row, e.state] : [e.kind, e.id, e.gap ?? e.via]);
async function item(r, others = {}, trans = {}, query = "") {
  fetched = [];
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work/item/${r.qitemId}${query}` }, {}, { path: `/item/${r.qitemId}`, viewer: { owner: true, entityId: "maya" },
    cfg: { daemon: "http://invented", daemonId: "invented-w39", roots: {} }, json: (_r, _s, b) => { body = b; return true; },
    daemon: async (p) => { const u = new URL(p, "http://fake"); fetched.push(decodeURIComponent(u.pathname));   // decoded: ids go out encoded (pulled%3A...)
      if (u.pathname.endsWith("/transitions")) { const id = decodeURIComponent(u.pathname.slice("/api/queue/".length, -"/transitions".length));
        if (trans[id] === null) return { status: 500, body: null };
        if (trans[id] === "malformed") return { status: 200, body: null }; // a 200 whose body is not a history
        return { status: 200, body: { transitions: trans[id] ?? [] } }; }
      const id = decodeURIComponent(u.pathname.replace("/api/queue/", ""));
      if (id === r.qitemId) return { status: 200, body: r }; if (others[id] === null) return { status: 500, body: null }; if (others[id]) return { status: 200, body: others[id] }; return { status: 404, body: null }; } });
  return body;
}

test("the Timeline walks the item's chain: every transition in time order, each naming its row", async () => {
  const b = await item(row(C, { chainOfRecord: [A, B] }), { [A]: row(A), [B]: row(B) },
    { [A]: [step("2026-11-25T00:00:00Z", "pending")], [B]: [step("2026-11-25T01:00:00Z", "in-progress"), step("2026-11-25T02:00:00Z", "handed-off")], [C]: [step("2026-11-25T03:00:00Z", "done")] });
  assert.equal(b.ok, true, b.why);
  assert.deepEqual(seen(b), [[A, "pending"], [B, "in-progress"], [B, "handed-off"], [C, "done"]], "one entry per transition, in time order");
  assert.deepEqual(b.timeline.map((e) => e.rowLabel), [`Ticket step ${A.slice(-2)}`, `Ticket step ${B.slice(-2)}`, `Ticket step ${B.slice(-2)}`, `Ticket step ${C.slice(-2)}`], "each entry names its row");
  assert.equal(b.timeline[0].by, "workshop-lead@nwx");
  assert.equal(b.timelineBounded, false);
});

test("handedOffFrom joins rows chainOfRecord does not name; replyTo is related, never a chain step", async () => {
  const b = await item(row(C, { handedOffFrom: A, replyTo: B }), { [A]: row(A), [B]: row(B) },
    { [A]: [step("2026-11-25T00:00:00Z", "pending")], [B]: [step("2026-11-25T01:00:00Z", "in-progress")], [C]: [step("2026-11-25T02:00:00Z", "done")] });
  assert.deepEqual(b.timeline.map((e) => e.row), [A, C], "the chain steps");
  assert.deepEqual(b.related.map((x) => x.id), [B], "replyTo is shown as related, not as a chain step");
});

test("cross-host chain rows name their origin: never fetched as local ids, never linked", async () => {
  const pulled = `pulled:entry-e1:${A}`, pushed = `pushed:workshop-2:${B}`;
  const b = await item(row(C, { chainOfRecord: [pulled, pushed] }), { [C]: row(C) }, { [C]: [step("2026-11-25T03:00:00Z", "done")] });
  assert.deepEqual(b.timeline.map((e) => e.kind === "remote" ? [e.via, e.on ?? null, e.entry ?? null, e.id] : [e.row]),
    [["pulled", null, "entry-e1", A], ["pushed", "workshop-2", null, B], [C]], "a pushed row names its host; a pulled row names its entry, never as a host");
  assert.ok(!fetched.some((p) => p.includes("pulled:") || p.includes("pushed:")), "no fetch for a row on another host");
});

test("a lone item has no Timeline: its own History is the whole record", async () => {
  const b = await item(row(C), {}, { [C]: [step("2026-11-25T00:00:00Z", "done")] });
  assert.equal(b.timeline, undefined);
});

test("the timeline is bounded: the 300 most recent, said as such", async () => {
  const ts = (i) => new Date(Date.UTC(2026, 10, 25, 0, 0, i)).toISOString();
  const many = Array.from({ length: 320 }, (_, i) => step(ts(i), "pending"));
  const b = await item(row(C, { chainOfRecord: [A] }), { [A]: row(A) }, { [C]: many.slice(0, 310), [A]: many.slice(310) });
  assert.equal(b.timelineBounded, true);
  assert.equal(b.timeline.length, 300);
  assert.equal(b.timeline[0].at, ts(20), "the 300 most recent, in time order");
});

test("rows of the chain interleave by time: one record, not one line per row", async () => {
  const b = await item(row(C, { chainOfRecord: [A, B] }), { [A]: row(A), [B]: row(B) },
    { [A]: [step("2026-11-25T00:00:00Z", "pending"), step("2026-11-25T02:00:00Z", "done")], [B]: [step("2026-11-25T01:00:00Z", "pending")], [C]: [step("2026-11-25T03:00:00Z", "done")] });
  assert.deepEqual(seen(b), [[A, "pending"], [B, "pending"], [A, "done"], [C, "done"]]);
});

test("a row with no steps to show is said where it sits in the chain, between the steps around it", async () => {
  const b = await item(row(C, { chainOfRecord: [A, `pushed:workshop-2:${B}`, "qitem-20261125000800-0123456789abcde2"] }), { [A]: row(A) },
    { [A]: [step("2026-11-25T00:00:00Z", "pending")], [C]: [step("2026-11-25T03:00:00Z", "done")] });
  assert.deepEqual(seen(b), [[A, "pending"], ["remote", B, "pushed"], ["gap", "qitem-20261125000800-0123456789abcde2", "not-on-host"], [C, "done"]]);
});

test("a chain row that can't be read is said where it sits, and why", async () => {
  const missing = await item(row(C, { chainOfRecord: [A] }), {}, { [C]: [step("2026-11-25T00:00:00Z", "done")] });
  assert.deepEqual(seen(missing), [["gap", A, "not-on-host"], [C, "done"]], "the 404 row is named as not on this host, in chain position");
  const unread = await item(row(C, { chainOfRecord: [A] }), { [A]: row(A) }, { [A]: null, [C]: [step("2026-11-25T00:00:00Z", "done")] });
  assert.deepEqual(seen(unread), [["gap", A, "unread"], [C, "done"]], "a failed read is said as unread, distinct from missing");
  const down = await item(row(C, { chainOfRecord: [A] }), { [A]: null }, { [C]: [step("2026-11-25T00:00:00Z", "done")] });
  assert.deepEqual(seen(down), [["gap", A, "unread"], [C, "done"]], "a row read that fails (not a 404) is unread, never 'not on this host'");
  const own = await item(row(C, { chainOfRecord: [A] }), { [A]: row(A) }, { [A]: [step("2026-11-25T00:00:00Z", "pending")], [C]: null });
  assert.deepEqual(seen(own), [[A, "pending"], ["gap", C, "unread"]], "the opened item was just read here, so its unread history is unread, never 'not on this host'");
});

test("clock times that may not order exactly are said: untimed steps, paired rows, same stamps", async () => {
  const untimed = await item(row(C, { chainOfRecord: [A] }), { [A]: row(A) }, { [A]: [{ state: "pending", actorSession: "workshop-lead@nwx" }], [C]: [step("2026-11-25T00:00:00Z", "done")] });
  assert.equal(untimed.timelineOrderFuzzy, true, "a step with no time");
  const same = await item(row(C, { chainOfRecord: [A] }), { [A]: row(A) }, { [A]: [step("2026-11-25T00:00:00Z", "pending")], [C]: [step("2026-11-25T00:00:00Z", "done")] });
  assert.equal(same.timelineOrderFuzzy, true, "two steps sharing one stamp");
  const exact = await item(row(C, { chainOfRecord: [A] }), { [A]: row(A) }, { [A]: [step("2026-11-25T00:00:00Z", "pending")], [C]: [step("2026-11-25T01:00:00Z", "done")] });
  assert.equal(exact.timelineOrderFuzzy, false, "distinct times, no note");
  const imp = (ts, hostId) => ({ ...step(ts, "pending"), importedFrom: { hostId } });
  const mixed = await item(row(C, { chainOfRecord: [A] }), { [A]: row(A) }, { [A]: [imp("2026-11-25T00:00:00Z", "workshop-2")], [C]: [step("2026-11-25T01:00:00Z", "done")] });
  assert.equal(mixed.timelineOrderFuzzy, true, "history imported from another host's clock, beside this host's");
  const oneClock = await item(row(C, { chainOfRecord: [A] }), { [A]: row(A) }, { [A]: [imp("2026-11-25T00:00:00Z", "workshop-2")], [C]: [imp("2026-11-25T01:00:00Z", "workshop-2")] });
  assert.equal(oneClock.timelineOrderFuzzy, false, "every step from one host's clock keeps its exact order");
  const remote = await item(row(C, { chainOfRecord: [`pulled:entry-e1:${B}`, A] }), { [A]: row(A) }, { [A]: [step("2026-11-25T00:00:00Z", "pending")], [C]: [step("2026-11-25T01:00:00Z", "done")] });
  assert.equal(remote.timelineOrderFuzzy, false, "a row on another host adds no steps, so no clock of its own to doubt");
});

test("a chain longer than 30 rows is trimmed, and the trim is said", async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `qitem-20261125000${1000 + i}-0123456789abcdef`);
  const b = await item(row(C, { chainOfRecord: ids }), {}, { [C]: [step("2026-11-25T03:00:00Z", "done")] });
  assert.equal(b.timelineRowsTrimmed, true, "the trim is said");
  assert.equal(b.timeline.at(-1).row, C, "the item keeps its place at the end of the chain");
});

test("a 200 history body that is null or malformed is a gap, not silence", async () => {
  const b = await item(row(C, { chainOfRecord: [A] }), { [A]: row(A) }, { [A]: "malformed", [C]: [step("2026-11-25T00:00:00Z", "done")] });
  assert.deepEqual(b.timeline.filter((e) => e.kind === "gap").map((e) => [e.id, e.gap]), [[A, "unread"]], "the stretch is said where the row sits");
});

test("contentErasedAt marks the row erased and keeps its surviving steps", async () => {
  const b = await item(row(C, { contentErasedAt: "2026-11-26T00:00:00Z", chainOfRecord: [A] }), { [A]: row(A) },
    { [A]: [step("2026-11-25T00:00:00Z", "pending")], [C]: [step("2026-11-25T03:00:00Z", "done")] });
  assert.deepEqual(b.timeline.filter((e) => e.kind === "gap").map((e) => [e.id, e.gap]), [[C, "erased"]]);
  assert.ok(b.timeline.some((e) => e.kind === "step" && e.row === C), "the surviving state and time records stay");
});

test("an erased item with no chain references still marks its gap", async () => {
  const b = await item(row(C, { contentErasedAt: "2026-11-26T00:00:00Z" }), {}, {});
  assert.deepEqual(b.timeline.map((e) => [e.kind, e.id, e.gap]), [["gap", C, "erased"]], "the section says the content is erased rather than hiding");
});

test("an ancestor whose content was erased is a gap at its place in the chain", async () => {
  const b = await item(row(C, { chainOfRecord: [A] }), { [A]: row(A, { contentErasedAt: "2026-11-26T00:00:00Z" }) }, { [C]: [step("2026-11-25T03:00:00Z", "done")] });
  assert.deepEqual(b.timeline.filter((e) => e.kind === "gap").map((e) => [e.id, e.gap]), [[A, "erased"]]);
});

test("row labels go through the shared displaySummary formatter", async () => {
  const r = row(C, { chainOfRecord: [A], summary: "ping bob@external about the thing" });
  const b = await item(r, { [A]: row(A) }, { [C]: [step("2026-11-25T03:00:00Z", "done")] });
  assert.equal(b.timeline.find((e) => e.kind === "step" && e.row === C)?.rowLabel, displaySummary(r, {}));
});

test("the item draws while an ancestor read stays pending: ?timeline=0 pays no walk", async () => {
  const paths = [];
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work/item/${C}?timeline=0` }, {}, { path: `/item/${C}`, viewer: { owner: true, entityId: "maya" },
    cfg: { daemon: "http://invented", daemonId: "invented-w39", roots: {} }, json: (_r, _s, b) => { body = b; return true; },
    daemon: async (p) => { paths.push(p);
      if (p.includes(encodeURIComponent(A))) return new Promise(() => {}); // the ancestor read never answers
      return { status: 200, body: row(C, { chainOfRecord: [A] }) }; } });
  assert.equal(body.ok, true, "the basic item came back");
  assert.equal(body.timeline, undefined, "the walk was not paid for");
  assert.ok(!paths.some((p) => p.includes(encodeURIComponent(A))), "no ancestor read was even started");
});

test("the page draws the Timeline section: rows linked, origins named, gaps said", () => {
  const src = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("<h2>Timeline</h2>"), "the section is named");
  assert.ok(src.includes("tlLink(e.row, e.rowLabel ?? e.row)"), "each readable row links to it");
  assert.ok(src.includes("html`on ${e.on}`"), "a pushed row names its host, with no link");
  assert.ok(src.includes("html`pulled from another host through entry ${e.entry}`"), "a pulled row names its entry, not as a host");
  assert.ok(src.includes("not on this host: missing, archived or erased"), "a missing row says why");
  assert.ok(src.includes("couldn't be read just now"), "an unread row says why");
  assert.ok(src.includes("Clock times may not give an exact order."), "fuzzy order is said");
  assert.ok(src.includes("recorded links"), "the section says these are recorded links, not verified handoffs");
  assert.ok(src.includes("content erased"), "an erased stretch says why");
  assert.ok(src.includes("Loading…"), "the item opens while the walk is pending");
  assert.ok(src.includes("Related:"), "replyTo is drawn as related");
  assert.ok(src.includes('e.state[0].toUpperCase() + e.state.slice(1).replaceAll("-", " ")'), "a state reads once, capitalised: Done, not Ddone");
});

test("a poll asks without the Timeline: no chain reads, and no Timeline in the answer", async () => {
  const b = await item(row(C, { chainOfRecord: [A, B], replyTo: "qitem-20261125000900-0123456789abcde3" }), { [A]: row(A), [B]: row(B) },
    { [A]: [step("2026-11-25T00:00:00Z", "pending")], [C]: [step("2026-11-25T01:00:00Z", "done")] }, "?timeline=0");
  assert.equal(b.ok, true, b.why);
  assert.equal(b.timeline, undefined, "no Timeline");
  assert.ok(!fetched.some((p) => p.includes(A) || p.includes(B) || p.includes("qitem-20261125000900")), "no read of another row");
  assert.ok(b.history?.length, "the item's own History is still there");
});

test("the item page's poll asks for the item without its Timeline", async () => {
  const { followItem } = await import("../web/places/work/index.mjs");
  const asked = [], ac = new AbortController();
  // followItem unrefs its poll timer, so nothing else holds the event loop open: Node 22's runner would end the file mid-await.
  const hold = setTimeout(() => {}, 10_000);
  await new Promise((done) => followItem(C, { open: true, state: "in-progress", updatedAt: "t1" },
    { api: async (p) => { asked.push(p); done(); return { item: { open: true, state: "in-progress", updatedAt: "t1" } }; } },
    ac.signal, () => {}, { win: { document: { visibilityState: "visible" } }, everyMs: 1, maxMs: 1 })).finally(() => clearTimeout(hold));
  ac.abort();
  assert.equal(asked[0], `/api/places/work/item/${encodeURIComponent(C)}?timeline=0`);
});

test("the Timeline names who acted as History does: only on proven provenance, Core's daemon as OpenRig", async () => {
  const { timelineBy } = await import("../web/places/work/index.mjs");
  const you = { kind: "you", address: "maya@external" };
  assert.equal(timelineBy({ actor: you, provenance: null }), "someone", "an unproven 'you' is never named");
  assert.equal(timelineBy({ actor: you, provenance: "transport:v1" }), "you");
  assert.equal(timelineBy({ actor: { kind: "agent", name: "impl", address: "workshop-impl@nwx" }, provenance: "transport:v1" }), "impl");
  assert.equal(timelineBy({ actor: { kind: "seat", address: "daemon@kernel" }, provenance: "transport:v1" }), "OpenRig", "Core's own daemon");
  const src = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("` by ${timelineBy(e)}`"), "the Timeline draws its 'by' through it");
});

test("an item read from a paired machine says so: its Timeline rows are that machine's, never linked as this one's", async () => {
  let body; const remote = { [C]: row(C, { chainOfRecord: [A], replyTo: B }), [A]: row(A), [B]: row(B) };
  await handle({ method: "GET", url: `http://x/api/places/work/item/${C}` }, {}, { path: `/item/${C}`, viewer: { owner: true, entityId: "maya" },
    cfg: { daemon: "http://invented", daemonId: "invented-w39", roots: {} }, json: (_r, _s, b) => { body = b; return true; },
    daemon: async (p) => { const u = new URL(p, "http://fake");
      if (u.pathname === "/api/hosts") return { status: 200, body: { hosts: [{ id: "workshop-2", name: "Workshop 2", transport: "http", url: "http://w2.invented", status: "reachable" }] } };
      if (u.searchParams.get("host") !== "workshop-2") return { status: 404, body: null };   // home's Core holds none of it
      if (u.pathname.endsWith("/transitions")) return { status: 200, body: { transitions: [step("2026-11-25T00:00:00Z", "done")] } };
      const id = decodeURIComponent(u.pathname.replace("/api/queue/", "")); return remote[id] ? { status: 200, body: remote[id] } : { status: 404, body: null }; } });
  assert.equal(body.ok, true, body.why);
  assert.deepEqual(body.timeline.map((e) => e.row), [A, C], "the chain read from that machine");
  assert.equal(body.timelineOn, "Workshop 2", "the rows' machine is named");
  const src = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("tl.timelineOn ? html`${label}`"), "rows and Related are not linked when they're another machine's");
  assert.ok(src.includes("These items are on ${tl.timelineOn}"), "and that is said");
});

test("the walk follows each row's own references: a workflow chain naming only its last packet still reaches the first", async () => {
  // Workflow packets record only the packet before them (workflow-projector: chainOfRecord: [currentPacketId]).
  const b = await item(row(C, { chainOfRecord: [B] }), { [A]: row(A), [B]: row(B, { chainOfRecord: [A] }) },
    { [A]: [step("2026-11-25T00:00:00Z", "pending")], [B]: [step("2026-11-25T01:00:00Z", "in-progress")], [C]: [step("2026-11-25T02:00:00Z", "done")] });
  assert.deepEqual(seen(b), [[A, "pending"], [B, "in-progress"], [C, "done"]]);
});

test("the walk is bounded and safe: a loop ends, a remote reference ends its branch, 30 rows in all, the nearest kept", async () => {
  const loop = await item(row(C, { chainOfRecord: [B] }), { [A]: row(A, { handedOffFrom: B }), [B]: row(B, { chainOfRecord: [A, `pushed:workshop-2:${A}`] }) },
    { [A]: [step("2026-11-25T00:00:00Z", "pending")], [B]: [step("2026-11-25T01:00:00Z", "in-progress")], [C]: [step("2026-11-25T02:00:00Z", "done")] });
  assert.deepEqual(seen(loop).map((e) => e[0]), [A, "remote", B, C], "each row once, the remote reference said, never read");
  const id = (i) => `qitem-202611250${String(10000 + i)}-0123456789abcdef`;
  const rows = {}; for (let i = 0; i < 40; i++) rows[id(i)] = row(id(i), i ? { chainOfRecord: [id(i - 1)] } : {});
  const long = await item(row(C, { chainOfRecord: [id(39)] }), rows, {});
  assert.equal(long.timelineRowsTrimmed, true, "the trim is said");
  const rowReads = fetched.filter((p) => /^\/api\/queue\/qitem-202611250\d{5}-0123456789abcdef$/.test(p));
  assert.equal(new Set(rowReads).size, 29, "29 rows read besides the item: 30 in all");
  assert.equal(rowReads.length, 29, "each read once");
  assert.ok(fetched.some((p) => p.endsWith(id(39))) && !fetched.some((p) => p.endsWith(id(10))), "the nearest rows are the ones kept");
});
