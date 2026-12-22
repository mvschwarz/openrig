// An unknown Studio address (/setup, /settings, /team/ showed "This part of Studio couldn't load. Cannot
// read properties of undefined (reading 'p')" above "There's nothing at this address"). The shell still draws the place's sidebar with the
// route {unknown: true}; Home's loader read hit.p when the edition (undefined) matched hit?.key (also undefined) on an empty cache.
import test from "node:test";
import assert from "node:assert/strict";
import home from "../web/places/home/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

test("Home's sidebar on an unknown address asks for the Press instead of throwing on an empty cache", async () => {
  const before = globalThis.document; globalThis.document = { querySelector: () => ({}), head: { append() {} }, createElement: () => ({}) };
  try {
    let asked = 0;
    const ctx = { api: async () => { asked++; return { editions: [], streams: [] }; }, href: () => "/home", lead: "" };
    const err = await home.sidebar(fakeEl({ innerHTML: "" }), { unknown: true }, ctx, new AbortController().signal).then(() => null, (e) => e);
    assert.equal(asked, 1, "the loader reached the read");
    assert.ok(!err || !/reading 'p'/.test(String(err.message)), `no 'reading p': ${err?.message}`);
  } finally { if (before === undefined) delete globalThis.document; else globalThis.document = before; }
});
