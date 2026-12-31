// The front page's band: the day's figures counted from the team's own records (its queue rows), never written by hand. Workstreams by
// Studio's rule, the rigs and agents that finished work, the things finished and what needs the person. Pull requests and releases are
// only the links the finished work carries, for the writer to check before counting them.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { figuresOf, figuresHtml, startPage, TEMPLATES, FIGURES_FROM, FINISHED_LISTED } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs";

const from = Date.parse("2026-03-09T07:00:00Z"), until = Date.parse("2026-03-10T07:00:00Z");
const at = (h) => new Date(from + h * 3600000).toISOString();
const row = (id, seat, h, o = {}) => ({ qitemId: id, destinationSession: seat, state: "done", tsUpdated: at(h), tags: [], ...o });
const place = (r) => ({ workstream: (r.tags ?? []).find((t) => t.startsWith("workstream:"))?.slice(11) ?? null });

test("figuresOf: finished work in the window, by the agents and rigs that finished it and the workstreams it was in", () => {
  const rows = [
    row("a", "builder@bakery", 1, { tags: ["workstream:menu"], resolution: "Merged https://github.com/example/shop/pull/7" }),
    row("b", "builder@bakery", 2, { tags: ["workstream:menu"], evidenceRef: "https://github.com/example/shop/pull/7" }),
    row("c", "checker@bakery", 3, { tags: ["workstream:booking"], resolution: "Reviewed https://github.com/example/shop/pull/8" }),
    row("d", "lead@kitchen", 4, { closingTransition: { transitionNote: "Shipped https://github.com/example/shop/releases/tag/v1.2.0" } }),
    row("e", "lead@kitchen", 5, { closureReason: "canceled" }),           // withdrawn: not work done
    row("f", "lead@kitchen", 6, { closureReason: "superseded" }),         // replaced by another row
    row("g", "lead@kitchen", 7, { state: "in-progress" }),                // not finished
    row("h", "ada@external", 8),                                          // a person's queue, not an agent
    row("i", "lead@kitchen", -1),                                         // before the window
    row("j", "lead@kitchen", 25),                                         // after it
  ];
  const { list, ...f } = figuresOf(rows, { from, until, place });
  assert.deepEqual(list.map((x) => x.who), ["builder", "builder", "checker", "lead"], "what finished, oldest first, by who finished it");
  assert.deepEqual(f, { finished: 4, agents: 3, rigs: 2, workstreams: 2,
    pullRequests: ["https://github.com/example/shop/pull/7", "https://github.com/example/shop/pull/8"],
    releases: ["https://github.com/example/shop/releases/tag/v1.2.0"] }, "a pull request linked twice is one link; a review's link is listed too, for the writer to check");
  assert.equal(figuresOf(rows, { from, until }).workstreams, null, "no rule: no workstream count, never a guess");
  assert.equal(figuresOf(rows, { from, until, place, partial: true }).partial, true);
});

test("figuresHtml: the band's list, plural or one, a + where the read stopped at its limit, and what needs the person only when anything does", () => {
  const html = figuresHtml({ finished: 318, agents: 140, rigs: 41, workstreams: 12, pullRequests: [], releases: [] }, 3);
  assert.equal(html, `<ul class="figures" data-figures>\n      <li><b>12</b>workstreams</li>\n      <li><b>41</b>rigs</li>\n      <li><b>140</b>agents doing work</li>\n      <li><b>318</b>things finished</li>\n      <li><b>3</b>things need you</li>\n    </ul>\n    <p class="figures-from" data-figures-from>${FIGURES_FROM(24)}</p>`);
  assert.equal(FIGURES_FROM(24), "Counted from this computer's own work records, for these 24 hours.", "the page says what was counted, and over which hours");
  assert.match(figuresHtml({ finished: 3, agents: 1, rigs: 1, workstreams: 1 }, 0, 27), /for these 27 hours\./, "a page written late names its own longer window");
  const one = figuresHtml({ finished: 1, agents: 1, rigs: 1, workstreams: 1, partial: false }, 1);
  assert.match(one, /<b>1<\/b>workstream<\/li>/); assert.match(one, /<b>1<\/b>thing finished/); assert.match(one, /<b>1<\/b>thing needs you/);
  assert.doesNotMatch(figuresHtml({ finished: 2, agents: 1, rigs: 1, workstreams: null }, 0), /workstream|need/, "no rule and nothing waiting: neither is said");
  assert.match(figuresHtml({ finished: 5000, agents: 9, rigs: 2, workstreams: 3, partial: true }, 0), /<b>5,000\+<\/b>things finished/);
  assert.equal(figuresHtml(null, 3), "", "no figures read: none drawn");
});

test("the starter page: its band takes the draft's figures, and with none there's no figures list and no placeholder left", () => {
  const f = figuresHtml({ finished: 318, agents: 140, rigs: 41, workstreams: 12 }, 3);
  const page = startPage({ quiet: false, header: "<!--h-->", bandWords: "Since yesterday morning · 24 hours", figures: f });
  assert.ok(page.includes(f), "the figures in the band");
  const none = startPage({ quiet: false, header: "<!--h-->", bandWords: "Since yesterday morning · 24 hours" });
  assert.ok(!none.includes("<!--figures-->") && !none.includes("data-figures"));
  // Each story's headline links to its workstream's journal, so a reader can tap it to go down a level.
  const t = fs.readFileSync(`${TEMPLATES}/front-page.html`, "utf8");
  const heads = [...t.matchAll(/<article data-story[^>]*data-workstream="([a-z-]+)"[^]*?<h2>([^]*?)<\/h2>/g)];
  assert.ok(heads.length >= 3);
  for (const [, ws, h] of heads) assert.match(h, new RegExp(`^<a href="/home/\\d{4}-\\d{2}-\\d{2}/journals/${ws}">`), `the ${ws} headline links to its journal`);
});

// A bare "4 things finished" can't be checked, and it may count OpenRig's own setup notices: the band lists what it counted.
test("the band lists what finished, so its count can be checked, and says how many more past the list", async () => {
  const rows = [row("a", "builder@bakery", 1, { summary: "Menu page: prices from the sheet (qitem-20260309-abc)" }), row("b", "checker@bakery", 2, { summary: "Review <the> menu & prices" })];
  const f = figuresOf(rows, { from, until });
  assert.deepEqual(f.list.map((x) => x.what), ["Menu page: prices from the sheet", "Review <the> menu & prices"], "a row id never reaches the page");
  const html = figuresHtml(f, 0);
  assert.match(html, /<details class="finished" data-finished><summary>What finished<\/summary><ul><li>Menu page: prices from the sheet <span class="who">builder<\/span><\/li><li>Review &lt;the&gt; menu &amp; prices <span class="who">checker<\/span><\/li><\/ul><\/details>/);
  assert.doesNotMatch(html, /qitem-/);
  const { FINISHED_LISTED } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs");
  const many = Array.from({ length: FINISHED_LISTED + 3 }, (_, i) => row(`m${i}`, "builder@bakery", 1 + i / 100, { summary: `Thing ${i}` }));
  const fig = figuresOf(many, { from, until });
  assert.equal(fig.list.length, FINISHED_LISTED, "the draft carries the page's 30, not every line"); assert.equal(fig.finished, FINISHED_LISTED + 3);
  const big = figuresHtml(fig, 0);
  assert.equal((big.match(/<li>Thing /g) || []).length, FINISHED_LISTED); assert.match(big, /<li class="more">and 3 more<\/li>/);
  assert.doesNotMatch(figuresHtml(figuresOf([], { from, until }), 0), /data-finished/, "nothing finished: no list");
});

test("the band's list credits a network answer to who answered it, in the request's own words", () => {
  const rows = [
    row("n1", "daemon@kernel", 1, { summary: "Answered: To requester of qitem-9 via network hub: Check the oven timer", closingTransition: { transitionNote: "Answered by baker@shop via network hub https://hub.example (hub item qitem-h1)." } }),
    row("n2", "lead@kitchen", 2, { summary: "From cashier@front via network hub: Price the new loaf" }),
    row("n3", "lead@kitchen", 3, { summary: "Bake the rye" }),
  ];
  const f = figuresOf(rows, { from, until });
  assert.deepEqual(f.list.map((x) => [x.what, x.who]), [["Check the oven timer", "baker"], ["Price the new loaf", "lead"], ["Bake the rye", "lead"]]);
  const src = fs.readFileSync(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /const netWords =/, "one parser, press-pieces' own");
});

// A queue list row carries no closing note: an answer sent back over the network closes on this machine's own daemon, so who finished it
// is read from the row itself (closingOf, the single-row read), for the rows the list shows only. Unreadable: no name, never the daemon's.
test("the band's list reads who answered a network request from its own row; unreadable, it names nobody, and the work stays", () => {
  const out = (id, h, words) => row(id, "daemon@kernel", h, { summary: `Answered: To requester of qitem-9 via network hub: ${words}` });
  const rows = [out("n1", 1, "Check the oven timer"), out("n2", 2, "Price the new loaf"), out("n3", 3, "Order flour"), row("n4", "lead@kitchen", 4, { summary: "Bake the rye" }),
    ...Array.from({ length: FINISHED_LISTED }, (_, i) => out(`late${i}`, 5 + i * 0.1, `Late ${i}`))];
  const read = [];
  const closingOf = (r) => { read.push(r.qitemId);
    if (r.qitemId === "n1") return { transitionNote: "Answered by baker@shop via network hub https://hub.example (hub item qitem-h1)." };
    if (r.qitemId === "n2") throw new Error("daemon down");
    return { transitionNote: "closed" }; };
  const f = figuresOf(rows, { from, until, closingOf });
  assert.deepEqual(f.list.slice(0, 4).map((x) => [x.what, x.who]), [["Check the oven timer", "baker"], ["Price the new loaf", null], ["Order flour", null], ["Bake the rye", "lead"]]);
  assert.equal(f.finished, rows.length, "the work stays counted, its finisher unread or not");
  assert.deepEqual(read, ["n1", "n2", "n3", ...Array.from({ length: FINISHED_LISTED - 4 }, (_, i) => `late${i}`)], "only the shown network answers are read, once each; never a local row");
  const html = figuresHtml(f, 0);
  assert.match(html, /<li>Price the new loaf<\/li>/, "no name where none could be read"); assert.doesNotMatch(html, /daemon/);
  // Without a reader (an older caller), an answer whose note isn't on its row still names nobody, never the daemon.
  assert.equal(figuresOf([out("n9", 1, "Wipe the counters")], { from, until }).list[0].who, null);
});
