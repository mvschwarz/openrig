// People lists everyone who can open this Studio. Everyone admitted is a person here from their first
// visit, so a row says what they can do: "Can open this Studio and answer what agents ask" once they're a person here, "Can open this Studio ·
// hasn't opened it yet" before that, and an invitation not yet used, "Invited · hasn't opened this Studio yet". The list is
// the door's (GET /.openrig/signin/people, the owner and collaborators for this viewer's pass); with none, the viewer alone, from their own
// pass.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { everyoneFrom, readEveryone, canOpenRows, canOpenList, PEOPLE_PATH } from "../web/places/people/index.mjs";
import { peopleOutcome } from "../web/shell/people.mjs";

const ROSA = "rosa@harbor.invalid", SAM = "sam@harbor.invalid", KIT = "kit@harbor.invalid";
const door = (people) => ({ ok: true, people });

test("the door's list is kept field by field; anything else reads as not known", () => {
  assert.deepEqual(everyoneFrom(door([{ email: "Rosa@Harbor.invalid", role: "owner", state: "admitted" }, { email: SAM, role: "collaborator", state: "pending" },
    { email: SAM, role: "collaborator", state: "admitted" }, { email: "x@y.invalid", role: "admin", state: "admitted" }, { email: "no-at", role: "owner", state: "admitted" },
    { email: "a".repeat(321) + "@x", role: "owner", state: "admitted" }, { email: KIT, role: "collaborator", state: "removed" }])),
    [{ email: ROSA, role: "owner", state: "admitted" }, { email: SAM, role: "collaborator", state: "pending" }, { email: "x@y.invalid", role: "admin", state: "admitted" }],
    "every role the door names stays a row: none is dropped");
  assert.equal(everyoneFrom({ ok: false }), null);
  assert.equal(everyoneFrom(null), null);
  assert.equal(everyoneFrom(door(Array.from({ length: 600 }, (_, i) => ({ email: `p${i}@x.invalid`, role: "collaborator", state: "admitted" })))).length, 500);
});

test("the read goes to the door, same-origin, only behind one; no door or an older one (404) is none; any other miss is a failed read", async () => {
  const calls = [];
  const ok = async (url, init) => { calls.push({ url, init }); return { status: 200, json: async () => door([{ email: SAM, role: "collaborator", state: "admitted" }]) }; };
  assert.deepEqual(await readEveryone({ behindDoor: true, fetchImpl: /** @type {any} */ (ok) }), { list: [{ email: SAM, role: "collaborator", state: "admitted" }] });
  assert.equal(calls[0].url, PEOPLE_PATH); assert.equal(calls[0].init.credentials, "same-origin"); assert.equal(calls[0].init.cache, "no-store");
  assert.equal(await readEveryone({ behindDoor: false, fetchImpl: /** @type {any} */ (ok) }), null);
  assert.deepEqual(await readEveryone({ behindDoor: true, fetchImpl: /** @type {any} */ (async () => ({ status: 404, json: async () => ({}) })) }), { failed: true }, "an unsupported list cannot imply the viewer is everyone admitted");
  // A refusal, a 502, an answer not in shape, or no answer is a failed read, never "nobody else".
  for (const status of [401, 403, 502]) assert.deepEqual(await readEveryone({ behindDoor: true, fetchImpl: /** @type {any} */ (async () => ({ status, json: async () => ({}) })) }), { failed: true }, String(status));
  assert.deepEqual(await readEveryone({ behindDoor: true, fetchImpl: /** @type {any} */ (async () => ({ status: 200, json: async () => ({ ok: false }) })) }), { failed: true });
  assert.deepEqual(await readEveryone({ behindDoor: true, fetchImpl: /** @type {any} */ (async () => { throw new Error("offline"); }) }), { failed: true });
});

test("everyone who can open it, each marked when already a person here; the owner first; the viewer marked", () => {
  const everyone = [{ email: SAM, role: "collaborator", state: "admitted" }, { email: ROSA, role: "owner", state: "admitted" }, { email: KIT, role: "collaborator", state: "pending" }];
  assert.deepEqual(canOpenRows({ everyone, bound: [ROSA], viewer: { email: SAM }, access: "collaborator" }).map((x) => [x.email, x.you, x.here]), [[ROSA, false, true], [KIT, false, false], [SAM, true, false]]);
  assert.deepEqual(canOpenRows({ everyone, bound: [], viewer: null }).map((x) => x.email), [ROSA, KIT, SAM]);
  // The people here not known (Core's read failed): the door's list still stands, and whether each is a person here is unknown (null).
  assert.deepEqual(canOpenRows({ everyone, bound: undefined }).map((x) => [x.email, x.here]), [[ROSA, null], [KIT, null], [SAM, null]]);
});

test("with no list (no door, or an older one), the viewer alone", () => {
  assert.deepEqual(canOpenRows({ everyone: null, bound: [ROSA], viewer: { email: "Sam@Harbor.invalid" }, access: "collaborator" }), [{ email: SAM, role: "collaborator", state: "admitted", you: true, here: false }]);
  assert.deepEqual(canOpenRows({ everyone: null, bound: [SAM], viewer: { email: SAM }, access: "collaborator" }), [{ email: SAM, role: "collaborator", state: "admitted", you: true, here: true }], "already a person");
  assert.deepEqual(canOpenRows({ everyone: null, bound: [], viewer: { email: SAM }, access: "evaluator" }), [{ email: SAM, role: "reviewer", state: "admitted", you: true, here: false }], "a reviewer is admitted like anyone else, under their own role word");
  assert.deepEqual(canOpenRows({ everyone: null, bound: [], viewer: { email: SAM }, access: "" }), [], "the role not read yet");
});

test("the rows: e-mail, (you), where they stand, Owner where it is; nothing when there's no one", () => {
  const h = toHtml(canOpenList([{ email: ROSA, role: "owner", state: "admitted", you: false, here: true }, { email: SAM, role: "collaborator", state: "admitted", you: true, here: false }, { email: KIT, role: "collaborator", state: "pending", you: false, here: false }]));
  assert.match(h, /Can open this Studio<\/h3>/);
  assert.match(h, /Each one can answer what agents ask from the first time they open it\./);
  assert.match(h, /rosa@harbor\.invalid<\/span><span class="or-person-sub">Can open this Studio and answer what agents ask<\/span><\/td><td class="actions"><span class="or-chip">Owner<\/span>/);
  assert.match(h, /sam@harbor\.invalid \(you\)<\/span><span class="or-person-sub">Can open this Studio · not a person here yet\. Reload in a minute to try again\./);
  const other = toHtml(canOpenList([{ email: KIT, role: "collaborator", state: "admitted", you: false, here: false }]));
  assert.match(other, /kit@harbor\.invalid<\/span><span class="or-person-sub">Can open this Studio · hasn't opened it yet/);
  assert.match(h, /kit@harbor\.invalid<\/span><span class="or-person-sub">Invited · hasn't opened this Studio yet/);
  assert.equal(toHtml(canOpenList([])), "");
});

test("the people answer carries the e-mails already set up here", () => {
  assert.deepEqual(peopleOutcome({ people: [{ id: "p1", name: "Rosa" }], boundEmails: ["Rosa@Harbor.invalid"] }), { state: "ok", people: [{ id: "p1", name: "Rosa" }], bound: [ROSA] });
  assert.deepEqual(peopleOutcome({ people: [] }), { state: "ok", people: [] }, "an older host: no bound list, so no rows claimed");
});

test("a failed read says the full list couldn't be read, never 'Everyone…' over the viewer alone", () => {
  const h = toHtml(canOpenList([{ email: SAM, role: "collaborator", state: "admitted", you: true }], { unread: true }));
  assert.match(h, /role="note">The full list of who can open this Studio couldn't be read right now\. Reload to try again\.<\/p>/);
  assert.doesNotMatch(h, /Each one can answer what agents ask from the first time/, "never the whole-list line over the viewer alone");
  assert.match(h, /sam@harbor\.invalid \(you\)/, "what's known still shows");
  assert.match(toHtml(canOpenList([], { unread: true })), /couldn't be read right now/, "said even with no row to show");
});

test("the admitted viewer is always on the list, added when the door's list leaves them out; an evaluator isn't dropped", () => {
  const list = [{ email: ROSA, role: "owner", state: "admitted" }, { email: KIT, role: "evaluator", state: "admitted" }];
  const rows = canOpenRows({ everyone: list, bound: [], viewer: { email: SAM }, access: "collaborator" });
  assert.deepEqual(rows.map((x) => [x.email, x.role, x.you]), [[ROSA, "owner", false], [KIT, "evaluator", false], [SAM, "collaborator", true]]);
  assert.equal(canOpenRows({ everyone: list, bound: [], viewer: { email: KIT }, access: "evaluator" }).length, 2, "already listed: not added twice");
});
