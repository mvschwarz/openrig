// The Needs place's badge read, the value the title and the icon take: a failed read is the unread "?" — never null, which
// reads as a confirmed nothing. The one exception is a page where Needs you isn't offered at all: there the badge read never
// happens and the title stays plain (the shell only reads the badge of a place that exists).
import test from "node:test";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";

const of = (answer) => needs.badge({ api: async () => answer });

test("a failed read is '?': the strip, the title and the icon say unknown, not nothing-waiting", async () => {
  assert.equal(await of({ ok: false, why: "the page can't reach Studio" }), "?");
});

test("the good reads keep their shapes", async () => {
  assert.equal(await of({ count: 3 }), 3);
  assert.equal(await of({ count: 0 }), null, "a confirmed zero is still a confirmed nothing");
  assert.equal(await of({ unread: true }), "?");
  assert.equal(await of({ count: 3, partial: "machine-b couldn't be checked just now" }), "3+");
});
