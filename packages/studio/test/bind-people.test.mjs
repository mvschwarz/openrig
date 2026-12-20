// The human check's link rule (server/bind-people.mjs linkedViewer).
import test from "node:test";
import assert from "node:assert/strict";

test("linked: by e-mail (trimmed, any case) or the owner's exact sub; no e-mail (the local page) checks as before", async () => {
  const { linkedViewer } = await import("../server/bind-people.mjs");
  const pr = { " Ana@Xio.example ": "ana-1@external", "sub:0123456789abcdef01234567": "own-1@external" };
  assert.equal(linkedViewer(pr, { email: "ana@xio.example" }), true);
  assert.equal(linkedViewer(pr, { email: "rev@xio.example" }), false);                                  // a reviewer: the plain gate, as today
  assert.equal(linkedViewer(pr, { email: "new@xio.example", sub: "0123456789abcdef01234567" }), true);   // the owner by subject
  assert.equal(linkedViewer(pr, {}), true);
  assert.equal(linkedViewer(undefined, { email: "ana@xio.example" }), false);
});
