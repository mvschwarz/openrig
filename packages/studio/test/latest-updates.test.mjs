// "Which one had the latest update": the time words,
// Work lists newest first with "Last updated", Home's "Latest" (its own bounded read, never an unfiltered list). Invented records.
import test from "node:test"; import assert from "node:assert/strict";
import { lastUpdated, byNewest, NOT_RECORDED } from "../web/shell/times.mjs";
import { table as tableTpl } from "../web/places/work/view.mjs";
// These Work helpers return lit-html templates; the tests read the HTML they draw as text.
const table = (...a) => toHtml(tableTpl(...a));
import { latest as latestTpl } from "../web/places/work/latest.mjs";
import { toHtml as tplText } from "./browser/tpl-string.mjs";
const latestHtml = (...a) => tplText(latestTpl(...a));   // Latest (on Work since the Press) returns a template
import { handle, LATEST_READ } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { toHtml } from "./browser/tpl-string.mjs";   // The one template-to-string helper
test.afterEach(() => { _closeStores(); _resetAgents(); });

const TZ = "America/Los_Angeles", NOW = Date.parse("2026-11-20T12:21:00-08:00");
test("the time words: relative within the day, then Yesterday with the time, then the date; the full time with its zone on hover", () => {
  const at = (s) => lastUpdated(s, NOW, TZ);
  assert.equal(at("2026-11-20T12:20:40-08:00").text, "just now");
  assert.equal(at("2026-11-20T12:17:00-08:00").text, "4 min ago");
  assert.equal(at("2026-11-20T09:05:00-08:00").text, "3 h ago");
  assert.equal(at("2026-11-20T00:10:00-08:00").text, "12 h ago", "still today in the viewer's zone");
  assert.equal(at("2026-11-19T21:12:00-08:00").text, "Yesterday 9:12 PM");
  assert.equal(at("2026-11-18T08:00:00-08:00").text, "Nov 18");
  assert.equal(at("2025-11-18T08:00:00-08:00").text, "Nov 18, 2025", "another year says it");
  assert.equal(at("2026-11-20T04:21:00-08:00").full, "Fri, Nov 20, 4:21 AM PST");
  assert.equal(at("2025-11-18T08:00:00-08:00").full, "Tue, Nov 18, 2025, 8:00 AM PST", "another year: with the year");
  for (const bad of [null, undefined, "", "not a time"]) assert.deepEqual(lastUpdated(bad, NOW, TZ), { text: NOT_RECORDED, full: "" }, "never a guessed time");
  assert.deepEqual(["2026-11-18T00:00:00Z", null, "2026-11-20T00:00:00Z", "2026-11-19T00:00:00Z"].sort(byNewest), ["2026-11-20T00:00:00Z", "2026-11-19T00:00:00Z", "2026-11-18T00:00:00Z", null]);
});

const ctx = { href: (t) => "/x" + encodeURIComponent(JSON.stringify(t)) };
const it = (id, updatedAt, over = {}) => ({ id, title: `Item ${id}`, state: "in-progress", stateWords: "In progress", open: true, assignee: { kind: "agent", name: "workshop-build", address: "workshop-build@nwx" }, updatedAt, ...over });
test("every Work list is newest first, says so, and calls the column 'Last updated'; a time that isn't recorded sorts last and says so", () => {
  const h = table([it("a", "2026-11-18T10:00:00Z"), it("b", null), it("c", "2026-11-20T10:00:00Z"), it("d", "2026-11-19T10:00:00Z")], ctx);
  const order = [...h.matchAll(/data-item="(\w)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["c", "d", "a", "b"]);
  assert.match(h, /<th class="hide-p">Last updated<\/th>/); assert.ok(!/>Updated</.test(h));
  assert.match(h, /<p class="sub wk-order"[^>]*>Newest first · <button class="or-link" type="button" data-wk-order>Oldest first<\/button><\/p>/);
  assert.match(h, /<span data-untimed>Not recorded<\/span>/, "the untimed row says it, never a guess");
  assert.match(h, /<span class="sub show-p" title="[^"]+">Last updated [^<]+<\/span>/, "on a phone the time sits under the title");
  assert.ok(!table([it("a", "2026-11-18T10:00:00Z")], ctx).includes("wk-order"), "one row: no order line");
});

// Home's Latest draws through the template layer; its lines are checked in a browser: test/browser/home.html (harness.run()).

const id = (n) => `qitem-202611201${n}0000-${String(n).repeat(16)}`;
const row = (n, ts, over = {}) => ({ qitemId: id(n), summary: `Thing ${n}`, state: "in-progress", destinationSession: "workshop-build@nwx", sourceSession: "owner@nwx", tags: [], ...(ts ? { tsUpdated: ts } : {}), ...over });
async function latest(lists) {
  let body, status; const asked = [];
  await handle({ method: "GET", url: "http://x/api/places/work/latest" }, {}, { path: "/latest", viewer: { owner: true, entityId: "maya" }, cfg: { daemon: "http://invented", roots: {} },
    json: (_r, s, b) => { status = s; body = b; return true; },
    daemon: async (p) => { const u = new URL(p, "http://fake");
      if (u.pathname === "/api/queue/list") { asked.push(Object.fromEntries(u.searchParams)); const r = lists(u.searchParams); return r ? { status: 200, body: r } : { status: 503, body: null }; }
      if (/\/transitions$/.test(u.pathname)) return { status: 200, body: [{ state: "done", actorSession: "workshop-review@nwx", transitionId: 1 }] };
      return { status: 404, body: null }; } });
  return { status, body, asked };
}
test("the server's latest: open and ended items merged, newest first, five at most; never an unfiltered or a full read", async () => {
  const open = [row(1, "2026-11-20T10:00:00Z"), row(2, "2026-11-20T09:00:00Z"), row(3, null)];
  const ended = [row(4, "2026-11-20T10:30:00Z", { state: "done" }), row(5, "2026-11-20T08:00:00Z", { state: "handed-off", handedOffTo: "workshop-review@nwx" }), row(6, "2026-11-19T08:00:00Z", { state: "canceled" })];
  const { status, body, asked } = await latest((q) => (q.get("activeOnly") === "1" ? open : q.get("state") ? ended : null));
  assert.equal(status, 200); assert.equal(body.ok, true);
  assert.deepEqual(body.items.map((i) => i.title), ["Thing 4", "Thing 1", "Thing 2", "Thing 5", "Thing 6"], "newest first; the untimed one didn't make the five");
  const lists = asked.filter((q) => q.sort);
  assert.equal(lists.length, 2); for (const q of lists) { assert.equal(q.limit, String(LATEST_READ)); assert.equal(q.sort, "updated"); assert.ok(q.activeOnly === "1" || q.state, "never unfiltered"); }
  assert.ok(lists.some((q) => /done/.test(q.state ?? "") && /handed-off/.test(q.state ?? "")), "ended = every closed state");
  assert.equal(body.partial, undefined);
  const one = await latest((q) => (q.get("activeOnly") === "1" ? open : null));
  assert.equal(one.status, 200); assert.equal(one.body.partial, true, "one read failed: say the list may be missing an item");
  const none = await latest(() => null);
  assert.equal(none.status, 503); assert.match(none.body.why, /couldn't be read/);
});

test("Latest leaves out OpenRig's own housekeeping, and still shows five", async () => {
  const open = [row(1, "2026-11-20T10:05:00Z", { summary: "Stuck sweep: unclaimed-backlog on workshop-review@nwx (3 rows)", tags: ["stuck-sweep-finding", "stuck-sweep:unclaimed-backlog:workshop-review@nwx"] }),
    row(2, "2026-11-20T10:04:00Z", { summary: "Wake escalation: 1 baton(s) stuck — no answer", tags: ["wake-escalation", "wake-escalation:workshop-review@nwx"] }),
    row(3, "2026-11-20T10:03:00Z"), row(4, "2026-11-20T10:02:00Z")];
  // A row merely from daemon@kernel is work (Core files network requests, stream intake and gateway deliveries so).
  const ended = [row(5, "2026-11-20T10:06:00Z", { state: "done", sourceSession: "daemon@kernel" }),
    { ...row(6, "2026-11-20T10:01:00Z", { state: "done" }), qitemId: "qitem-recovery-0f3a9b2c41d5e6f7" },
    row(7, "2026-11-20T10:00:00Z", { state: "done" }), row(8, "2026-11-20T09:00:00Z", { state: "done" }), row(9, "2026-11-20T08:00:00Z", { state: "done" })];
  const { body } = await latest((q) => (q.get("activeOnly") === "1" ? open : q.get("state") ? ended : null));
  assert.deepEqual(body.items.map((i) => i.title), ["Thing 5", "Thing 3", "Thing 4", "Thing 7", "Thing 8"], "five, none of them OpenRig's");
});

test("Latest (and Home's Today) leaves out Core's bookkeeping too: a team notice doesn't take one of the five places, by its marker, never its title", async () => {
  const notice = { ...row(1, "2026-11-20T10:05:00Z", { summary: "Team seats and edges recorded (information only)", sourceSession: "daemon@kernel", tags: ["roster-ready"] }), qitemId: "qitem-roster-ready-0123456789abcdef0123" };
  const lookalike = row(2, "2026-11-20T10:04:00Z", { summary: "Team seats and edges recorded (information only)" });   // a person's own row with the same words
  const open = [notice, lookalike, row(3, "2026-11-20T10:03:00Z")];
  const ended = [row(4, "2026-11-20T10:02:00Z", { state: "done" }), row(5, "2026-11-20T10:01:00Z", { state: "done" }), row(6, "2026-11-20T10:00:00Z", { state: "done" })];
  const { body } = await latest((q) => (q.get("activeOnly") === "1" ? open : q.get("state") ? ended : null));
  assert.equal(body.items.length, 5, "still five");
  assert.ok(!body.items.some((i) => i.id === notice.qitemId), "the team notice is bookkeeping");
  assert.ok(body.items.some((i) => i.id === lookalike.qitemId), "a row with the same title but no marker is work");
});

test("'Yesterday' is the calendar day before today, also the morning after a 23-hour (spring-forward) day", () => {
  const tz = "America/Los_Angeles";
  // 2026-03-08 is the spring-forward Sunday in Los Angeles (23 hours). At 00:30 PDT on Mar 9, now - 24 h is Mar 7 23:30 PST.
  const now = Date.parse("2026-03-09T07:30:00Z");   // Mar 9, 00:30 PDT
  assert.equal(lastUpdated("2026-03-08T19:00:00Z", now, tz).text, "Yesterday 12:00 PM", "noon PDT on Mar 8 is yesterday");
  assert.equal(lastUpdated("2026-03-08T07:59:00Z", now, tz).text, "Mar 7", "23:59 PST on Mar 7 is two days back");
  assert.equal(lastUpdated("2026-03-08T08:01:00Z", now, tz).text, "Yesterday 12:01 AM", "00:01 PST on Mar 8 is yesterday");
  // The day after a 25-hour (fall-back) day stays right too: 2026-11-01 is 25 hours in Los Angeles.
  const now2 = Date.parse("2026-11-02T08:30:00Z");  // Nov 2, 00:30 PST
  assert.equal(lastUpdated("2026-11-01T19:00:00Z", now2, tz).text, "Yesterday 11:00 AM");
  assert.equal(lastUpdated("2026-11-01T06:59:00Z", now2, tz).text, "Oct 31");
});

// Home draws through the template layer, so this check runs in a browser: test/browser/home.html (harness.run()).

test("epoch 0 is a time, not 'unknown'; a time ahead of the clock never reads as negative", () => {
  assert.deepEqual([null, "1970-01-01T00:00:00Z", "2026-11-20T00:00:00Z"].sort(byNewest), ["2026-11-20T00:00:00Z", "1970-01-01T00:00:00Z", null]);
  assert.equal(lastUpdated("2026-11-20T12:21:30-08:00", NOW, TZ).text, "just now", "seconds ahead: clocks a little apart");
  assert.equal(lastUpdated("2026-11-20T15:21:00-08:00", NOW, TZ).text, "Nov 20", "hours ahead: its date");
});

test("the latest read carries no readAt, and an item in both scopes shows once", async () => {
  const open = [row(1, "2026-11-20T10:00:00Z")], ended = [row(1, "2026-11-20T10:05:00Z", { state: "done" }), row(2, "2026-11-20T09:00:00Z", { state: "done" })];
  const { body } = await latest((q) => (q.get("activeOnly") === "1" ? open : q.get("state") ? ended : null));
  assert.equal(body.readAt, undefined);
  assert.deepEqual(body.items.map((i) => [i.title, i.state]), [["Thing 1", "done"], ["Thing 2", "done"]], "the newer copy (it closed) wins");
});

// Home draws through the template layer, so this check runs in a browser: test/browser/home.html (harness.run()).

// A decision answered here read "done, not recorded" in Home's Latest.
test("Latest: a decision the viewer answered reads 'answered by you', by the viewer's own answer row; 'not recorded' only when Studio doesn't know", async () => {
  const me = "maya@external";
  const ended = [row(1, "2026-11-20T10:00:00Z", { state: "done", destinationSession: me }), row(2, "2026-11-20T09:00:00Z", { state: "done", destinationSession: me }),
    row(3, "2026-11-20T08:00:00Z", { state: "done", destinationSession: me }), row(4, "2026-11-20T07:00:00Z", { state: "done" })];
  const answers = [
    { qitemId: "qitem-20261120105000-aaaaaaaaaaaaaaaa", sourceSession: me, tags: ["human-answer"], replyTo: id(1), state: "done" },
    { qitemId: "qitem-20261120105100-bbbbbbbbbbbbbbbb", sourceSession: me, tags: ["human-answer", "inbound", "slack-body:abc123"], replyTo: id(2), state: "done" },   // Core's Slack gateway wrote it
    { qitemId: "qitem-20261120105200-cccccccccccccccc", sourceSession: "workshop-build@nwx", tags: ["human-answer"], replyTo: id(3), state: "done" },   // not this person's
  ];
  const own = (q) => q.get("sourceSession") === me && q.get("tag") === "human-answer", ownAsked = (o) => o.sourceSession === me && o.tag === "human-answer";
  const { body, asked } = await latest((q) => (own(q) ? answers : q.get("activeOnly") === "1" ? [] : q.get("state") ? ended : null));
  const by = (n) => body.items.find((i) => i.title === `Thing ${n}`);
  assert.equal(by(1).answeredByYou, true, "this person's answer row to it");
  for (const n of [2, 3, 4]) assert.equal(by(n).answeredByYou, undefined, `Thing ${n}: no answer row of this person's from this Studio`);
  const q = asked.find(ownAsked);
  assert.ok(q && q.limit === "50" && q.sort === "updated" && !q.compact, "one bounded read of the person's own answer rows (full rows: they carry replyTo)");
  // No done item to this person: no extra read. An unreadable answer list marks nothing.
  const none = await latest((q2) => (own(q2) ? answers : q2.get("activeOnly") === "1" ? [] : q2.get("state") ? [ended[3]] : null));
  assert.equal(none.asked.filter(ownAsked).length, 0);
  const failed = await latest((q2) => (own(q2) ? null : q2.get("activeOnly") === "1" ? [] : q2.get("state") ? ended : null));
  assert.ok(failed.body.items.every((i) => i.answeredByYou === undefined));
  // Home draws it: "answered by you", never "done, not recorded".
  const unknownCloser = { actor: { kind: "unknown", address: "human@kernel" }, provenance: null };
  const item = { id: id(1), title: "Morning check", state: "done", stateWords: "Done", open: false, assignee: { kind: "you" }, updatedAt: new Date().toISOString(), closer: unknownCloser };
  const h = latestHtml({ ok: true, items: [{ ...item, answeredByYou: true }] }, ctx);
  assert.match(h, /· <span class="sub" style="display:inline">(<!---->)*answered by you(<!---->)*<\/span><\/li>/);
  assert.doesNotMatch(h, /not recorded/);
  assert.match(latestHtml({ ok: true, items: [item] }, ctx), /done, (<!---->)*<span class="muted">not recorded<\/span>/, "without the evidence, the closer Studio doesn't know stays 'not recorded'");
});

test("Latest reads an item its person put on hold as Work's row does, never 'blocked'", () => {
  const ctx = { href: () => "#" };
  const at = new Date().toISOString(), base = { title: "Add notes", open: true, updatedAt: at, assignee: { kind: "agent", address: "workshop-lead@hosted" } };
  const held = latestHtml({ ok: true, items: [{ ...base, id: "h", state: "blocked", stateWords: "Blocked", blockedOn: "external:owner-hold" }] }, ctx);
  assert.match(held, /on hold at your request/);
  assert.doesNotMatch(held, /blocked/i);
  assert.match(latestHtml({ ok: true, items: [{ ...base, id: "v", state: "blocked", stateWords: "Blocked", blockedOn: "external:vendor" }] }, ctx), /blocked, /, "other waits read as before");
});
