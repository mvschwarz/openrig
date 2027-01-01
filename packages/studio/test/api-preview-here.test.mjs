// ctx.api keeps a preview's own card (preview) and whether it opens from where the page is (here) on an error answer: a 409 not_here
// names the preview and, on the tailnet, the command that shares it; a 503 for a removed worktree still names the preview. Dropped
// there, the preview page never showed its not-here note with the command, or the removed view, only "no such preview".
import test from "node:test";
import assert from "node:assert/strict";
import { fakeEl } from "./browser/tpl-string.mjs";

const real = globalThis.fetch;
test.after(() => { globalThis.fetch = real; });
globalThis.document = globalThis.document ?? { cookie: "" };
const { api } = await import("../web/shell/api.mjs");
const { default: apps, PREVIEW_WORDS: PWORDS } = await import("../web/places/apps/index.mjs");
const answer = (status, body) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); };

const card = { id: "shed-site/feature-quote", project: "shed-site", branch: "feature/quote", label: "shed-site · feature/quote", state: "running" };
const share = ["tailscale serve --bg --https=41810 http://127.0.0.1:41810"];

test("an error answer keeps the preview and here objects; anything not an object is dropped", async () => {
  answer(409, { ok: false, preview: card, why: "Previews open only on the computer that runs them.", here: { reachable: false, share } });
  assert.deepEqual(await api(`/api/studio/previews/${encodeURIComponent(card.id)}/open`),
    { ok: false, status: 409, preview: card, here: { reachable: false, share }, why: "Previews open only on the computer that runs them." });
  answer(503, { ok: false, preview: { ...card, state: "removed" }, why: "x" });
  const gone = await api("/api/studio/previews/x/open");
  assert.deepEqual([gone.preview?.state, gone.here], ["removed", undefined]);
  answer(409, { ok: false, preview: "shed-site", here: [true], why: "x" });
  const bad = await api("/x");
  assert.deepEqual([bad.preview, bad.here], [undefined, undefined]);
});

/** The preview page through the real ctx.api, the server's answer stubbed at fetch. */
async function openPage(status, body) {
  answer(status, body);
  const el = fakeEl({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] });   // the page's wiring finds nothing to wire
  await apps.main(el, { preview: card.id }, { href: () => "/apps", api, store: { get: () => null, set: () => {} } }, new AbortController().signal);
  return el.innerHTML;
}

test("from another device on the tailnet, the preview page says it isn't shared yet and gives the command, through the real api()", async () => {
  const html = await openPage(409, { ok: false, preview: card, why: "Previews open only on the computer that runs them.", here: { reachable: false, share } });
  assert.match(html, /data-preview-not-here="shed-site\/feature-quote"/);
  assert.ok(html.includes(share[0]), "the tailscale serve command for this preview's own port");
  assert.doesNotMatch(html, /data-preview-missing/);
});

test("a removed worktree's preview page is its removed view, not 'no such preview', through the real api()", async () => {
  const html = await openPage(503, { ok: false, preview: { ...card, state: "removed" }, why: "Its worktree is gone." });
  assert.match(html, /data-preview-open="shed-site\/feature-quote" data-state="removed"/);
  assert.ok(html.includes(PWORDS.removedLine));
  assert.doesNotMatch(html, /data-preview-missing/);
});
