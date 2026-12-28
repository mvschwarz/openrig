// ctx.api keeps a refused write's own account of the item: Needs you's 409 'changed' carries the closed item, where it was already
// answered, and what happened next on another machine. Without them the page couldn't tell an answer that landed (a re-send, a check after
// a lost reply, a second tab) from one that wasn't sent, and said "That item isn't waiting on you any more".
import test from "node:test";
import assert from "node:assert/strict";

const real = globalThis.fetch;
test.after(() => { globalThis.fetch = real; });
globalThis.document = globalThis.document ?? { cookie: "" };
const { api } = await import("../web/shell/api.mjs");
const answer = (status, body) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); };

test("a 409 'changed' keeps its item, already and next; a partly sent answer says so; anything not an object is dropped", async () => {
  const item = { id: "qitem-1", open: false, ask: { answers: { q1: "yes" } } }, next = { machine: "laptop", asker: "builder@team", reply: { id: "r", state: "pending" } };
  answer(409, { ok: false, outcome: "changed", why: "This is done now.", item, next, already: { place: "studio", words: "Yes" } });
  const r = await api("/api/places/needs/answer", { method: "POST", body: {} });
  assert.deepEqual(r, { ok: false, status: 409, outcome: "changed", item, already: { place: "studio", words: "Yes" }, next, why: "This is done now." });
  answer(400, { ok: false, outcome: "refused", why: "no", partlySent: true });
  assert.equal((await api("/x", { method: "POST", body: {} })).partlySent, true);
  answer(409, { ok: false, outcome: "changed", why: "x", item: [1], next: "laptop", already: 3 });
  const bad = await api("/x", { method: "POST", body: {} });
  assert.deepEqual([bad.item, bad.next, bad.already], [undefined, undefined, undefined]);
});

test("a retried Accept's 409 keeps its repair receipt, so the card says what Core did; anything not an object is dropped", async () => {
  const repair = { id: "0123456789abcdef", outcome: "refused", code: "changed", file: "CLAUDE.md", why: "x" };
  answer(409, { ok: false, outcome: "changed", why: "This is done now.", sentTo: null, repair });
  assert.deepEqual((await api("/api/places/needs/answer", { method: "POST", body: {} })).repair, repair);
  answer(409, { ok: false, outcome: "changed", why: "x", repair: "fixed" });
  assert.equal((await api("/x", { method: "POST", body: {} })).repair, undefined);
});
