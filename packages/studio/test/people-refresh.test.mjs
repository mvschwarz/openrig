// People reads again every 30 s while visible (a colleague becomes a person here on their first visit, and the owner's open
// People page shows them without a reload). Hidden: no read. Closed (aborted): no more reads.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { fakeEl } from "./browser/tpl-string.mjs";
import people, { PEOPLE_POLL_MS } from "../web/places/people/index.mjs";

test("the People page reads again every 30 s while visible; not while hidden; never after it's closed", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const vis = { state: "visible" };
  const doc = { get visibilityState() { return vis.state; }, addEventListener() {}, dispatchEvent() { return true; } };
  const prev = globalThis.document; globalThis.document = /** @type {any} */ (doc);
  try {
    let reads = 0, bound = ["rosa@harbor.invalid"];
    const ctx = { href: () => "/", has: () => false, cloud: {}, viewer: { email: "rosa@harbor.invalid" },
      api: async (p) => { if (p === "/api/studio/people") { reads++; return { people: [{ id: "p1", name: "Rosa" }], boundEmails: [...bound] }; } return { ok: false }; } };
    const ac = new AbortController(), main = fakeEl({});
    await people.main(main, {}, ctx, ac.signal);
    assert.equal(reads, 1);
    bound = ["rosa@harbor.invalid", "sam@harbor.invalid"];
    mock.timers.tick(PEOPLE_POLL_MS); await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
    assert.equal(reads, 2, "read again after 30 s");
    vis.state = "hidden";
    mock.timers.tick(PEOPLE_POLL_MS); await new Promise((r) => setImmediate(r));
    assert.equal(reads, 2, "hidden: not read");
    vis.state = "visible"; ac.abort();
    mock.timers.tick(PEOPLE_POLL_MS * 3); await new Promise((r) => setImmediate(r));
    assert.equal(reads, 2, "closed: no more reads");
  } finally { mock.timers.reset(); globalThis.document = prev; }
});
