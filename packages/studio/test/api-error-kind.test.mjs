// ctx.api keeps a provider's id-shaped `kind` on an error answer (the Sign in provider's 503
// {refused, kind: "not_set_up"}), so Accounts can say "Coming soon" instead of "Couldn't check … Try again" for a box with no sign-in set up.
// Anything that isn't a short id is dropped; the words stay in .why and the status in .status, as before.
import test from "node:test";
import assert from "node:assert/strict";

const real = globalThis.fetch;
test.after(() => { globalThis.fetch = real; });
globalThis.document = globalThis.document ?? { cookie: "" };
const { api } = await import("../web/shell/api.mjs");
const answer = (status, body) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); };

test("an error answer keeps an id-shaped kind; anything else is dropped", async () => {
  answer(503, { error: "Sign-in isn't set up on this box: SIGNIN_HOME isn't set as it must be. Nothing was started.", refused: true, kind: "not_set_up" });
  assert.deepEqual(await api("/api/signin"), { ok: false, status: 503, kind: "not_set_up", why: "Sign-in isn't set up on this box: SIGNIN_HOME isn't set as it must be. Nothing was started." });
  answer(503, { state: "unavailable", reason: "x" });
  assert.equal((await api("/api/signin")).kind, undefined, "no kind: none");
  for (const kind of ["Not Set Up", "<b>x</b>", "x".repeat(41), 7]) { answer(409, { error: "no", kind }); assert.equal((await api("/x")).kind, undefined, String(kind)); }
});
