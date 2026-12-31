// The page's api() keeps an error answer's short machine `code`, the way it keeps `kind` and `reason`. Files' save reads code
// "maybe_saved" (a write whose outcome isn't known, server/places/machinefiles.mjs) to keep Save off; api() dropped every string code, so
// Save came back on after an uncertain write and a second press sent it again. Through the real api(), not a stub of ctx.api.
import test from "node:test";
import assert from "node:assert/strict";
import { api } from "../web/shell/api.mjs";

const OLD = globalThis.fetch;
test.after(() => { globalThis.fetch = OLD; });
const answer = (status, body) => { globalThis.fetch = async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); };
const save = () => api("/api/studio/files/write", { method: "POST", body: { root: "m:lab:notes", path: "plan.md", content: "draft", baseMtime: 1000 } });

test("an uncertain write keeps code maybe_saved and its words, through the real api()", async () => {
  answer(503, { ok: false, code: "maybe_saved", why: "It may have been saved. Open the file again to check before saving again." });
  const r = await save();
  assert.equal(r.ok, false); assert.equal(r.status, 503); assert.equal(r.code, "maybe_saved"); assert.match(r.why, /may have been saved/);
  assert.equal(r.unreached, undefined, "Studio's own answer, never 'not reached'");
});

test("other codes pass as themselves, never turned into maybe_saved; a conflict carries no code", async () => {
  for (const code of ["not_saved", "gone", "outside_files"]) { answer(code === "gone" ? 404 : 503, { ok: false, code, why: "x" }); assert.equal((await save()).code, code, code); }
  answer(409, { ok: false, conflict: true, why: "It changed since you opened it, so nothing was saved." });
  const c = await save(); assert.equal(c.status, 409); assert.equal(c.code, undefined); assert.match(c.why, /nothing was saved/);
  answer(503, { ok: false, why: "This machine hit a problem." });
  assert.equal((await save()).code, undefined, "no code sent: none made up");
});

test("only a short lowercase code passes; anything else is dropped, and the agent terminal's 4503 is as before", async () => {
  for (const code of ["Maybe_Saved", "maybe-saved", "x".repeat(41), 7, "has space"]) { answer(503, { ok: false, code, why: "x" }); assert.equal((await save()).code, undefined, JSON.stringify(code)); }
  answer(503, { code: 4503, why: "x" });
  assert.equal((await api("/api/studio/machines/lab/agents/a/terminal")).code, 4503);
});

test("a notes save's unconfirmed and stale flags pass through the real api(), so the notes page can tell a landed save from a conflict", async () => {
  const notes = () => api("/api/places/settings/notes/save", { method: "POST", body: { person: "maya", text: "- x\n", expect: "abc" } });
  answer(502, { ok: false, unconfirmed: true, why: "Studio couldn't tell whether that was saved." });
  const u = await notes(); assert.equal(u.unconfirmed, true); assert.equal(u.stale, undefined);
  answer(409, { ok: false, stale: true, why: "Your notes changed since you opened them." });
  const s = await notes(); assert.equal(s.stale, true); assert.equal(s.unconfirmed, undefined);
  answer(502, { ok: false, unconfirmed: "yes", why: "x" });
  assert.equal((await notes()).unconfirmed, undefined, "only true passes");
});
