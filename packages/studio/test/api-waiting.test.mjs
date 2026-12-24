// ctx.api keeps the host's `waiting: true` on a refused send (Core's 409 while the seat waits on a
// choice in its own terminal), so the agent page and a Needs you card say "… is waiting on a choice in its terminal. Answer it there" instead
// of Core's raw "The target is waiting for input. OpenRig returned HTTP 409 (conflict)". Only the boolean true is kept.
import test from "node:test";
import assert from "node:assert/strict";

const real = globalThis.fetch;
test.after(() => { globalThis.fetch = real; });
globalThis.document = globalThis.document ?? { cookie: "" };
const { api } = await import("../web/shell/api.mjs");
const answer = (status, body) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); };

test("a refused send keeps waiting:true; anything else isn't waiting", async () => {
  answer(409, { ok: false, why: "The target is waiting for input. OpenRig returned HTTP 409 (conflict). Your text is kept.", waiting: true });
  assert.deepEqual(await api("/api/studio/agents/a%40r/send", { method: "POST", body: { text: "x" } }),
    { ok: false, status: 409, waiting: true, why: "The target is waiting for input. OpenRig returned HTTP 409 (conflict). Your text is kept." });
  for (const waiting of ["true", 1, {}, false]) { answer(409, { ok: false, why: "no", waiting }); assert.equal((await api("/x")).waiting, undefined, JSON.stringify(waiting)); }
});
