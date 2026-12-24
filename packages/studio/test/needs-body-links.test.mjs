import test from "node:test";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

const REQUEST = "qitem-20260101090000-0000000000000001";
async function card(t, remote = false) {
  const saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) };
  globalThis.location = { pathname: "/needs", search: "" };
  globalThis.CSS = { escape: (s) => s };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
  });
  const item = {
    id: "qitem-choice", title: "Choose a departure time", revision: "dr-1", open: true,
    assignee: { kind: "you", address: "owner@external" },
    from: { kind: "agent", name: "lead", address: "lead@team" },
    reference: { ref: "GEN-0001" },
    ask: { intent: "decision", detail: `Request: ${REQUEST}`, questions: [] },
    ...(remote ? { machine: "other-machine", machineName: "Other machine" } : {}),
  };
  const data = { known: true, viewKey: remote ? "remote-body" : "local-body", items: [item], counts: { current: 1 },
    workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true };
  const calls = [];
  const ctx = {
    async api(url) {
      calls.push(url);
      if (url.startsWith("/api/places/work/item/")) return { item: { title: "Plan the picnic" } };
      if (url.startsWith("/api/studio/files/resolve")) return { ok: false };
      return data;
    },
    href: (target) => target.work?.item ? `/work/item/${target.work.item}` : target.agent ? `/agents/${target.agent}` : "/needs",
    badge() {}, go() {}, store: { get: () => null, set() {} },
  };
  const el = fakeEl({ innerHTML: "", contains: () => true, querySelector: () => null, addEventListener() {} });
  await needs.main(el, { layer: "current", stream: "all", open: remote ? `other-machine/${item.id}` : item.id }, ctx, new AbortController().signal);
  return { html: el.innerHTML, calls };
}

test("a local decision's named request remains a Work link after the card's Markdown render", async (t) => {
  const { html, calls } = await card(t);
  assert.match(html, new RegExp(`href="/work/item/${REQUEST}"[^>]*>Plan the picnic</a>`));
  assert.doesNotMatch(html, /Plan the picnic.*\(not available\)/);
  assert.ok(calls.includes(`/api/places/work/item/${REQUEST}`), "the displayed title came from the real Work read");
});

test("another machine's decision never turns its request into this Studio's Work link", async (t) => {
  const { html, calls } = await card(t, true);
  assert.doesNotMatch(html, /href="\/work\/item\//);
  assert.equal(calls.some((url) => url.startsWith("/api/places/work/item/")), false, "no lookup against the wrong machine");
});
