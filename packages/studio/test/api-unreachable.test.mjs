// ctx.api keeps the host's `unreachable: true` on a refused network send (the
// network couldn't be reached), so the composer says so. It was dropped here: the box showed the old "Not sent: ..." line
// while the host had answered 409 with unreachable:true. Through the real api(), as the page calls it; only the boolean true is kept.
import test from "node:test";
import assert from "node:assert/strict";

const real = globalThis.fetch;
test.after(() => { globalThis.fetch = real; });
globalThis.document = globalThis.document ?? { cookie: "" };
const { api } = await import("../web/shell/api.mjs");
const answer = (status, body) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); };

test("a network send refused because the network can't be reached keeps unreachable:true; anything else doesn't", async () => {
  answer(409, { ok: false, why: "The network isn't reachable right now.", unreachable: true });
  assert.deepEqual(await api("/api/studio/network/a1/requests", { method: "POST", body: { text: "x" } }),
    { ok: false, status: 409, unreachable: true, why: "The network isn't reachable right now." });
  for (const unreachable of ["true", 1, {}, false]) { answer(409, { ok: false, why: "no", unreachable }); assert.equal((await api("/x")).unreachable, undefined, JSON.stringify(unreachable)); }
});
