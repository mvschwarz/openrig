// An agent closed a network request with a one-line answer, but
// the owner couldn't read it in Studio. The item page showed the request and Core's connector instructions for the agent ('Answer by closing
// this item with your result: rig queue update … --resolution …'), never the answer. Now the item page shows how it ended, with the whole
// answer, and a connector row's body ends before the agent's instructions. Invented records.
import test from "node:test"; import assert from "node:assert/strict";
import { handle } from "../server/places/work.mjs";
import { toItem, dropConnectorFooter } from "../server/places/lib/items.mjs";
import { itemEndingHtml, ITEM_ENDING_WORDS } from "../web/places/work/plan.mjs";
import { textHtml } from "../web/places/work/view.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { toHtml } from "./browser/tpl-string.mjs";
import { markdown } from "../web/shell/markdown.mjs";
import fs from "node:fs";
test.afterEach(() => { _closeStores(); _resetAgents(); });

const NET = "qitem-net-00000000000000000002", NEXT = "qitem-20261125000500-0123456789abcdef";
const HUB = "northwind-helper@northwind@host-1a2b3c4d", OURS = "workshop-lead@nwx@host-abcd1234";
// Core's connector body (network-connector.ts), as the team's lead received it.
const coreBody = [`From ${HUB} through the network hub https://hub.example.net/n/example01/mcp, as ${OURS} (hub item qitem-20261125000300-0123456789abcdef).`,
  "", "What's the status of the sample trip zine, and when will the reviewer look at it?", "", "---",
  "The requester gets back only this item's progress (queued, picked up, or an outcome that isn't known) and your answer: the resolution you close it with, or without one, your own note on the close. Nothing else from here goes to the hub: no other notes, items or files.",
  "Put in your answer only what this seat's sharing instructions allow.",
  `Answer by closing this item with your result: rig queue update ${NET} --state done --closure-reason no-follow-on --resolution "<your answer>".`,
  "OpenRig returns the resolution to the hub item."].join("\n");
const ANSWER = "Answered: the sample trip zine is made and in your Studio, and the reviewer should look at it this morning (UTC). " + "More detail. ".repeat(60);
const row = (over = {}) => ({ qitemId: NET, sourceSession: "daemon@kernel", destinationSession: "workshop-lead@nwx", state: "done", tags: [],
  summary: `From ${HUB} via network hub: Status of the sample trip zine`, body: coreBody, closureReason: "no-follow-on", resolution: ANSWER, ...over });

async function item(r, others = {}) {
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work/item/${r.qitemId}` }, {}, { path: `/item/${r.qitemId}`, viewer: { owner: true, entityId: "maya" },
    cfg: { daemon: "http://invented", daemonId: "invented-w39", roots: {} }, json: (_r, _s, b) => { body = b; return true; },
    daemon: async (p) => { const u = new URL(p, "http://fake"); const id = decodeURIComponent(u.pathname.replace("/api/queue/", ""));
      if (id === r.qitemId) return { status: 200, body: r }; if (others[id]) return { status: 200, body: others[id] }; return { status: 404, body: null }; } });
  return body;
}

test("the item page's read carries how it ended, with the whole answer (not cut at a plan's 600), hub addresses in words", async () => {
  const b = await item(row({ resolution: `${ANSWER} Sent to ${HUB}.` }));
  assert.equal(b.ok, true, b.why);
  assert.equal(b.ending.reason, "no-follow-on");
  assert.ok(b.ending.resolution.startsWith("Answered: the sample trip zine is made"));
  assert.ok(b.ending.resolution.length > 600, "the item page has room for the whole answer");
  // The sender's address rides beside its name (item.network.fromAddress, shown muted or in a tooltip); never in the words or the answer.
  assert.equal(b.item.network.fromAddress, HUB);
  const { network: _n, ...words } = b.item;
  assert.ok(!JSON.stringify({ ...b, item: words }).includes(HUB) && !JSON.stringify(b).includes(OURS), "no network address in the read's words");
  assert.ok(b.ending.resolution.endsWith("Sent to northwind-helper."), "an address in the answer reads as its pod-seat");
  // An answer past the page's 20,000 characters says it was cut.
  const cut = await item(row({ resolution: "x".repeat(20050) }));
  assert.ok(cut.ending.resolution.endsWith(" …") && cut.ending.resolution.length < 20010, cut.ending.resolution.slice(-10));
});

test("an open item has no ending; a hand-off names the next item", async () => {
  assert.equal((await item(row({ state: "in-progress", closureReason: null, resolution: null }))).ending, undefined);
  const next = { qitemId: NEXT, sourceSession: "workshop-lead@nwx", destinationSession: "workshop-review@nwx", state: "in-progress", summary: "Check the zine status for the owner", tags: [] };
  const b = await item(row({ state: "handed-off", closureReason: "handed_off_to", closureTarget: NEXT, resolution: null }), { [NEXT]: next });
  assert.equal(b.ending.successor.id, NEXT);
  assert.equal(b.ending.successor.title, "Check the zine status for the owner");
});

test("a connector row's body ends before the agent's instructions; other bodies are untouched", () => {
  const a = toItem(row());
  assert.equal(a.body.trim(), "What's the status of the sample trip zine, and when will the reviewer look at it?");
  assert.ok(!a.body.includes("rig queue update") && !a.body.includes("The requester gets back"));
  // Not a connector row (an ordinary id, or not from the daemon): the body is as written, minus hub addresses.
  for (const other of [row({ qitemId: NEXT }), row({ sourceSession: "workshop-lead@nwx" })]) assert.ok(toItem(other).body.includes("--resolution"), other.qitemId);
  // A requester's own '---' that isn't Core's instructions stays.
  const own = "Two parts.\n---\nThe second part.";
  assert.equal(dropConnectorFooter(own, NET), own);
  assert.equal(dropConnectorFooter(`x\n---\nrig queue update qitem-other --resolution y`, NET), `x\n---\nrig queue update qitem-other --resolution y`, "only this item's own command");
});

test("the page draws 'How it ended', the line, then the whole answer as text", () => {
  const ctx = { href: (t) => "/x" + encodeURIComponent(JSON.stringify(t)) };
  const src = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  const h = toHtml(itemEndingHtml({ reason: "no-follow-on", resolution: "Answered: it's made.\n\nThe reviewer looks today." }, ctx, textHtml));
  assert.match(h, new RegExp(`<span class="lab">${ITEM_ENDING_WORDS.label}</span>`));
  assert.match(h, /Ended here/);
  assert.match(h, /<p>Answered: it's made\.<\/p><p>The reviewer looks today\.<\/p>/);
  assert.equal(toHtml(itemEndingHtml(null, ctx, textHtml)), "");
  assert.doesNotMatch(h, /data-full-answer|qbody clip/, "a short answer shows whole, with no Show all");
  // A long answer shows its first lines with Show all; opened, Show less.
  const long = toHtml(itemEndingHtml({ reason: "no-follow-on", resolution: ANSWER }, ctx, textHtml));
  assert.match(long, /class="qbody clip"/); assert.match(long, /data-full-answer[^>]*>Show all</);
  const opened = toHtml(itemEndingHtml({ reason: "no-follow-on", resolution: ANSWER }, ctx, textHtml, { open: true }));
  assert.doesNotMatch(opened, /qbody clip/); assert.match(opened, />Show less</);
  assert.ok(src.includes("data-full-answer"), "the page toggles it");
  assert.ok(src.includes("s.ending ? legacy(itemEndingHtml(s.ending, ctx, (t) => (endingMd != null ? trusted(endingMd) : textHtml(t)), "), "the item page draws it, as Markdown when it can");
  assert.ok(src.includes("markdown(previewLinked(d.ending.resolution), { ctx, signal, studioFallback: true })"), "with Studio paths as links where no file matches, and a leading Preview: line linked");
});

test("Done: a network request handed on to an item in a slice says where it continued, not 'not in a slice'", async () => {
  const { table } = await import("../web/places/work/view.mjs");
  const ctx = { href: (t) => "/x" + encodeURIComponent(JSON.stringify(t)) };
  const next = toItem({ qitemId: NEXT, sourceSession: "workshop-lead@nwx", destinationSession: "workshop-review@nwx", state: "done", summary: "Zine status for the owner",
    tags: ["mission:front-desk", "slice:zines"] });
  const handed = toItem(row({ state: "handed-off", closureReason: "handed_off_to", closureTarget: NEXT, resolution: null }));
  assert.equal(handed.nextItem, NEXT);
  assert.equal(toItem(row()).nextItem, null, "only a handed-on item names a next item");
  const tr = (h, id) => new RegExp(`<tr data-item="${id}"[\\s\\S]*?</tr>`).exec(h)[0];
  let h = toHtml(table([handed, next], ctx));
  assert.match(tr(h, NET), /continued in <\/span>[\s\S]*zines/);
  assert.doesNotMatch(tr(h, NET), /not in a slice/);
  h = toHtml(table([handed], ctx));
  assert.match(tr(h, NET), /not in a slice/, "its next item isn't in this list: as before");
  // Core's commoner shape for a hand-on to an item is state 'done', closed handed_off_to.
  const doneHanded = toItem(row({ state: "done", closureReason: "handed_off_to", closureTarget: NEXT, resolution: null }));
  assert.equal(doneHanded.nextItem, NEXT);
  assert.match(tr(toHtml(table([doneHanded, next], ctx)), NET), /continued in <\/span>[\s\S]*zines/);
  assert.equal(toItem(row({ state: "done", closureReason: "no-follow-on", closureTarget: NEXT })).nextItem, null, "a plain close names no next item");
  // Its Who is where it went, as for a 'handed-off' row: the next item's owner.
  assert.match(tr(toHtml(table([doneHanded, next], ctx)), NET), /→ [\s\S]*workshop-review/);
  assert.match(tr(toHtml(table([handed, next], ctx)), NET), /→ [\s\S]*workshop-review/, "a 'handed-off' row whose target is an item too");
  assert.doesNotMatch(tr(toHtml(table([doneHanded], ctx)), NET), /→/, "its next item isn't in this list: as before");
});

test("an unknown sender reads by its seat name, never its whole address (one name per thing)", async () => {
  const { whoWords } = await import("../web/places/work/view.mjs");
  assert.equal(whoWords({ kind: "unknown", address: "checker-5@lab" }), "checker-5", "the seat name, never the @rig");
  assert.equal(whoWords({ kind: "unknown", address: "@lab" }), "an agent");
  assert.equal(whoWords({ kind: "agent", name: "workshop-lead" }), "workshop-lead");
  assert.equal(whoWords({}), "not stated"); assert.equal(whoWords(null), "not stated");
});

test("How it ended links what it made: an app by its Studio path, a file relative to the first Files root, a web address; nothing else", async () => {
  const asked = [];
  const ctx = { href: ({ file }) => `/files/${file.root}/${file.path}`,
    api: async (url) => { const u = new URL(url, "http://fixture"); asked.push(u.searchParams.get("target"));
      return u.searchParams.get("target") === "signoff/README.md" ? { file: { root: "work", path: "signoff/README.md" } } : { ok: false }; } };
  const md = await markdown("Done. Open [Candle stock](/apps/candle-stock), read [the README](signoff/README.md), see [the site](https://example.invalid/a), not [this](missing.md).",
    { ctx, studioFallback: true });
  assert.match(md, /<a class="lnkin" href="\/apps\/candle-stock">Candle stock<\/a>/, "an app opens in Studio's Apps");
  assert.match(md, /<a class="lnkin" href="\/files\/work\/signoff\/README\.md">the README<\/a>/, "a file opens in Files");
  assert.match(md, /href="https:\/\/example\.invalid\/a" target="_blank"/);
  assert.doesNotMatch(md, /href="[^"]*missing\.md"/, "a file that isn't there isn't a link");
  assert.deepEqual(asked.sort(), ["missing.md", "signoff/README.md"], "only file references are looked up; Studio paths and web addresses aren't");
});

test("a lead's /apps/<id> link works in every place Studio draws its Markdown; a file wins over a Studio route; another machine's app isn't linked here", async () => {
  const ctx = { href: ({ file }) => `/files/${file.root}/${file.path}`,
    api: async (url) => { const t = new URL(url, "http://fixture").searchParams.get("target");
      return t === "/home/hosted/work/project/notes.md" ? { file: { root: "work", path: "project/notes.md" } } : { ok: false }; } };
  // Conversation and Needs you draw without studioLinks: an app still links.
  const plain = await markdown("Open [Book Club](/apps/book-club) or [its list](/apps/book-club/list?x=1).", { ctx });
  assert.match(plain, /<a class="lnkin" href="\/apps\/book-club">Book Club<\/a>/);
  assert.match(plain, /<a class="lnkin" href="\/apps\/book-club\/list\?x=1">its list<\/a>/);
  assert.doesNotMatch(plain, /not available/);
  // Not an app id: no Studio link (no path traversal, no capitals, no bare /apps).
  for (const href of ["/apps/../work", "/apps/Book", "/apps", "/apps/"]) assert.doesNotMatch(await markdown(`[x](${href})`, { ctx }), /class="lnkin" href="\/apps/, href);
  // With studioFallback (Work's How it ended): /home/... that IS a file opens the file; a Studio route that isn't a file stays a Studio link.
  const ended = await markdown("[notes](/home/hosted/work/project/notes.md) and [today](/home/2026-12-06/journals/w1).", { ctx, studioFallback: true });
  assert.match(ended, /href="\/files\/work\/project\/notes\.md"[^>]*>notes<\/a>/, "a real file wins");
  assert.match(ended, /<a class="lnkin" href="\/home\/2026-12-06\/journals\/w1">today<\/a>/, "no such file: the Studio route");
  // Another machine's text: its apps aren't this Studio's, so the link isn't made here.
  assert.doesNotMatch(await markdown("[Book Club](/apps/book-club)", { ctx, appLinks: false }), /href="\/apps\/book-club"/);
});

test("a Studio or app link never lands somewhere else: dot segments, typed or encoded, aren't Studio links", async () => {
  const ctx = { href: ({ file }) => `/files/${file.root}/${file.path}`, api: async () => ({ ok: false }) };
  for (const [href, opts] of [["/apps/x/../../api/files/raw?root=work&path=a", {}], ["/apps/x/%2e%2e/%2e%2e/needs", {}], ["/apps/x/./y", {}],
    ["/home/../api/studio/info", { studioFallback: true }], ["/home/%2E%2E/api/studio/info", { studioFallback: true }], ["/needs/../api", { studioLinks: true }]]) {
    assert.doesNotMatch(await markdown(`[Book Club](${href})`, { ctx, ...opts }), /class="lnkin"/, href);
  }
  // A dot inside a name, or in the query, is fine.
  assert.match(await markdown("[v](/apps/x/report.v2?from=a..b)", { ctx }), /class="lnkin" href="\/apps\/x\/report\.v2\?from=a\.\.b"/);
});

// Core's native hand-off closed naming the seat (closureTarget dev-review@starter) and recorded the
// successor as handedOffTo; Work said "Continued by dev-review" as plain text. The successor item is now the link.
test("a native hand-off that names a seat links the item it continued in (handedOffTo)", async () => {
  const next = { qitemId: NEXT, sourceSession: "workshop-lead@nwx", destinationSession: "workshop-review@nwx", state: "in-progress", summary: "Review the seed swap page", tags: [] };
  const b = await item(row({ state: "done", closureReason: "handed_off_to", closureTarget: "workshop-review@nwx", handedOffTo: NEXT, resolution: null }), { [NEXT]: next });
  assert.equal(b.ending.successor?.id, NEXT);
  assert.equal(b.ending.successor?.title, "Review the seed swap page");
  const bare = await item(row({ state: "done", closureReason: "handed_off_to", closureTarget: "workshop-review@nwx", resolution: null }));
  assert.equal(bare.ending.successor, undefined, "no handedOffTo: the seat is named, nothing to open");
  assert.ok(bare.ending.target, "the seat is still named");
  const other = await item(row({ state: "done", closureReason: "no-follow-on", closureTarget: "workshop-review@nwx", handedOffTo: NEXT, resolution: "Done." }));
  assert.equal(other.ending.successor, undefined, "only a hand-off follows handedOffTo");
});
