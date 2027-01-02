// "Ask <agent>" (server/places/machineask.mjs + host.mjs studioAsk): a queue row to a seat on another of the person's machines, forwarded
// by home's Core with its nudge. Only a machine home lists, a seat that machine lists now, the verified actor, and exactly that row's shape.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createMachineAsk, askRow, ASK_TAG, AWORDS, ANSWER_ON_ROW, askBody, MAX_ASK } from "../server/places/machineask.mjs";

const fakeMachines = ({ list = [{ id: "box2", name: "Build box" }], agents = { box2: [{ seat: "lead@team" }] }, stale = false } = {}) => ({
  machines: async () => ({ machines: list }),
  agents: async (_get, id) => (agents[id] ? { status: 200, body: { machine: { id }, agents: agents[id], ...(stale ? { readAt: "2026-12-03T20:00:00Z" } : {}) } } : { status: 404, body: {} }),
});
async function ask({ path = "/box2", body = { seat: "lead@team", text: "Is the build green?" }, viewer = { actorEntityId: "maya" }, post = async () => ({ status: 201, body: { qitemId: "qitem-1" } }), method = "POST", machines } = {}) {
  const sent = [], out = {};
  const h = createMachineAsk({ machines: machines ?? fakeMachines() });
  const done = await h({ method }, {}, { path, viewer, readBody: async () => JSON.stringify(body),
    daemon: { get: async () => ({ status: 200, body: {} }), post: async (p, b) => { sent.push([p, b]); return post(p, b); } },
    json: (code, obj) => { out.code = code; out.body = obj; } });
  return { done, sent, ...out };
}

test("a seat home's Core lists: one queue row there, as the verified person, nudged, tagged studio-ask", async () => {
  const r = await ask();
  assert.equal(r.code, 200); assert.deepEqual(r.body, { ok: true, outcome: "sent", id: "qitem-1" });
  assert.deepEqual(r.sent, [["/api/queue/create", { hostId: "box2", destinationSession: "lead@team", sourceSession: "maya@external", body: askBody("Is the build green?"),
    summary: "Is the build green?", nudge: true, tags: [ASK_TAG] }]]);
  const local = await ask({ viewer: { actorSession: "owner@desk" } });
  assert.equal(local.sent[0][1].sourceSession, "owner@desk", "a local desk acts as its own seat");
});

test("never a machine or seat the page names alone, never empty or over-long", async () => {
  for (const [name, o, code, why] of [
    ["unlisted machine", { path: "/box9" }, 404, AWORDS.machine],
    ["bad id", { path: "/..%2f" }, 404, AWORDS.machine],
    ["a seat it doesn't list", { body: { seat: "qa@team", text: "x" } }, 409, AWORDS.seat("Build box")],
    ["a machine read only as last seen", { machines: fakeMachines({ stale: true }) }, 409, AWORDS.seat("Build box")],
    // A machine Core names nowhere: the Agents tree's own name for it (names.mjs pairedNameOf: its one rig), never "that machine".
    ["an unnamed machine's seat it doesn't list", { body: { seat: "qa@team", text: "x" }, machines: fakeMachines({ list: [{ id: "box2", name: "Unnamed machine", unnamed: true }], agents: { box2: [{ seat: "lead@team", rig: "fleeta" }] } }) }, 409, AWORDS.seat("fleeta")],
    ["no seat", { body: { text: "x" } }, 400, AWORDS.which],
    ["empty", { body: { seat: "lead@team", text: "   " } }, 400, AWORDS.empty],
    ["too long", { body: { seat: "lead@team", text: "x".repeat(4001) } }, 400, AWORDS.long],
  ]) { const r = await ask(o); assert.equal(r.code, code, name); assert.equal(r.body.why, why, name); assert.equal(r.sent.length, 0, name); }
  assert.equal((await ask({ method: "GET" })).code, 405);
  assert.equal((await ask({ path: "/box2/x" })).done, false, "not its route");
});

test("Core's answer: a refusal says nothing was sent; a timeout or 5xx is never 'sent'", async () => {
  assert.deepEqual((await ask({ post: async () => ({ status: 400, body: { error: "x" } }) })).body, { ok: false, outcome: "refused", why: AWORDS.refused });
  for (const status of [0, 502, 503]) assert.deepEqual((await ask({ post: async () => ({ status, body: null }) })).body, { ok: false, outcome: "unknown", why: AWORDS.unknown }, String(status));
});

test("host.mjs lets a queue create through only in exactly the Ask row's shape", async () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const def = src.slice(src.indexOf("const ASK_FIELDS"), src.indexOf("const daemonPost"));
  const identity = src.slice(src.indexOf("export const isPrincipal"), src.indexOf("const DOOR_WORDS")).replaceAll("export const ", "const ");
  const studioAsk = new Function(`${identity}\n${def}; return studioAsk;`)();
  const row = askRow({ hostId: "box2", seat: "lead@team", actor: "maya@external", text: "Is it green?\nDetails" });
  assert.equal(row.summary, "Is it green?");
  assert.equal(studioAsk("/api/queue/create", row), true);
  assert.equal(studioAsk("/api/queue/create", askRow({ hostId: "box2", seat: "lead@team", actor: "maya@external", text: "Hi", actedBy: "visitor@example.com" })), true, "the one acted-by tag naming who typed it");
  // Someone a door admits with no person and no email: the Ask goes, named exactly so; any other acted-by with a space is still refused.
  const longEmail = `${"p".repeat(64)}@${Array(3).fill("a".repeat(60)).join(".")}.test`;
  assert.equal(studioAsk("/api/queue/create", askRow({ hostId: "box2", seat: "lead@team", actor: "human@host", text: "Hi", actedBy: longEmail })), true, "an admitted long email uses the same metadata shape");
  const nobody = askRow({ hostId: "box2", seat: "lead@team", actor: "human@host", text: "Hi", actedBy: "Someone signed in to this Studio" });
  assert.deepEqual(nobody.tags, [ASK_TAG, "acted-by:Someone signed in to this Studio"]);
  assert.equal(studioAsk("/api/queue/create", nobody), true, "the door's no-person name goes through the gate");
  assert.equal(studioAsk("/api/queue/create", { ...nobody, tags: [ASK_TAG, "acted-by:Someone signed in to this Studio too"] }), false);
  for (const [name, b] of [
    ["another tag", { ...row, tags: ["decision-notice"] }], ["two tags", { ...row, tags: [ASK_TAG, "x"] }], ["three tags", { ...row, tags: [ASK_TAG, "acted-by:a@b", "acted-by:c@d"] }],
    ["an acted-by with a space", { ...row, tags: [ASK_TAG, "acted-by:a b"] }], ["no nudge", { ...row, nudge: false }],
    ["local", { ...row, hostId: "local" }], ["no host", (({ hostId, ...x }) => x)(row)], ["a park", { ...row, blockedOn: "x" }],
    ["a route", { ...row, returnRoute: "auto" }], ["a repo", { ...row, targetRepo: "/x" }], ["a bad seat", { ...row, destinationSession: "lead" }],
    ["too long", { ...row, body: "x".repeat(4001) }],
  ]) assert.equal(studioAsk("/api/queue/create", b), false, name);
  assert.equal(studioAsk("/api/queue/update", row), false);
  // The guard refuses everything else (studioTalk, the paired machines' one other narrow shape, sits beside it).
  assert.match(src, /!decisionNotice\(p, body\) && !studioAsk\(p, body\) && !wakeAsk\(p, body\) && !studioCorrection\(p, body\) && !talk && !linkStart\(p, body\) && !linkAttempt\(p, body\) && !decide && !linkForget\(p, body\) && !linkFeed\(p, body\) && !linkAccept\(p, body\) && !networkRequest\(p, body\) && !relayedAnswer\(p, body\) && !askOwnPersonWrite\(p, body\) && !answeredElsewhereWrite\(p, body\)\) return \{ status: 403/);   // + the link's two writes and Forget's; + a library's correction row (library-correction.test.mjs)
});

// An Ask's answer stayed in the agent's terminal and the request stayed pending (it tried a reply row a one-way
// link can't carry), so Work never showed the answer. The row now says the answer goes on the row, as its resolution, which Work reads.
test("an Ask row says where the answer goes, and the words plus that line fit Core's 4000", async () => {
  const row = askRow({ hostId: "box2", seat: "lead@team", actor: "maya@external", text: "What time zone is this machine in?" });
  assert.equal(row.body, `What time zone is this machine in?\n\n${ANSWER_ON_ROW}`);
  assert.equal(row.summary, "What time zone is this machine in?", "the summary is still the person's first line");
  assert.match(ANSWER_ON_ROW, /write it to a file \(not through a shell\), then run rig queue update <this request's id> --state done --closure-reason no-follow-on --resolution-file <that file>\./);
  assert.doesNotMatch(ANSWER_ON_ROW, /--resolution "/, "the answer never goes in double quotes, where backticks or $( ) would run");
  assert.match(ANSWER_ON_ROW, /If that rig has no --resolution-file, put the answer in single quotes after --resolution, writing each ' in it as '\\''\./, "an older rig still has a safe form");
  assert.match(ANSWER_ON_ROW, /No reply row is needed\./);
  assert.equal(MAX_ASK, 4000 - askBody("").length);
  assert.equal(askRow({ hostId: "b", seat: "l@t", actor: "m@external", text: "x".repeat(MAX_ASK) }).body.length, 4000, "the longest Ask the server takes is exactly Core's limit");
  const { ASK_MAX } = await import("../web/places/agents/machine-seat.mjs");
  assert.equal(ASK_MAX, MAX_ASK, "the page's box takes no more than the server does");
  const r = await ask({ body: { seat: "lead@team", text: "x".repeat(MAX_ASK + 1) } });
  assert.equal(r.code, 400); assert.equal(r.body.why, AWORDS.long);
  assert.match(AWORDS.long, new RegExp(`longer than ${MAX_ASK} characters`), "the refusal names the real limit");
});

test("someone admitted with no person of their own asks too: as the viewed person (else Core's person at the terminal), and the row carries who typed it", async () => {
  const sent = [], logs = [];
  const h = createMachineAsk({ machines: fakeMachines(), log: (l) => logs.push(l) });
  const run = async (viewer) => { const out = {}; await h({ method: "POST" }, {}, { path: "/box2", viewer, readBody: async () => JSON.stringify({ seat: "lead@team", text: "Is the build green?" }),
    daemon: { get: async () => ({ status: 200, body: {} }), post: async (p, b) => { sent.push(b); return { status: 201, body: { qitemId: "qitem-9" } }; } }, json: (code, obj) => { out.code = code; out.body = obj; } }); return out; };
  const r = await run({ entityId: "maya", actorEntityId: null, admittedEmail: "visitor@example.com" });
  assert.equal(r.code, 200, JSON.stringify(r.body)); assert.equal(sent.at(-1).sourceSession, "maya@external");
  assert.deepEqual(sent.at(-1).tags, [ASK_TAG, "acted-by:visitor@example.com"], "the other machine's row names who typed it");
  assert.match(logs.at(-1), /typed by visitor@example\.com/);
  assert.equal((await run({})).code, 200, "never 'Sign in first' for someone already signed in"); assert.equal(sent.at(-1).sourceSession, "human@host");
  assert.deepEqual(sent.at(-1).tags, [ASK_TAG], "nobody else to name");
  // The local route with no actor set: as the viewed person, the row naming this computer's person as who typed it.
  await run({ entityId: "maya", actorEntityId: null, actorSession: null, actorLocal: true });
  assert.deepEqual([sent.at(-1).sourceSession, sent.at(-1).tags], ["maya@external", [ASK_TAG, "acted-by:human@host"]]);
  // A verified person sends as themselves, with nothing extra.
  await run({ entityId: "maya", actorEntityId: "sam" }); assert.deepEqual([sent.at(-1).sourceSession, sent.at(-1).tags], ["sam@external", [ASK_TAG]]);
  assert.equal("who" in AWORDS, false);
});

// A sleeping agent's queue request (the Conversation's "Send as a queue request"): one row to this computer's own seat, in exactly its shape.
test("host.mjs lets a sleeping agent's queue request through only in its own shape: qitem-wake id, studio-ask and at most one valid acted-by, no hostId", () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const def = src.slice(src.indexOf("const WAKE_ASK_FIELDS"), src.indexOf("const studioAsk"));
  const identity = src.slice(src.indexOf("export const isPrincipal"), src.indexOf("const DOOR_WORDS")).replaceAll("export const ", "const ");
  const wakeAsk = new Function(`const ASK_TAG = "studio-ask";\n${identity}\n${def}; return wakeAsk;`)();
  const ok = { body: "Are you there?", destinationSession: "lead@team", nudge: true, qitemId: "qitem-wake-0123456789abcdef01234567", sourceSession: "maya@external", summary: "Are you there?", tags: ["studio-ask"] };
  assert.equal(wakeAsk("/api/queue/create", ok), true);
  // Who acted, beside the terminal's person, for someone admitted with no person of their own (CodeRabbit on #5747), as a held conversion.
  assert.equal(wakeAsk("/api/queue/create", { ...ok, sourceSession: "human@host", tags: ["studio-ask", "acted-by:guest@example.test"] }), true);
  for (const bad of [{ ...ok, hostId: "box2" }, { ...ok, qitemId: "qitem-held-0123456789abcdef" }, { ...ok, tags: ["studio-ask", "acted-by:two words"] },
    { ...ok, tags: ["studio-ask", "acted-by:a@b.test", "extra"] }, { ...ok, tags: ["other"] }, { ...ok, nudge: false }, { ...ok, body: "" }])
    assert.equal(wakeAsk("/api/queue/create", bad), false, JSON.stringify(bad).slice(0, 80));
  assert.equal(wakeAsk("/api/queue/update", ok), false);
});
