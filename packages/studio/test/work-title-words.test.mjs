// Work's titles read as words: a queue id says "item", and a person's conversation address says "your conversation".
import test from "node:test";
import assert from "node:assert/strict";
import { titleHtml } from "../web/places/work/view.mjs";

const flat = (t) => { const walk = (v) => v == null || v === false ? "" : Array.isArray(v) ? v.map(walk).join("") : typeof v === "object" && Array.isArray(v.strings) ? v.strings.map((s, i) => s + (i < v.values.length ? walk(v.values[i]) : "")).join("") : String(v); return walk(t); };

test("a conversation's issued address in a title reads 'your conversation', its id kept on hover", () => {
  const h = flat(titleHtml("conversation-d6e08c7d3bec@kernel closed: the top 5 list"));
  assert.match(h, /<span title="conversation-d6e08c7d3bec@kernel">your conversation<\/span> closed: the top 5 list/);
  assert.doesNotMatch(h.replace(/title="[^"]*"/g, ""), /conversation-d6e08c7d3bec/);
  assert.match(flat(titleHtml("Ask qitem-20261210-abcdef12 again")), /<span title="qitem-20261210-abcdef12">item<\/span> again/);
  assert.equal(flat(titleHtml("Plain title")), "Plain title");
});

// Work's tree drops a kind prefix from a title ("⚑Mission — Getting started"), and a lone untitled project shows no id row.
test("the tree's mission and service titles drop a 'Mission — ' kind prefix; a lone untitled project has no id row", async () => {
  const { bareTitle } = await import("../web/places/work/index.mjs");
  assert.equal(bareTitle("Mission — Getting started"), "Getting started");
  assert.equal(bareTitle("Service: Operations"), "Operations");
  assert.equal(bareTitle("Mission: the spring menu launch"), "the spring menu launch");
  assert.equal(bareTitle("Missionary work"), "Missionary work", "only a prefix with its dash or colon");
  assert.equal(bareTitle("Mission — "), "Mission — ", "nothing left: the title as it was");
  assert.equal(bareTitle(null), null);
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("projectTreeHtml(p, listed.get(p.id), a, r, { solo: own.length === 1 && !pending.length, open, gid,"));
  // A name in the tags with no project folder: not listed without open work; with it, its name line says it isn't set up.
  assert.ok(src.includes('const quiet = solo && !titled && state === "ok";') && src.includes("if (quiet) return rows;")
    && src.includes('if (state === "none") return p.count ? { ...none, missions: a(P, "project", p.id, name, "", "tn", html`<span class="or-tree-meta" title=${WKWORDS.notSetUpWhy(p.id)}>${WKWORDS.notSetUp}</span>`) } : none;'), "only a project that reads; one with no folder only while work carries it");
});
