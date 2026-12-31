// ctx.api keeps a held send's account (the host's 409 held: the agent's typing guard holds it for the agent's own unsent text): held, waits
// and the held message's id. They were dropped here, so the page never showed the held bubble or its Cancel, only "couldn't take your
// message". The held route's own answers keep went (already typed), retired (let go) and unknown (a request that may have been filed).
import test from "node:test";
import assert from "node:assert/strict";

const real = globalThis.fetch;
test.after(() => { globalThis.fetch = real; });
globalThis.document = globalThis.document ?? { cookie: "" };
const { api } = await import("../web/shell/api.mjs");
const answer = (status, body) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); };

test("a held send keeps held, waits and its held id", async () => {
  answer(409, { ok: false, held: true, why: "OpenRig is holding it.", waits: true, code: "draft_input_busy", heldId: "guard-send-0b1c2d3e-aaaa" });
  assert.deepEqual(await api("/api/studio/agents/a%40r/send", { method: "POST", body: { text: "x" } }),
    { ok: false, status: 409, held: true, waits: true, heldId: "guard-send-0b1c2d3e-aaaa", code: "draft_input_busy", why: "OpenRig is holding it." });
});

test("only true flags and a guard-send id are kept", async () => {
  for (const v of ["true", 1, {}, false]) {
    answer(409, { ok: false, why: "no", held: v, waits: v, went: v, retired: v, unknown: v });
    const r = await api("/x");
    for (const k of ["held", "waits", "went", "retired", "unknown"]) assert.equal(r[k], undefined, `${k} ${JSON.stringify(v)}`);
  }
  for (const heldId of ["guard-send-x", "outbox-12345678", "guard-send-<b>12345678</b>", 7]) { answer(409, { ok: false, why: "no", heldId }); assert.equal((await api("/x")).heldId, undefined, String(heldId)); }
});

test("a held answer keeps the line it was about (an item, file or proposal), only on a held answer", async () => {
  answer(409, { ok: false, held: true, waits: true, why: "w", about: "About (qitem-x): t\n\n" });
  assert.equal((await api("/s", { method: "POST", body: {} })).about, "About (qitem-x): t\n\n");
  answer(409, { ok: false, why: "w", about: "About (qitem-x): t\n\n" });
  assert.equal((await api("/s", { method: "POST", body: {} })).about, undefined);
});

test("the held route's answers keep went, retired and unknown", async () => {
  answer(409, { ok: false, went: true, why: "It already went." });
  assert.equal((await api("/h", { method: "POST", body: {} })).went, true);
  answer(502, { ok: false, retired: true, unknown: true, why: "We couldn't confirm the request was filed." });
  const r = await api("/h", { method: "POST", body: {} });
  assert.equal(r.retired, true); assert.equal(r.unknown, true); assert.equal(r.unreached, undefined);
});


test("a valid held reference above 600 characters survives the adapter", async () => {
  const about = "About proposed slice (/" + "a".repeat(900) + ")\n\n";
  answer(409, { ok: false, held: true, waits: true, about });
  assert.equal((await api("/s", { method: "POST", body: {} })).about, about);
});
