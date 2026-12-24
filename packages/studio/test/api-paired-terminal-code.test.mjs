import test from "node:test";
import assert from "node:assert/strict";
const real = globalThis.fetch;
test.after(() => { globalThis.fetch = real; });
globalThis.document ??= { cookie: "" };
const { api } = await import("../web/shell/api.mjs");
const path = "/api/studio/machines/peer/agents/worker%40team/terminal";
const answer = (code) => { globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, why: "No current roster", code }), { status: 409 }); };
test("only paired terminal info preserves the known numeric unavailable code", async () => {
  answer(4503);
  assert.deepEqual(await api(path), { ok: false, status: 409, why: "No current roster", code: 4503 });
  for (const other of ["/api/places/needs/items", "/api/signin", path + "/ws", "/api/studio/agents/worker%40team/terminal"]) {
    assert.deepEqual(await api(other), { ok: false, status: 409, why: "No current roster" }, other);
  }
  for (const code of ["4503", 4403, 1011, {}, null]) { answer(code); assert.equal((await api(path)).code, undefined); }
});
