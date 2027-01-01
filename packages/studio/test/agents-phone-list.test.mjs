// All agents on a phone: the search above the list, the locations folded into one row, and the state chips on one line, so the agents show on
// the first screen. Drawn as strings by the real templates; names invented.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";
import { buildModel, LWORDS, findRows, matcher, search } from "../web/places/agents/locations.mjs";
import { agentsMain, shownRows, mainFindTpl, VWORDS, _setMainQuery } from "../web/places/agents/views.mjs";
import { forgetMachines } from "../web/places/agents/machines.mjs";

const agent = (name, rig, extra = {}) => ({ id: `${name}@${rig}`, name, rig, pod: "dev", app: "codex", state: "running", capabilities: { conversation: true, terminal: true }, about: {}, ...extra });
const ROSTER = [agent("ferry.lead", "voyage", { about: { activity: "working" } }), agent("ferry.check", "voyage"), agent("web-builder", "desk", { about: { activity: "working" } }), agent("scout", "research")];
const model = () => buildModel({ hereName: "harbor-box", hereSub: LWORDS.hosted, agents: ROSTER, net: null, list: null });

test("the search uses the sidebar's own matching (name or id, any case) and works with the chips", () => {
  const all = model().rows, names = (rows) => rows.map((r) => r.name).sort();
  assert.deepEqual(names(findRows(all, "FER")), ["ferry.check", "ferry.lead"]);
  assert.deepEqual(names(findRows(all, "  voyage ")), ["ferry.check", "ferry.lead"], "the id holds the rig");
  assert.equal(findRows(all, "").length, all.length, "nothing typed: everyone");
  const both = shownRows(all, "fer", "working");
  assert.deepEqual(names(both.found), ["ferry.check", "ferry.lead"], "the chips count what the search finds");
  assert.deepEqual(names(both.rows), ["ferry.lead"], "search AND chip");
  assert.deepEqual(names(shownRows(all, "", "working").rows), ["ferry.lead", "web-builder"], "a chip alone, as before");
  // One matcher: the tree's search finds the same seats.
  const seats = search(model(), "fer").filter((f) => f.type === "seat").map((f) => f.row.name).sort();
  assert.deepEqual(seats, names(findRows(all, "fer")));
  assert.equal(matcher("   "), null);
});

test("the search field is the kit's, on a phone only, said for a screen reader, with no autocorrect", () => {
  const h = toHtml(mainFindTpl("fer", () => {}));
  assert.match(h, /^<label class="or-search v2-mainfind v2-phone-only">/);
  assert.match(h, new RegExp(`<input type="search" data-main-find placeholder="${VWORDS.find}" aria-label="${VWORDS.find}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="search">`));
});

async function drawMain(q, filter = "all", roster = ROSTER, { shell = null, during = null } = {}) {
  forgetMachines(); _setMainQuery(q);
  const store = new Map([["filter", filter]]);
  const ctx = { lead: "ferry.lead@voyage", workspace: "harbor-box", has: () => false, cloud: {}, live() {},
    href: (t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}` : "/"), store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
    api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(roster) } : p === "/api/places/machines/" ? { machines: [] }
      : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} };
  const el = fakeEl({}), ac = new AbortController();
  if (shell) el.closest = () => shell;
  const p = agentsMain(el, { in: "", view: "cards", size: "" }, ctx, ac.signal);
  try { await new Promise((r) => setTimeout(r, 20)); await during?.(el, ac); }
  finally { ac.abort(); await p.catch(() => {}); }
  _setMainQuery("");
  return el.innerHTML;
}

test("changing the shell width immediately redraws a phone search and disconnects its observer on abort", async () => {
  const prior = globalThis.MutationObserver;
  let narrow = true, observer;
  globalThis.MutationObserver = class {
    constructor(fn) { observer = this; this.notify = fn; this.disconnected = false; }
    observe(target, options) { this.target = target; this.options = options; }
    disconnect() { this.disconnected = true; }
  };
  const shell = { hasAttribute: () => narrow };
  try {
    await drawMain("fer", "all", ROSTER, { shell, during(el, ac) {
      assert.doesNotMatch(el.innerHTML, /web-builder/);
      assert.ok(observer, "the live view observes its existing shell");
      assert.equal(observer.target, shell); assert.deepEqual(observer.options.attributeFilter, ["narrow"]);
      narrow = false; observer.notify([{ attributeName: "narrow" }]);
      assert.match(el.innerHTML, /web-builder/); assert.match(el.innerHTML, /scout/);
      narrow = true; observer.notify([{ attributeName: "narrow" }]);
      assert.doesNotMatch(el.innerHTML, /web-builder/);
      ac.abort(); assert.equal(observer.disconnected, true);
    } });
  } finally { if (prior === undefined) delete globalThis.MutationObserver; else globalThis.MutationObserver = prior; }
});

test("All agents on a phone: the locations fold into one row, so the agents show first; a pinned agent keeps its row", async () => {
  const h = await drawMain("");
  assert.match(h, /<details class="or-disclosure v2-places v2-phone-only"><summary><span class="or-tree-label">Locations<\/span><span class="or-tree-count">\d+<\/span>/, "folded, with its count");
  assert.doesNotMatch(h, /data-key="all"|data-key="pinned"/, "the title says All agents, and only the lead is pinned (by default), which the Talk button already is");
  assert.ok(h.indexOf("v2-places") < h.indexOf("v2-chips") && h.indexOf("v2-chips") < h.indexOf("or-agent-card"), "the fold, the chips, then the cards");
  const { phoneTopTpl } = await import("../web/places/agents/views.mjs");
  const loc = { key: "here", name: "harbor-box", kind: "here", rows: [], sub: "" };
  const none = toHtml(phoneTopTpl([{ key: "all", count: 0 }, { key: "pinned", count: 0 }, { head: "Locations" }, { key: "add", label: "Add a location", href: "/agents/add-machine" }], { rows: [], locations: [loc] }, true, false, () => {}));
  assert.match(none, /<details [^>]*\bopen\b/, "no agents yet: the rows stand open, adding is the thing to do"); assert.match(none, /data-key="add"/);
  const pinned = toHtml(phoneTopTpl([{ key: "pinned", label: "Pinned", count: 2, href: "/agents?in=pinned" }, { head: "Locations" }], { rows: [{ needsMe: true, stuck: false }], locations: [loc] }, true, false, () => {}));
  assert.match(pinned, /data-key="pinned"[\s\S]*<details/, "pinned agents keep their own row, above the fold"); assert.match(pinned, /<summary>[\s\S]*or-dot waiting[\s\S]*<\/summary>/, "what needs you inside shows on the folded row");
  const css = readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(css, /openrig-shell\[narrow\] \.v2-chips\{flex-wrap:nowrap;overflow-x:auto/, "the chips keep to one line"); assert.match(css, /openrig-shell\[narrow\] \.v2-chips > \.v2-chip-zero\{display:none\}/);
  assert.match(css, /\.v2-chips > \.or-chip\[aria-pressed="true"\]\{position:sticky;left:0;right:0/, "the picked chip stays in sight");
});

test("the main view: the search above the chips; typing narrows the cards and the chips' counts; nothing found says what was typed", async () => {
  const none = await drawMain("");
  assert.match(none, /data-main-find[\s\S]*v2-drill[\s\S]*v2-chips/, "the search, then the levels, then the chips");
  assert.match(none, /data-filter="all" aria-pressed="true">All <span class="or-chip-count">4<\/span>/);
  const fer = await drawMain("fer");
  assert.match(fer, /data-filter="all" aria-pressed="true">All <span class="or-chip-count">2<\/span>/, "the chips count what it finds");
  assert.match(fer, /ferry\.lead/); assert.match(fer, /ferry\.check/); assert.doesNotMatch(fer, /web-builder|scout/);
  assert.doesNotMatch(fer, /v2-drill/, "while it holds words, the levels give way to what it finds");
  const working = await drawMain("fer", "working");
  assert.match(working, /ferry\.lead/); assert.doesNotMatch(working, /ferry\.check/, "search AND chip");
  const nothing = await drawMain("zzz");
  assert.ok(nothing.includes(`<p class="v2-none" role="status" data-main-none>No agents match 'zzz'</p>`), "nothing found says what was typed");
  assert.equal(VWORDS.noneFound("zzz"), "No agents match 'zzz'");
});

test("a search shows every card it finds, past the location's usual cap; without one, the cap and its Show all stay", async () => {
  // "Show all" opens the location without the search, so a capped match would be out of reach.
  const many = [...Array.from({ length: 12 }, (_, i) => agent(`ferry.${String(i).padStart(2, "0")}`, "voyage")), agent("scout", "research")];
  const fer = await drawMain("fer", "all", many);
  for (let i = 0; i < 12; i++) assert.match(fer, new RegExp(`ferry\\.${String(i).padStart(2, "0")}`), `match ${i} is on the page`);
  assert.doesNotMatch(fer, /scout/);
  assert.doesNotMatch(fer, /\d+ more/, "nothing found is held back");
  const all = await drawMain("", "all", many);
  assert.match(all, /\d+ more/, "unfiltered, the location keeps its cap");
});

test("the search stays while it holds words, even when no agents are left to search: the person can clear it", async () => {
  const gone = await drawMain("fer", "all", []);
  assert.match(gone, /data-main-find/);
  const none = await drawMain("", "all", []);
  assert.doesNotMatch(none, /data-main-find/, "nothing typed and no agents: no search, as before");
});
