// A value that isn't text (an object, undefined, NaN) dropped into a template shows up as a word a person reads.
// After every harness page has run its own checks (so every state it draws has been drawn), its visible text holds none of them.
import { test, expect } from "@playwright/test";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../../test/browser/", import.meta.url));
const pages = readdirSync(dir).filter((f) => f.endsWith(".html") && !f.startsWith("pilot-")).sort();
const BAD = /\[object [A-Za-z]+\]|\bundefined\b|\bNaN\b|\[native code\]/;

for (const page of pages) {
  test(`no stray non-text words: ${page}`, async ({ page: p }) => {
    const seen = [];
    await p.goto(`/test/browser/${page}`);
    await p.waitForFunction(() => window.harnessReady === true || typeof window.harness?.run === "function");
    // Sample the visible text while the harness runs (it draws and leaves several states), and once more at the end.
    const sampler = setInterval(async () => { try { const t = await p.evaluate(() => document.body.innerText); const m = BAD.exec(t); if (m) seen.push(t.slice(Math.max(0, m.index - 80), m.index + 40)); } catch {} }, 250);
    try { await p.evaluate(() => window.harness.run()); } finally { clearInterval(sampler); }
    const t = await p.evaluate(() => document.body.innerText); const m = BAD.exec(t); if (m) seen.push(t.slice(Math.max(0, m.index - 80), m.index + 40));
    const attrs = await p.evaluate((src) => { const re = new RegExp(src); return [...document.querySelectorAll("*")].flatMap((e) => [...e.attributes].filter((a) => re.test(a.value)).map((a) => `<${e.tagName.toLowerCase()} ${a.name}="${a.value.slice(0, 60)}">`)).slice(0, 5); }, BAD.source);
    expect([...new Set(seen)], `${page}: visible text`).toEqual([]);
    expect(attrs, `${page}: attribute values`).toEqual([]);
  });
}
