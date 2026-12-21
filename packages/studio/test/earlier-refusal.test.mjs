// An earlier session Core won't read: Core's own code reaches the page (session_not_for_node, record_unreadable, ...), so a refusal a retry
// can't change says so without "Try again", and only a passing failure keeps it. Core's read and its host read-through keep the code;
// Studio's relay dropped it, so every refusal read "Couldn't read … just now" with Try again.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { EARLIER_FOR_GOOD, SESSION_WORDS, earlierSaid } from "../web/places/agents/index.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {} };
const AGENTS = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", logicalId: "lead.orch", available: true, conversation: "conv-1", state: "running" }];

test("a paired agent's earlier session: Core's code is carried to the page; free text never is", async (t) => {
  let answer = [200, { messages: [] }];
  const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
    : verb === "remote/peer/work-builder@peerwork/earlier/01POLD" ? answer : [200, { messages: [] }] };
  const machines = { machines: async () => ({ machines: [{ id: "peer", name: "peerwork" }] }),
    agents: async (_get, id) => (id === "peer" ? { status: 200, body: { machine: { id }, agents: [{ seat: "work-builder@peerwork" }] } } : { status: 404, body: {} }) };
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) });
  const srv = http.createServer(h); await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); cfg.port = srv.address().port;
  const earlier = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/machines/peer/agents/${encodeURIComponent("work-builder@peerwork")}/earlier?session=01POLD`)).json();

  answer = [409, { error: "session_not_for_node", reason: "That earlier session isn't this agent's." }];
  assert.deepEqual(await earlier(), { ok: false, why: "That earlier session isn't this agent's.", error: "session_not_for_node" });
  answer = [409, { error: "record_unreadable", reason: "The record couldn't be read." }];
  assert.equal((await earlier()).error, "record_unreadable");
  // A relay that didn't answer carries no code: the page keeps Try again.
  answer = [502, { supported: true, result: "unavailable", reason: "This agent's earlier session couldn't be read." }];
  assert.equal("error" in (await earlier()), false);
  // Only a short code-shaped word: anything else is dropped.
  answer = [409, { error: "Not a code: <b>hi</b>", reason: "x" }];
  assert.equal("error" in (await earlier()), false);
});

test("the page: a refusal a retry can't change has no Try again; gone, unreadable and a missing code keep it", () => {
  assert.equal(SESSION_WORDS.cantOpen("lead"), "lead's earlier session can't be opened here.");
  for (const c of ["session_not_for_node", "record_identity_mismatch", "record_truncated", "unsupported_runtime", "invalid_session_ref", "invalid_since_bytes"]) assert.ok(EARLIER_FOR_GOOD.has(c), c);
  for (const c of ["record_unreadable", "record_gone"]) assert.equal(EARLIER_FOR_GOOD.has(c), false, `${c} keeps Try again`);
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const load = src.slice(src.indexOf("const load = async () => {"), src.indexOf("const toggle = () =>"));
  assert.match(load, /else \[err, retry\] = earlierSaid\(r, a\.name\);/, "every refusal is worded by earlierSaid");
  // Core kept no record: its own sentence, for good. The other definite refusals: can't be opened, for good.
  assert.deepEqual(earlierSaid({ ok: false, error: "unsupported_runtime" }, "lead"), ["lead's earlier session can't be opened here: no record of it was kept.", false]);
  for (const c of ["session_not_for_node", "record_identity_mismatch", "record_truncated", "invalid_session_ref", "invalid_since_bytes"]) assert.deepEqual(earlierSaid({ ok: false, error: c }, "lead"), ["lead's earlier session can't be opened here.", false], c);
  // Gone reads as gone ("no longer available"), not "just now", and keeps Try again (a record moved aside and put back reads again).
  assert.deepEqual(earlierSaid({ ok: false, error: "record_gone" }, "lead"), ["lead's earlier session is no longer available.", true]);
  assert.deepEqual(earlierSaid({ ok: false, gone: true }, "lead"), ["lead's earlier session is no longer available.", true]);
  // Everything else keeps Try again; an older relay that said not supported doesn't.
  for (const r of [{ ok: false, error: "record_unreadable" }, { ok: false }, null]) assert.deepEqual(earlierSaid(r, "lead"), ["Couldn't read lead's earlier session just now.", true], JSON.stringify(r));
  assert.deepEqual(earlierSaid({ ok: false, supported: false }, "lead"), ["Couldn't read lead's earlier session just now.", false]);
});
