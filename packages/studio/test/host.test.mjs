// The Studio UI host: identity on the server, capabilities from the backend, Ask about this, honest sends, static serving, the Files boundary.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost, viewerOf, filesBridge, registeredApps, projectAppOrigin, pageSec, accountLink, loadConfig, inlineDisposition } from "../server/host.mjs";
// uiCommit is "unknown" in the source (checkout or archive) and the real commit in a packaged copy: either reads as known here.
// uiBuild (the page's code by its content, server/host.mjs webBuildOf) is 16 hex; it's checked here and then left out of the exact shapes.
const withCommit = (j) => { assert.match(String(j?.uiBuild), /^[0-9a-f]{16}$/); const { uiBuild: _b, ...rest } = j; return { ...rest, ...(typeof j?.uiCommit === "string" && /^[0-9a-f]{40}$/.test(j.uiCommit) ? { uiCommit: "unknown" } : {}) }; };

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Northwind", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, paneGeometry: async () => null };   // never the real tmux in a test
const AGENTS = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", logicalId: "lead.orch", available: true, conversation: "conv-1", state: "running" },
  { key: "agent-bbb", seat: "dev-qa@team", runtime: "codex", logicalId: "build.qa", available: false, conversation: null, state: "stopped" }];
function fakeChat(log = [], send = () => [200, { result: "accepted", delivery: "delivered" }]) {
  return { handle: async (req, verb, body) => {
    log.push({ verb, method: req.method, headers: req.headers, body, owner: req.viewer?.owner });
    if (!req.viewer?.owner) return [403, { reason: "no" }];
    if (verb === "roster") return [200, { groups: [{ agents: AGENTS }] }];
    if (verb.endsWith("/curtain")) return [200, { text: "$ npm test\n✓ 14 passed" }];
    if (req.method === "POST") return send(body);
    return [200, { messages: [{ from: "user", text: "hi", at: "t1" }, { from: "agent", text: "hello", at: "t2" }] }];
  } };
}
// A served host (one trusted boundary, no local sign-in).
async function serve(t, cfg0, opts) {
  const cfg = { origins: [], dataDir: null, ...cfg0 };
  const h = await createHost(cfg, opts); const s = http.createServer(h); s.on("upgrade", h.upgrade);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  const port = s.address().port; cfg.port = port; const base = `http://127.0.0.1:${port}`;
  // The page's own requests: JSON with its own Origin on writes (fetch sets Host itself). No sign-in: the local user IS the primary user.
  return (p, init = {}) => fetch(base + p, { redirect: "manual", ...init, headers: { ...(init.method && init.method !== "GET" ? { "content-type": "application/json", origin: base } : {}), ...(init.headers ?? {}) } });
}

test("a local UI answers as the primary user with no sign-in step; the person is attribution, not a gate", () => {
  // admitted is the one fact; owner: true is the same fact under older Apps' box-chat name for it, never a role.
  assert.deepEqual(viewerOf({ headers: {} }, CFG), { admitted: true, owner: true, name: "Maya" });
  assert.deepEqual(viewerOf({ headers: {} }, { ...CFG, owner: null }), { admitted: true, owner: true, name: null });
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /viewer\??\.owner\b/, "nothing on the host reads viewer.owner (no wall can be rebuilt on it)");
});

test("the local page needs no sign-in; a foreign Host or Origin is still refused", async (t) => {
  const get = await serve(t, CFG, { boxChat: fakeChat() });
  // A Studio whose Core has no network bindings route (this fake, or an older Core): its network is unknown, never "No network".
  // home: false: this host has no Files root, so no folder for the Press, and Home stays hidden (network-only).
  assert.deepEqual(withCommit(await (await get("/api/studio/info")).json()), { ui: "@openrig/studio-ui", uiVersion: "0.0.1", uiCommit: "unknown", uiSchema: 1, carry: 1, workspace: "Northwind", lead: "lead@team", owner: true, localOnly: true, me: { name: "Maya" }, person: null, choosable: false, home: false, networkUnknown: true, rigs: true });   // rigs: a local Studio (Add a rig); owner: a label (the account menu says Owner), never a gate
  assert.equal((await get("/api/studio/agents")).status, 200);
  assert.equal((await get("/api/studio/agents/lead%40team/send", { method: "POST", body: "{}", headers: { origin: "https://evil.example" } })).status, 403);
});

// The team's saved time zone: info carries it for this machine's page (studio-ui.json owner.timeZone), only a zone Studio can use.
test("info names the team's saved time zone, and nothing when none is set or it isn't a zone", async (t) => {
  const zoneOf = async (owner) => (await (await (await serve(t, { ...CFG, owner }, { boxChat: fakeChat() }))("/api/studio/info")).json()).teamZone;
  assert.equal(await zoneOf({ name: "Maya", timeZone: "America/Los_Angeles" }), "America/Los_Angeles");
  for (const owner of [{ name: "Maya" }, { name: "Maya", timeZone: "Mars/Base" }, { name: "Maya", timeZone: "" }]) assert.equal(await zoneOf(owner), undefined, JSON.stringify(owner));
});

test("agents and their capabilities come from the backend: no conversation for an agent that isn't running", async (t) => {
  const get = await serve(t, CFG, { boxChat: fakeChat() });
  const info = await (await get("/api/studio/info")).json();
  assert.deepEqual(withCommit(info), { ui: "@openrig/studio-ui", uiVersion: "0.0.1", uiCommit: "unknown", uiSchema: 1, carry: 1, workspace: "Northwind", lead: "lead@team", owner: true, localOnly: true, me: { name: "Maya" }, person: null, choosable: false, home: false, networkUnknown: true, rigs: true });   // rigs: a local Studio (Add a rig); owner: a label (the account menu says Owner), never a gate
  const { agents } = await (await get("/api/studio/agents")).json();
  assert.deepEqual(agents.map((a) => [a.id, a.capabilities.conversation, a.capabilities.terminal]), [["lead@team", true, true], ["dev-qa@team", false, false]]);
  assert.deepEqual(agents.map((a) => a.conversationWhy ?? null), [null, "not-running"], "no conversation says why, so the tab can");
});

test("box-chat's can't-confirm read (terminal:true) reaches the page with its own sentence and the terminal flag; a plain failure stays as it was", async (t) => {
  const R = "OpenRig can't confirm this agent's conversation right now, so it isn't shown. Messages you send still reach it, and its Terminal shows what it's doing.";
  const chat = (answer) => ({ handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : answer });
  const get = await serve(t, CFG, { boxChat: chat([503, { result: "unavailable", terminal: true, reason: R }]) });
  const r = await get("/api/studio/agents/lead%40team/conversation");
  assert.equal(r.status, 503); assert.deepEqual(await r.json(), { ok: false, why: R, terminal: true });
  const plain = await serve(t, CFG, { boxChat: chat([503, { reason: "busy" }]) });
  assert.deepEqual(await (await plain("/api/studio/agents/lead%40team/conversation")).json(), { ok: false, why: "busy" }, "no terminal flag unless box-chat says so");
  // The page's fetch keeps the flag (web/shell/api.mjs), and the Agents page shows the sentence as is, with a Terminal link.
  const { api } = await import("../web/shell/api.mjs");
  const real = globalThis.fetch; globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, why: R, terminal: true }), { status: 503 });
  try { assert.deepEqual(await api("/x"), { ok: false, status: 503, terminal: true, why: R }); } finally { globalThis.fetch = real; }
  const page = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.ok(page.includes('render(r.ok === false && r.terminal === true') && page.includes('${a.capabilities?.terminal ? html` <a class="lnk" href=${ctx.href({ agent: a.id, tab: "term" })}>Terminal →</a>` : nothing}'), "the sentence without the prefix, and a Terminal link only where the agent has a Terminal");
});

test("a person's answer handed to an agent reads You, their name or Someone in the Conversation; never the customer id", async (t) => {
  // "HANDOFF FROM CUS-EXAMPLE0000002 · cus-example0000002@external answered: …".
  const env = (from, summary) => `From: ${from}\nTo: lead@team\nSent: 01-05 10:00Z · gen 0a1b2c3d\n---\nQueue handoff: qitem-20260105100000-0000000000000001 - check your queue. Summary: ${summary}\n---\n↩ Reply: rig send ${from} "..."`;
  const MSGS = [{ from: "user", text: env("maya@external", "maya@external answered: Choose the cover"), at: "t1" },
    { from: "user", text: env("sam@external", "sam@external answered: Choose the review format"), at: "t2" },
    { from: "user", text: env("cus-example0000002@external", "cus-example0000002@external answered: Choose how quotation approval appears"), at: "t3" },
    { from: "user", text: env("workshop-build@team", "Pick up the zine"), at: "t4" }];
  const chat = (viewer) => ({ handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [200, { viewer, messages: MSGS.map((m) => ({ ...m })) }] });
  const fetchImpl = async (u) => String(u).includes("/api/gateway/connections") ? Response.json({ humans: [{ entityId: "maya", displayName: "Maya", address: "maya@external" }, { entityId: "sam", displayName: "Sam" }] }) : new Response("{}", { status: 404 });
  const get = await serve(t, CFG, { boxChat: chat({ address: "maya@external", human: { address: "maya@external" } }), fetchImpl });
  const shown = (await (await get("/api/studio/agents/lead%40team/conversation")).json()).messages.map((m) => [m.sender, m.text]);
  assert.deepEqual(shown, [["you", "You answered: Choose the cover"], ["Sam", "Sam answered: Choose the review format"],
    ["Someone", "Someone answered: Choose how quotation approval appears"], ["workshop-build", "Pick up the zine"]]);
  assert.ok(!JSON.stringify(shown).includes("cus-example0000002"), "the customer id never reaches the page");
  // An agent's (a member's) address goes with its name, for its tooltip (CodeRabbit on #5734); a person's @external id never does.
  const all = (await (await get("/api/studio/agents/lead%40team/conversation")).json()).messages;
  assert.deepEqual(all.map((m) => m.address ?? null), [null, null, null, "workshop-build@team"]);
  // A person's address in its relayed form (name@external@<host>, PERSON_FROM's) never reaches the page either (CodeRabbit on #5734).
  const relayed = { from: "user", text: env("maya@external@host-home", "A note from home"), at: "t5" };
  const chat2 = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [200, { viewer: { address: "maya@external" }, messages: [...MSGS, relayed].map((m) => ({ ...m })) }] };
  const get2 = await serve(t, CFG, { boxChat: chat2, fetchImpl });
  const withRelayed = (await (await get2("/api/studio/agents/lead%40team/conversation")).json()).messages;
  assert.ok(!JSON.stringify(withRelayed.map((m) => m.address ?? "")).includes("@external"), "no person form, relayed or not");
  assert.ok(!JSON.stringify(all.map((m) => m.address ?? "")).includes("@external"));
});

test("a Studio with one person (no sign-in, no Viewing as pick): that person's own sends read 'You', never their login name", async (t) => {
  // A fresh Core registers its installing person as owner, named by the login when the account has no full name ("jdoe"). With no
  // sign-in everyone at this port acts as Core's only person, so that person's sends are this viewer's, even when box-chat named no binding.
  const MSGS = [{ from: "user", text: "Turn on Observatory.", at: "t1", by: "owner@external" }, { from: "agent", text: "On.", at: "t2" }];
  const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [200, { viewer: { address: "maya@team" }, messages: MSGS.map((m) => ({ ...m })) }] };
  const one = async (u) => String(u).includes("/api/gateway/connections") ? Response.json({ humans: [{ entityId: "owner", displayName: "jdoe", address: "owner@external" }] }) : new Response("{}", { status: 404 });
  const get = await serve(t, CFG, { boxChat: chat, fetchImpl: one });
  assert.deepEqual((await (await get("/api/studio/agents/lead%40team/conversation")).json()).messages.map((m) => [m.text, m.by ?? m.byName ?? null]),
    [["Turn on Observatory.", "you"], ["On.", null]]);
  // The configured person stands for this port's owner the same way.
  const two = async (u) => String(u).includes("/api/gateway/connections") ? Response.json({ humans: [{ entityId: "owner", displayName: "jdoe", address: "owner@external" }, { entityId: "sam", displayName: "Sam" }] }) : new Response("{}", { status: 404 });
  const get2 = await serve(t, { ...CFG, person: "owner" }, { boxChat: chat, fetchImpl: two });
  assert.deepEqual((await (await get2("/api/studio/agents/lead%40team/conversation")).json()).messages.map((m) => m.by ?? m.byName ?? null), ["you", null]);
});

test("that one person's sends read 'You' in every page of a conversation: the newest window, a page back with or without its token, a page forward", async (t) => {
  const GEN = "0123456789abcdef";
  const MSGS = [{ from: "user", text: "Turn on Observatory.", at: "t1", by: "owner@external" }, { from: "agent", text: "On.", at: "t2" }];
  const chat = (token) => ({ handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }]
    : [200, { viewer: { address: "maya@team" }, ...(token ? { generation: GEN } : {}), messages: MSGS.map((m) => ({ ...m })) }] });
  const one = async (u) => String(u).includes("/api/gateway/connections") ? Response.json({ humans: [{ entityId: "owner", displayName: "jdoe", address: "owner@external" }] }) : new Response("{}", { status: 404 });
  const who = async (get, q) => ((await (await get(`/api/studio/agents/lead%40team/conversation${q}`)).json()).messages ?? []).map((m) => m.by ?? m.byName ?? null);
  const get = await serve(t, CFG, { boxChat: chat(true), fetchImpl: one });
  for (const q of ["", `?before=9000&generation=${GEN}`, `?forward=10&generation=${GEN}`]) assert.deepEqual(await who(get, q), ["you", null], q || "newest");
  const tokenless = await serve(t, CFG, { boxChat: chat(false), fetchImpl: one });
  for (const q of ["?before=9000", "?forward=10"]) assert.deepEqual(await who(tokenless, q), ["you", null], `${q} without a token`);
  // Several people and none chosen: nobody is assumed in any page; each send reads as its person's name.
  const two = async (u) => String(u).includes("/api/gateway/connections") ? Response.json({ humans: [{ entityId: "owner", displayName: "jdoe", address: "owner@external" }, { entityId: "sam", displayName: "Sam" }] }) : new Response("{}", { status: 404 });
  const many = await serve(t, CFG, { boxChat: chat(true), fetchImpl: two });
  for (const q of ["", `?before=9000&generation=${GEN}`, `?forward=10&generation=${GEN}`]) assert.deepEqual(await who(many, q), ["jdoe", null], q || "newest");
});

// The page tells its own queue request's arrival by the hand-off's queue id, so that id reaches it (CodeRabbit on #5747).
test("a hand-off in the Conversation carries its queue id", async (t) => {
  const id = "qitem-wake-0123456789abcdef01234567";
  const MSGS = [{ from: "user", text: `From: maya@external\nTo: lead@team\nSent: 01-05 10:00Z · gen 0a1b2c3d\n---\nQueue handoff: ${id} - check your queue. Summary: Are you there?\n---\n↩ Reply: rig send maya@external "..."`, at: "t1" }];
  const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [200, { messages: MSGS.map((m) => ({ ...m })) }] };
  const get = await serve(t, CFG, { boxChat: chat, fetchImpl: async () => new Response("{}", { status: 404 }) });
  const m = (await (await get("/api/studio/agents/lead%40team/conversation")).json()).messages[0];
  assert.equal(m.handoff, true); assert.equal(m.qitemId, id);
});

test("box-chat's own-send marks: 'You' only from this viewer's own human binding; names for people; the customer seat is nobody's 'You'", async (t) => {
  // The send log marks turns by the address the send was made as. Maya is human-bound; 'cus@ws' is the customer seat that the local page
  // sends as.
  const MSGS = [{ from: "user", text: "Maya's", at: "t1", by: "maya@external" }, { from: "user", text: "Sam's", at: "t2", by: "sam@external" },
    { from: "user", text: "Customer seat's", at: "t3", by: "cus@ws" }, { from: "user", text: "Typed in the terminal", at: "t4" },
    { from: "user", text: "Nobody we know", at: "t5", by: "zed@external" }, { from: "agent", text: "ok", at: "t6" }];
  const seen = [];
  const chat = (viewer) => ({ handle: async (req, verb) => {
    if (verb === "roster") return [200, { groups: [{ agents: AGENTS }] }];
    seen.push({ email: req.viewer?.email ?? null, local: req.viewer?.localPrimary === true });
    return [200, { viewer, messages: MSGS.map((m) => ({ ...m })) }];
  } });
  const fetchImpl = async (u) => String(u).includes("/api/gateway/connections") ? Response.json({ humans: [{ entityId: "maya", displayName: "Maya", address: "maya@external" }, { entityId: "sam", displayName: "Sam" }] }) : new Response("{}", { status: 404 });
  const labels = async (viewer, headers = {}) => {
    const get = await serve(t, CFG, { boxChat: chat(viewer), fetchImpl });
    return (await (await get("/api/studio/agents/lead%40team/conversation", { headers })).json()).messages.map((m) => [m.text, m.by ?? m.byName ?? null]);
  };
  // Maya, human-bound: her own reads "You", Sam's his name; the customer seat, the terminal and an unknown sender stay unmarked.
  assert.deepEqual(await labels({ address: "maya@external", human: { address: "maya@external" } }),
    [["Maya's", "you"], ["Sam's", "Sam"], ["Customer seat's", null], ["Typed in the terminal", null], ["Nobody we know", null], ["ok", null]]);
  assert.deepEqual(seen.at(-1), { email: null, local: true }, "the read is made as the same viewer a send is");
  // The local owner (no binding, answered with the customer seat): nobody's send is "You", not even the customer seat's, since anyone
  // unbound sends as it too. Maya and Sam still read as their names.
  assert.deepEqual(await labels({ address: "cus@ws" }),
    [["Maya's", "Maya"], ["Sam's", "Sam"], ["Customer seat's", null], ["Typed in the terminal", null], ["Nobody we know", null], ["ok", null]]);
  // An identity header a client sends changes nothing: the same.
  assert.deepEqual((await labels({ address: "cus@ws" }, { "x-forwarded-email": "not-verified@example.invalid" })).slice(0, 3), [["Maya's", "Maya"], ["Sam's", "Sam"], ["Customer seat's", null]]);
  // Every send box-chat marked is the person's (sent), named or not, so the page never folds it into a seat's start; the terminal's isn't marked.
  const get2 = await serve(t, CFG, { boxChat: chat({ address: "cus@ws" }), fetchImpl });
  assert.deepEqual((await (await get2("/api/studio/agents/lead%40team/conversation")).json()).messages.map((m) => [m.text, m.sent === true]),
    [["Maya's", true], ["Sam's", true], ["Customer seat's", true], ["Typed in the terminal", false], ["Nobody we know", true], ["ok", false]]);
  const page = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.ok(page.includes('m.from === "me" ? (m.by === "you" ? "You" : m.byName ? m.byName : mine)'), "the page says You, or the name, else its own words");
  const { tileMessages } = await import("../web/places/agents/wall.mjs"), { toHtml } = await import("./browser/tpl-string.mjs");
  const tiles = toHtml(tileMessages({ name: "lead" }, [{ from: "me", text: "a", by: "you" }, { from: "me", text: "b", byName: "Sam" }, { from: "me", text: "c" }]));
  assert.deepEqual([...tiles.matchAll(/<span class="lab lab2">([^<]*)<\/span>/g)].map((x) => x[1]), ["You", "Sam", "To lead"], "the wall: one rule with the Conversation");
});

test("a conversation is read with the agent's own conversation identity", async (t) => {
  const log = []; const get = await serve(t, CFG, { boxChat: fakeChat(log) });
  const c = await (await get("/api/studio/agents/lead%40team/conversation")).json();
  assert.deepEqual(c.messages, [{ from: "me", text: "hi", at: "t1" }, { from: "agent", text: "hello", at: "t2" }]);
  assert.equal(log.at(-1).headers["x-openrig-conversation"], "conv-1");
  assert.equal((await get("/api/studio/agents/nobody%40team/conversation")).status, 404);
});

test("Ask about this: the message carries one reference line, in the same conversation", async (t) => {
  const log = []; const post = await serve(t, CFG, { boxChat: fakeChat(log) });
  const r = await post("/api/studio/agents/lead%40team/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Is that timing?", about: { item: "qitem-20261114000000-abcdef12", ref: "NWX-0142", title: "Approve the checkout flow" } }) });
  assert.deepEqual(await r.json(), { delivered: true, outcome: "delivered" });
  const sent = log.at(-1).body;
  assert.equal(sent.text, "About NWX-0142 (qitem-20261114000000-abcdef12): Approve the checkout flow\n\nIs that timing?");
  assert.equal(sent.conversation, "conv-1");
  // A malformed item id is dropped, never forwarded.
  await post("/api/studio/agents/lead%40team/send", { method: "POST", body: JSON.stringify({ text: "x", about: { item: "../../etc" } }) });
  assert.equal(log.at(-1).body.text, "x");
});

test("Ask about a proposed slice: one reference line with its folder's absolute path, read back as that slice", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sui-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, "missions", "m1", "slices", "02-sharing");
  const log = []; let said = null;
  const chat = { handle: async (req, verb, body) => {
    log.push({ verb, method: req.method, body });
    if (verb === "roster") return [200, { groups: [{ agents: AGENTS }] }];
    if (req.method === "POST") { said = body.text; return [200, { result: "accepted", delivery: "delivered" }]; }
    return [200, { messages: said ? [{ from: "user", text: said, at: "t1" }, { from: "agent", text: "On it.", at: "t2" }] : [] }];
  } };
  const post = await serve(t, { ...CFG, roots: { work: dir } }, { boxChat: chat });
  const send = (about, text = "Can you plan this?") => post("/api/studio/agents/lead%40team/send", { method: "POST", body: JSON.stringify({ text, about }) });
  const r = await send({ kind: "slice", folder: { root: "work", path: "missions/m1/slices/02-sharing" }, title: "Sharing\nwith a friend" });
  assert.deepEqual(await r.json(), { delivered: true, outcome: "delivered" });
  assert.equal(said, `About proposed slice (${folder}): Sharing with a friend\n\nCan you plan this?`, "absolute folder, one-line title");
  const c = await (await post("/api/studio/agents/lead%40team/conversation")).json();
  assert.deepEqual(c.messages[0], { from: "me", text: "Can you plan this?", at: "t1", about: { kind: "slice", file: { root: "work", path: "missions/m1/slices/02-sharing" }, title: "Sharing with a friend" } });
  assert.deepEqual(c.messages[1], { from: "agent", text: "On it.", at: "t2" });
  // Never forwarded: outside the root, an unknown or inherited root, an absolute path, a parenthesis (it wouldn't read back), no path.
  for (const folder of [{ root: "work", path: "../etc" }, { root: "work", path: "a/../../etc" }, { root: "nope", path: "x" }, { root: "constructor", path: "x" },
    { root: "work", path: "/etc" }, { root: "work", path: "a (b)" }, { root: "work", path: "" }, null]) {
    said = null; await send({ kind: "slice", folder, title: "x" }, "y");
    assert.equal(said, "y", JSON.stringify(folder));
  }
  // A proposed release reads the same way; any other kind isn't forwarded.
  await send({ kind: "release", folder: { root: "work", path: "missions/m1" }, title: "Spring launch" }, "Plan it?");
  assert.equal(said, `About proposed release (${path.join(dir, "missions", "m1")}): Spring launch\n\nPlan it?`);
  assert.deepEqual((await (await post("/api/studio/agents/lead%40team/conversation")).json()).messages[0].about, { kind: "release", file: { root: "work", path: "missions/m1" }, title: "Spring launch" });
  await send({ kind: "mission", folder: { root: "work", path: "missions/m1" }, title: "x" }, "w"); assert.equal(said, "w");
  // An item reference still wins and still reads back as the item.
  await send({ item: "qitem-20261114000000-abcdef12", ref: "NWX-1", title: "T" }, "z");
  assert.equal(said, "About NWX-1 (qitem-20261114000000-abcdef12): T\n\nz");
});

test("an unconfirmed send is reported as unknown (it may have arrived), a refusal as not sent", async (t) => {
  let answer = [503, { result: "unknown", reason: "Delivery isn't confirmed. Check the same conversation before sending again." }];
  const post = await serve(t, CFG, { boxChat: fakeChat([], () => answer) });
  const send = () => post("/api/studio/agents/lead%40team/send", { method: "POST", body: JSON.stringify({ text: "hi" }) });
  assert.deepEqual(await (await send()).json(), { delivered: false, unknown: true, why: "Delivery isn't confirmed. Check the same conversation before sending again." });
  answer = [409, { result: "refused", reason: "The agent's conversation changed. Refresh before sending; your text is kept." }];
  const r = await send(); assert.equal(r.status, 409); const rj = await r.json(); assert.equal(rj.ok, false); assert.equal(rj.waiting, undefined, "an ordinary refusal isn't 'waiting'");
  // The seat is at its own prompt (Core's needs-input / selection_prompt), so the page can say where to answer it.
  for (const body of [{ result: "needs_input", reason: "The target is waiting for input" }, { needsInput: true, reason: "x" }, { code: "selection_prompt", reason: "x" }]) {
    answer = [409, body]; const w = await (await send()).json(); assert.equal(w.ok, false); assert.equal(w.waiting, true, JSON.stringify(body));
  }
});

test("a send the agent's typing guard holds says why and whether it waits, and can be cancelled before it's typed", async (t) => {
  let answer = [409, { result: "held", code: "draft_input_busy", heldId: "guard-send-0b1c2d3e-aaaa", waits: true, reason: "OpenRig is holding it because it has unsent text in its input." }];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(String(url)).pathname; calls.push({ p, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : null });
    if (p.startsWith("/api/seat/retire-held-message/")) return new Response(JSON.stringify(p.endsWith("gone0000") ? { error: "not held" } : { ok: true }), { status: p.endsWith("gone0000") ? 404 : 200 });
    return new Response(JSON.stringify({ error: "qitem_not_found" }), { status: 404 });
  };
  const post = await serve(t, CFG, { boxChat: fakeChat([], () => answer), fetchImpl });
  const send = () => post("/api/studio/agents/lead%40team/send", { method: "POST", body: JSON.stringify({ text: "hi" }) });
  const r = await send(); assert.equal(r.status, 409);
  assert.deepEqual(await r.json(), { ok: false, held: true, waits: true, code: "draft_input_busy", heldId: "guard-send-0b1c2d3e-aaaa", why: "OpenRig is holding it because it has unsent text in its input." });
  // Not Core's held-id shape: never passed on. Not waiting (nothing replays it): waits false.
  answer = [409, { result: "held", heldId: "../../x", waits: false, reason: "OpenRig held it because it's waiting on a question." }];
  const nw = await (await send()).json(); assert.equal(nw.held, true); assert.equal(nw.waits, false); assert.equal(nw.heldId, undefined);
  // A message about an item carries its reference line; a held one hands the line back, so a queue request keeps what "this" is.
  answer = [409, { result: "held", code: "draft_input_busy", heldId: "guard-send-0b1c2d3e-bbbb", waits: true, reason: "held" }];
  const about = await (await post("/api/studio/agents/lead%40team/send", { method: "POST", body: JSON.stringify({ text: "is this right?", about: { item: "qitem-20261227000000-abcd", title: "The plan" } }) })).json();
  assert.match(about.about ?? "", /^About \(qitem-20261227000000-abcd\): The plan\n\n$/);
  // Cancel: Core's retire of exactly that held message, with a reason and nothing else.
  const cancel = (heldId) => post("/api/studio/agents/lead%40team/held", { method: "POST", body: JSON.stringify({ heldId }) });
  const c = await cancel("guard-send-0b1c2d3e-aaaa"); assert.equal(c.status, 200); assert.deepEqual(await c.json(), { ok: true });
  const retire = calls.findLast(c => c.p.startsWith("/api/seat/retire-held-message/"));
  assert.equal(retire.p, "/api/seat/retire-held-message/lead%40team/guard-send-0b1c2d3e-aaaa"); assert.equal(retire.method, "POST");
  assert.deepEqual(Object.keys(retire.body), ["reason"]);
  assert.equal((await cancel("../../etc/passwd")).status, 400, "only a held message's id");
  const gone = await cancel("guard-send-gone0000"); assert.equal(gone.status, 404); assert.equal((await gone.json()).ok, false);
});

test("a held send can go as a queue request instead: Core lets the held one go first, then one studio-ask row to this seat", async (t) => {
  const calls = []; let retireStatus = 200, createStatus = 201, heldState = "delivered";
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(String(url)).pathname; calls.push({ p, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : null });
    if (p.startsWith("/api/seat/retire-held-message/")) return retireStatus === 4040 ? new Response("404 Not Found", { status: 404 })
      : new Response(JSON.stringify(retireStatus === 200 ? { ok: true } : { error: "no" }), { status: retireStatus });
    if (p.startsWith("/api/seat/held-messages/")) return new Response(JSON.stringify({ entry: { deliveryState: heldState } }), { status: 200 });
    if (p === "/api/queue/create") return new Response(JSON.stringify(createStatus < 300 ? { qitemId: JSON.parse(init.body).qitemId } : createStatus === 4090 ? { error: "qitem_id_reuse" } : { error: "no" }), { status: createStatus === 4090 ? 409 : createStatus });
    return new Response("null", { status: 404 });
  };
  const post = await serve(t, CFG, { boxChat: fakeChat(), fetchImpl });
  const ask = (body) => post("/api/studio/agents/lead%40team/held", { method: "POST", body: JSON.stringify({ heldId: "guard-send-0b1c2d3e-aaaa", as: "request", ...body }) });
  const r = await ask({ text: "  Look at the failing test.\nThen tell me.  " }); assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, request: "qitem-held-0b1c2d3e-aaaa" });
  const [retire, create] = calls.slice(-2);
  assert.equal(retire.p, "/api/seat/retire-held-message/lead%40team/guard-send-0b1c2d3e-aaaa", "the held one goes first, so it can't also be typed");
  assert.match(retire.body.reason, /queue request instead, from Studio, by maya@team\./, "the retire names who did it");
  assert.equal(create.p, "/api/queue/create");
  assert.deepEqual(Object.keys(create.body).sort(), ["body", "destinationSession", "nudge", "qitemId", "sourceSession", "summary", "tags"]);
  assert.equal(create.body.sourceSession, "maya@team", "filed as the person acting here (the places' rule), never human@host");
  assert.equal(create.body.qitemId, "qitem-held-0b1c2d3e-aaaa", "its id comes from the held message's, so a second press gets the same row");
  assert.equal(create.body.destinationSession, "lead@team"); assert.deepEqual(create.body.tags, ["studio-ask"]); assert.equal(create.body.nudge, true);
  assert.equal(create.body.body, "Look at the failing test.\nThen tell me."); assert.equal(create.body.summary, "Look at the failing test.");
  // No words, or too many: nothing is let go.
  const before = calls.length;
  assert.equal((await ask({ text: "  " })).status, 400); assert.equal((await ask({ text: "x".repeat(4001) })).status, 400);
  assert.equal(calls.length, before, "a refused request lets nothing go");
  // Already typed (Core's 409) or not held here (404): no row.
  retireStatus = 409; heldState = "delivered"; const went = await ask({ text: "x" }); assert.equal(went.status, 409); assert.equal((await went.json()).went, true);
  retireStatus = 404; assert.equal((await ask({ text: "x" })).status, 404);
  assert.ok(!calls.slice(before).some((c) => c.p === "/api/queue/create"), "no request for a message that isn't held");
  // Let go, but the row refused: retired, so the page gives the words back; a 5xx may have filed it: unknown, no words back.
  retireStatus = 200; createStatus = 400; const back = await (await ask({ text: "x" })).json(); assert.equal(back.retired, true); assert.equal(back.unknown, undefined);
  createStatus = 503; const unk = await (await ask({ text: "x" })).json(); assert.equal(unk.retired, true); assert.equal(unk.unknown, true);
  // Another tab already filed it (the same id, another sender): it's in the queue.
  createStatus = 4090; assert.deepEqual(await (await ask({ text: "x" })).json(), { ok: true, request: "qitem-held-0b1c2d3e-aaaa" });
  // A Core without the retire route answers a bare 404: not "no longer waiting".
  retireStatus = 4040; const old = await ask({ text: "x" }); assert.equal(old.status, 502); assert.match((await old.json()).why, /can't do that for a held message yet/);
});

test("a held message's Cancel reads Core's real retirement answer: one already sent as a queue request isn't 'cancelled', and a 409 is 'already went' only when it did", async (t) => {
  // Core's own shapes: POST retire-held-message answers { entry, effect }, the entry as it now is (an already-retired one unchanged, with its
  // earlier reason); any refusal is a 409 with Core's error; GET held-messages?id= answers { entry } with its deliveryState.
  let retired = null, refuse = null, state = "retained", stateRead = 200, queueRead = 0;
  const filed = new Set();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url)), p = u.pathname;
    if (p.startsWith("/api/seat/retire-held-message/")) {
      if (refuse) return new Response(JSON.stringify({ error: refuse }), { status: 409 });
      const reason = JSON.parse(init.body).reason; retired ??= reason;
      return new Response(JSON.stringify({ entry: { outboxId: p.split("/").pop(), deliveryState: "retired", retiredBy: "studio", retirementReason: retired }, effect: "Retired from active quota; evidence preserved." }), { status: 200 });
    }
    if (p.startsWith("/api/seat/held-messages/")) return stateRead !== 200 ? new Response(JSON.stringify({ error: "x" }), { status: stateRead })
      : new Response(JSON.stringify({ entry: { outboxId: u.searchParams.get("id"), deliveryState: state } }), { status: 200 });
    if (p === "/api/queue/create") { const id = JSON.parse(init.body).qitemId; filed.add(id); return new Response(JSON.stringify({ qitemId: id }), { status: 201 }); }
    // Core's GET /api/queue/:qitemId: 200 for a filed request, 404 qitem_not_found otherwise; queueRead forces an unreadable answer.
    if (p.startsWith("/api/queue/qitem-")) { const id = p.split("/").pop(); return queueRead ? new Response("{}", { status: queueRead })
      : filed.has(id) ? new Response(JSON.stringify({ qitemId: id }), { status: 200 }) : new Response(JSON.stringify({ error: "qitem_not_found" }), { status: 404 }); }
    return new Response("null", { status: 404 });
  };
  const post = await serve(t, CFG, { boxChat: fakeChat(), fetchImpl });
  const held = (body) => post("/api/studio/agents/lead%40team/held", { method: "POST", body: JSON.stringify({ heldId: "guard-send-0b1c2d3e-aaaa", ...body }) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  // Cancelled here, now: cancelled.
  assert.deepEqual(await held({}), { status: 200, ok: true });
  // Another tab sent it as a queue request first (or this one did and its answer was lost); then Cancel: it says it was filed, never cancelled.
  retired = null; assert.deepEqual(await held({ as: "request", text: "look" }), { status: 200, ok: true, request: "qitem-held-0b1c2d3e-aaaa" });
  assert.deepEqual(await held({}), { status: 200, ok: true, converted: true, request: "qitem-held-0b1c2d3e-aaaa" });
  // The conversion's retire reason is written before its request is filed: without the request (refused, never filed) it's retired and
  // not in the queue; when the request can't be read, not known.
  filed.clear(); assert.deepEqual(await held({}), { status: 502, ok: false, retired: true, unknown: true }, "the reason says converted, no request yet, and no refusal seen: it may still be being filed");
  queueRead = 503; assert.deepEqual(await held({}), { status: 502, ok: false, retired: true, unknown: true }, "the request can't be read"); queueRead = 0;
  // Taken off some other way (the CLI): said as taken off, not cancelled here.
  retired = "Retired by hand."; assert.deepEqual(await held({}), { status: 200, ok: true, taken: true });
});

test("a held message's Cancel that Core refused says what the message's own record shows: only delivered is final", async (t) => {
  let state = "retained", stateRead = 200;
  const fetchImpl = async (url) => {
    const u = new URL(String(url)), p = u.pathname;
    if (p.startsWith("/api/seat/retire-held-message/")) return new Response(JSON.stringify({ error: "Only retained messages can be retired." }), { status: 409 });
    if (p.startsWith("/api/seat/held-messages/")) return stateRead !== 200 ? new Response(JSON.stringify({ error: "x" }), { status: stateRead })
      : new Response(JSON.stringify({ entry: { outboxId: u.searchParams.get("id"), deliveryState: state } }), { status: 200 });
    return new Response("null", { status: 404 });
  };
  const post = await serve(t, CFG, { boxChat: fakeChat(), fetchImpl });
  const held = () => post("/api/studio/agents/lead%40team/held", { method: "POST", body: JSON.stringify({ heldId: "guard-send-0b1c2d3e-aaaa" }) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  // Core's error text goes to the host's log, never the page. Core's held retry goes retained -> pending -> sending (-> failed) -> retained,
  // so only delivered is final; indeterminate may be on its way; the rest keep the bubble.
  for (const [s, out] of [["delivered", { went: true }], ["indeterminate", { onWay: true }], ["failed", { unknown: true }], ["sending", { unknown: true }], ["pending", { unknown: true }], ["retained", { unknown: true }]]) {
    state = s; assert.deepEqual(await held(), { status: 409, ok: false, ...out }, s);
  }
  stateRead = 500; assert.deepEqual(await held(), { status: 409, ok: false, unknown: true }, "a record that can't be read keeps the bubble");
});

test("a held message's Cancel offers the words back for a missing request only when this Studio saw that request refused", async (t) => {
  let createStatus = 400;
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(String(url)).pathname;
    if (p.startsWith("/api/seat/retire-held-message/")) return new Response(JSON.stringify({ entry: { deliveryState: "retired", retirementReason: "Sent as a queue request instead, from Studio, by maya@team." } }), { status: 200 });
    if (p === "/api/queue/create") return new Response(JSON.stringify({ error: "no" }), { status: createStatus });
    if (p.startsWith("/api/queue/qitem-")) return new Response(JSON.stringify({ error: "qitem_not_found" }), { status: 404 });
    return new Response("null", { status: 404 });
  };
  const post = await serve(t, CFG, { boxChat: fakeChat(), fetchImpl });
  const held = (heldId, body = {}) => post("/api/studio/agents/lead%40team/held", { method: "POST", body: JSON.stringify({ heldId, ...body }) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  // Another tab converted it and its request is still on its way (none filed yet, no refusal): not confirmed, never a second send.
  assert.deepEqual(await held("guard-send-0b1c2d3e-pend"), { status: 502, ok: false, retired: true, unknown: true });
  // This Studio saw the conversion refused: the words come back (Not sent, with Retry).
  const refused = await held("guard-send-0b1c2d3e-refu", { as: "request", text: "x" }); assert.equal(refused.retired, true); assert.equal(refused.unknown, undefined);
  assert.deepEqual(await held("guard-send-0b1c2d3e-refu"), { status: 502, ok: false, retired: true });
});

test("a refusal settles a Cancel only until the next conversion: one still being filed, or one that may have filed, reads not confirmed", async (t) => {
  // Core files one request per held message (qitem_id_reuse for a second); the queue read finds it once filed.
  const filed = new Set();
  /** @type {Array<(status: number) => void>} */ const pendingCreates = [];
  let createMode = "refuse";
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(String(url)).pathname;
    if (p.startsWith("/api/seat/retire-held-message/")) return new Response(JSON.stringify({ entry: { deliveryState: "retired", retirementReason: "Sent as a queue request instead, from Studio, by maya@team." } }), { status: 200 });
    if (p === "/api/queue/create") {
      const id = JSON.parse(init.body).qitemId;
      if (createMode === "refuse") return new Response(JSON.stringify({ error: "no" }), { status: 400 });
      if (createMode === "down") return new Response(JSON.stringify({ error: "x" }), { status: 503 });
      // Held open until the test settles it, as a slow filing from another tab.
      const status = await new Promise((ok) => pendingCreates.push(ok));
      if (status === 201) { if (filed.has(id)) return new Response(JSON.stringify({ error: "qitem_id_reuse" }), { status: 409 }); filed.add(id); }
      return new Response(JSON.stringify(status === 201 ? { qitemId: id } : { error: "no" }), { status });
    }
    if (p.startsWith("/api/queue/qitem-")) { const id = p.split("/").pop(); return filed.has(id) ? new Response(JSON.stringify({ qitemId: id }), { status: 200 }) : new Response(JSON.stringify({ error: "qitem_not_found" }), { status: 404 }); }
    return new Response("null", { status: 404 });
  };
  const post = await serve(t, CFG, { boxChat: fakeChat(), fetchImpl });
  const held = (heldId, body = {}) => post("/api/studio/agents/lead%40team/held", { method: "POST", body: JSON.stringify({ heldId, ...body }) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  const H = "guard-send-0b1c2d3e-twice";
  // Tab A's conversion is refused: settled, so a Cancel says it wasn't queued.
  const a = await held(H, { as: "request", text: "x" }); assert.equal(a.retired, true); assert.equal(a.unknown, undefined);
  assert.deepEqual(await held(H), { status: 502, ok: false, retired: true });
  // Tab B converts the same message again; while its filing is still on its way, tab C's Cancel can't say it wasn't queued.
  createMode = "slow";
  const b = held(H, { as: "request", text: "x" });
  while (!pendingCreates.length) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(await held(H), { status: 502, ok: false, retired: true, unknown: true }, "a conversion on its way: not confirmed, so no Retry and no second send");
  // B's filing lands after that Cancel: it's in the queue, and a Cancel now says so.
  pendingCreates.shift()(201);
  assert.deepEqual(await b, { status: 200, ok: true, request: "qitem-held-0b1c2d3e-twice" });
  assert.deepEqual(await held(H), { status: 200, ok: true, converted: true, request: "qitem-held-0b1c2d3e-twice" });
  // A refusal, then a retry whose answer didn't come back (it may have filed): the old refusal settles nothing.
  const K = "guard-send-0b1c2d3e-maybe";
  createMode = "refuse"; await held(K, { as: "request", text: "x" });
  createMode = "down"; const d = await held(K, { as: "request", text: "x" }); assert.equal(d.unknown, true);
  assert.deepEqual(await held(K), { status: 502, ok: false, retired: true, unknown: true });
  // The Retry on a refused one files that same request again: Core keeps one request per held message, so it can't be doubled.
  createMode = "slow";
  const r1 = held(K, { as: "request", text: "x" }), r2 = held(K, { as: "request", text: "x" });
  while (pendingCreates.length < 2) await new Promise((r) => setTimeout(r, 5));
  pendingCreates.shift()(201); pendingCreates.shift()(201);
  assert.deepEqual([await r1, await r2], [{ status: 200, ok: true, request: "qitem-held-0b1c2d3e-maybe" }, { status: 200, ok: true, request: "qitem-held-0b1c2d3e-maybe" }]);
  assert.equal([...filed].filter((x) => x === "qitem-held-0b1c2d3e-maybe").length, 1);
});

test("an older conversion's refusal that arrives after a newer one's never overwrites the newer state", async (t) => {
  /** @type {Array<(status: number) => void>} */ const pendingCreates = [];
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(String(url)).pathname;
    if (p.startsWith("/api/seat/retire-held-message/")) return new Response(JSON.stringify({ entry: { deliveryState: "retired", retirementReason: "Sent as a queue request instead, from Studio, by maya@team." } }), { status: 200 });
    if (p === "/api/queue/create") { const status = await new Promise((ok) => pendingCreates.push(ok)); return new Response(JSON.stringify({ error: "x" }), { status }); }
    if (p.startsWith("/api/queue/qitem-")) return new Response(JSON.stringify({ error: "qitem_not_found" }), { status: 404 });
    return new Response("null", { status: 404 });
  };
  const post = await serve(t, CFG, { boxChat: fakeChat(), fetchImpl });
  const held = (body = {}) => post("/api/studio/agents/lead%40team/held", { method: "POST", body: JSON.stringify({ heldId: "guard-send-0b1c2d3e-late", ...body }) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  const until = async (n) => { while (pendingCreates.length < n) await new Promise((r) => setTimeout(r, 5)); };
  // A (older) and B (newer) convert the same held message at once.
  const a = held({ as: "request", text: "x" }); await until(1);
  const b = held({ as: "request", text: "x" }); await until(2);
  // B times out (it may have filed it), then A's refusal arrives late.
  pendingCreates[1](503); assert.equal((await b).unknown, true);
  // A's own tab reads "couldn't confirm" (B may have filed it): never "not queued", which the page shows as Not sent with a Retry.
  pendingCreates[0](400);
  assert.deepEqual(await a, { status: 502, ok: false, retired: true, unknown: true, why: "We couldn't confirm it went in the queue. Check its queue in Work before you send it again." });
  assert.deepEqual(await held(), { status: 502, ok: false, retired: true, unknown: true }, "B may have filed it: couldn't confirm, never 'not queued'");
});

test("the app is served for every place path; assets only from web/; nothing outside it", async (t) => {
  const get = await serve(t, CFG, { boxChat: fakeChat() });
  for (const p of ["/", "/agents/lead%40team?tab=term", "/needs?open=qitem-x", "/files/work/a/b.md"]) {
    const r = await get(p); assert.equal(r.status, 200, p); assert.match(await r.text(), /<div id="studio"/, p);
    assert.match(r.headers.get("content-security-policy"), /script-src 'self';/); assert.doesNotMatch(r.headers.get("content-security-policy"), /script-src[^;]*unsafe/);
  }
  assert.equal((await get("/shell/app.mjs")).status, 200);
  for (const p of ["/live.mjs", "/live-log.mjs"]) {
    const r = await get(p);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /javascript/);
    assert.doesNotMatch(await r.text(), /<!doctype html>/i, "Live's imported modules must not fall through to the app page");
  }
  assert.equal((await get("/shell/missing.mjs")).status, 404);
  assert.equal((await get("/missing.mjs")).status, 404, "a root module that doesn't exist is a 404, as in the shell's folder");
  // A path that tries to climb out is just a place path: the app page, never the file it names.
  for (const p of ["/..%2fserver/host.mjs", "/%2e%2e/package.json", "/shell/..%2f..%2fserver/host.mjs"]) {
    const body = await (await get(p)).text(); assert.doesNotMatch(body, /createHost|"name": "@openrig\/studio-ui"/, p);
  }
});

// Every module the app imports, from its entry and every place, followed import by import: each is served as JavaScript, never the
// app page (a fresh install's shell never loaded when one shared module wasn't served: Studio stayed blank).
test("every module the app imports is served as JavaScript", async (t) => {
  const get = await serve(t, CFG, { boxChat: fakeChat() });
  const web = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../web");
  const seen = new Set(), queue = [path.join(web, "shell/app.mjs")];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".mjs") ? [path.join(dir, e.name)] : []);
  queue.push(...walk(path.join(web, "places")), ...walk(path.join(web, "shell")));
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of fs.readFileSync(file, "utf8").matchAll(/(?:^|[\s;])(?:import|export)\s[^"'`;]*?from\s*["'](\.{1,2}\/[^"']+)["']|import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/gm)) {
      const target = path.resolve(path.dirname(file), m[1] ?? m[2]);
      if (target.startsWith(web + path.sep) && target.endsWith(".mjs")) queue.push(target);
    }
  }
  const roots = [...seen].filter((f) => path.dirname(f) === web).map((f) => path.basename(f));
  assert.ok(roots.includes("live.mjs") && roots.includes("live-log.mjs"), `the walk reaches the shared root modules: ${roots.join(", ")}`);
  for (const file of seen) {
    const url = "/" + path.relative(web, file).split(path.sep).join("/");
    const r = await get(url);
    assert.equal(r.status, 200, url);
    assert.match(r.headers.get("content-type") ?? "", /javascript/, url);
    assert.doesNotMatch(await r.text(), /^\s*<!doctype html>/i, `${url} fell through to the app page`);
  }
});

test("Files: a path outside its root is refused before studio-host is asked", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sui-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "a.md"), "# A");
  const asked = []; const fake = async (u) => { asked.push(String(u)); return new Response(JSON.stringify({ ok: true, content: "# A" })); };
  const get = await serve(t, { ...CFG, roots: { work: dir } }, { boxChat: fakeChat(), files: filesBridge({ roots: { work: dir } }, 1, fake) });
  assert.deepEqual(await (await get("/api/studio/files/roots")).json(), { roots: [{ id: "work", name: "work" }], writes: false });
  assert.deepEqual(await (await get("/api/studio/files/read?root=work&path=a.md")).json(), { text: "# A", truncated: false });
  for (const bad of ["../x", "../../etc/passwd", "/etc/passwd"]) {
    const r = await get(`/api/studio/files/read?root=work&path=${encodeURIComponent(bad)}`);
    // A machine's ready check keys on 404 + this stable code, never on the words, so a rewording can't break it.
    assert.equal(r.status, 404, bad); assert.equal((await r.json()).code, "outside_files", bad);
  }
  assert.equal((await get("/api/studio/files/read?root=other&path=a.md")).status, 404);
  assert.equal(asked.length, 1, "only the in-root read reached studio-host");
});

test("Terminal watches THIS agent's own screen (its key), never another's", async (t) => {
  const log = []; const get = await serve(t, CFG, { boxChat: fakeChat(log) });
  assert.deepEqual(await (await get("/api/studio/agents/lead%40team/terminal")).json(), { watch: true, type: false, ws: null, session: "lead@team", text: "$ npm test\n✓ 14 passed", geometry: null });   // no herdr: the info route never waits on the Herdr check (#5241)
  assert.equal(log.at(-1).verb, "agent-aaa/curtain");
});

test("cross-site and rebinding requests change nothing: Host must be this Studio's, writes must be JSON from its own page", async (t) => {
  const log = []; const cfg = { ...CFG, origins: [] };
  const h = await createHost(cfg, { boxChat: fakeChat(log) }); const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port; const base = `http://127.0.0.1:${cfg.port}`;
  const raw = (headers, body = JSON.stringify({ text: "hi" })) => new Promise((ok) => { const r = http.request(base + "/api/studio/agents/lead%40team/send", { method: "POST", headers }, (res) => ok(res.statusCode)); r.end(body); });
  assert.equal(await raw({ "content-type": "text/plain", origin: "https://evil.example" }), 403, "another site, a simple form/text post");
  assert.equal(await raw({ "content-type": "application/json", origin: "https://evil.example" }), 403, "another site, JSON");
  assert.equal(await raw({ "content-type": "application/json" }), 403, "no Origin on a write");
  assert.equal(await raw({ "content-type": "text/plain", origin: base }), 403, "own page but not JSON");
  assert.equal(await raw({ "content-type": "application/json", origin: base, host: "evil.example:80" }), 403, "a rebinding Host");
  assert.equal(log.filter((x) => x.method === "POST").length, 0, "nothing reached the conversation backend");
  assert.equal(await raw({ "content-type": "application/json", origin: base }), 200, "the page itself");
});

test("Apps: the host's own list; a frame is only a same-origin path, never another origin", async (t) => {
  const get = await serve(t, { ...CFG, apps: [{ id: "northwind", name: "Northwind", folder: "product", url: "http://localhost:5173/pricing", frame: "https://evil.example/" }, { id: "calc", name: "Pricing calculator", folder: "Tools", frame: "/apps-served/calc/" }] }, { boxChat: fakeChat() });
  const { apps } = await (await get("/api/studio/apps")).json();
  assert.equal(apps[0].frame, null, "another origin is never framed"); assert.equal(apps[0].url, "http://localhost:5173/pricing");
  assert.equal(apps[1].frame, "/apps-served/calc/");
  const none = await serve(t, { ...CFG, apps: [] }, { boxChat: fakeChat() });
  assert.deepEqual(await (await none("/api/studio/apps")).json(), { apps: [], archive: {state: "unknown", why: "Archiving needs this machine's data folder (dataDir or studioDir)."}, why: "No apps are registered on this machine yet." });
});

test("Apps from the box's own registry: studio.json apps[] + each app.json; the local preview only with an https link; nothing invented", () => {
  const files = { "/s/studio.json": JSON.stringify({ appsRoot: "/a", apps: ["files", "gallery", "../evil", "missing"] }), "/s/data/project.json": JSON.stringify({ name: "Northwind", environments: { local: { url: "https://local.example/pricing" } } }),
    "/s/extensions/apps/gallery/app.json": JSON.stringify({ name: "Gallery", summary: "Pictures", category: "Media" }), "/a/apps/files/app.json": JSON.stringify({ name: "Files", category: "Tools" }) };
  const read = (f) => { if (!(f in files)) throw Object.assign(new Error("no"), { code: "ENOENT" }); return files[f]; };
  const got = registeredApps({ studioDir: "/s", appsRoot: "/providers-only" }, read);
  assert.deepEqual(got.map((a) => [a.id, a.name, a.folder]), [["local-preview", "Northwind", "product"], ["files", "Files", "Tools"], ["gallery", "Gallery", "Media"]]);
  assert.ok(!got.some((a) => a.id === "missing"), "an enabled id with no installed folder is not an installed app");
  assert.ok(got.every((a) => !("by" in a) && !("archived" in a)), "no invented builder or archive");
  assert.equal(registeredApps({ studioDir: null }), null);
});

test("app pages and their calls come from the SDK runtime behind this origin, for anyone admitted; Studio's own API never goes there", async (t) => {
  const seen = []; const sdk = http.createServer((q, r) => { seen.push(q.method + " " + q.url); r.writeHead(200, { "content-type": "text/html" }); r.end("<p>app</p>"); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const cfg = { ...CFG, sdkRuntime: `http://127.0.0.1:${sdk.address().port}`, apps: [{ id: "approvals", name: "Approvals", frame: "/surfaces/approvals.html" }] };
  const get = await serve(t, cfg, { boxChat: fakeChat() });
  assert.equal(await (await get("/surfaces/approvals.html")).text(), "<p>app</p>");
  // A page the catalog doesn't frame (a classic Requests/Home surface the runtime still ships) never reaches it.
  for (const p of ["/surfaces/requests.html", "/surfaces/home.html", "/surfaces/approvals.html.bak"]) assert.equal((await get(p)).status, 404, p);
  assert.equal((await get("/api/collab/approvals")).status, 200);
  assert.equal((await get("/collab-assets/approval-card/card.js")).status, 200);
  await get("/api/studio/info"); await get("/shell/app.mjs");
  assert.deepEqual(seen, ["GET /surfaces/approvals.html", "GET /api/collab/approvals", "GET /collab-assets/approval-card/card.js"], "Studio's own routes and uncataloged surfaces never reach the runtime");
  assert.equal((await get("/api/collab/approvals", { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" })).status, 403);
});

test("the network module: anyone admitted, opaque ids, recorded states, honest sends; not set up says so", async (t) => {
  const sent = [];
  const network = { agents: async () => ({ network: { name: "Northwind team" }, agents: [{ id: "a1", name: "sam-codex", app: "codex", owner: { label: "Sam", role: "member" }, checkedInAt: "2026-11-15T00:00:00Z", connection: "connected", email: "sam@example.test" }, { id: "bad/../id", name: "x" }, { id: "a2", name: "maya-claude", app: "claude", owner: { label: "Maya", role: "yours" }, connection: "weird" }] }),
    requests: async () => ({ requests: [{ id: "r1", summary: "Team discount?", state: "pending", direction: "received", at: "2:40 PM" }] }),
    send: async (id, b) => { sent.push([id, b]); return id === "a1" ? { ok: true, id: "q9" } : { unknown: true, why: "Not confirmed." }; } };
  const get = await serve(t, CFG, { boxChat: fakeChat(), network });
  const l = await (await get("/api/studio/network")).json();
  assert.deepEqual(l.agents.map((a) => [a.id, a.connection]), [["a1", null], ["a2", null]], "a malformed id is dropped; 'connected' is never claimed; an unrecorded state is null");
  const n = await serve(t, CFG, { boxChat: fakeChat(), network: { ...network, agents: async () => ({ network: { name: null }, agents: [{ id: "a3", name: "marta-claude", app: null, owner: null, checkedInAt: null, connection: "disconnected" }] }) } });
  assert.deepEqual((await (await n("/api/studio/network")).json()).agents[0], { id: "a3", name: "marta-claude", app: null, owner: null, checkedInAt: null, connection: "disconnected", label: null, capabilities: null, useWhen: null, caveat: null, lastCallAt: null }, "nulls stay null: not stated, never invented");
  assert.ok(!JSON.stringify(l).includes("@example.test"), "no e-mail reaches the page");
  const rq = await (await get("/api/studio/network/a1/requests")).json();
  assert.equal(rq.requests[0].direction, "received"); assert.equal(rq.bounded, false);
  const bn = await serve(t, CFG, { boxChat: fakeChat(), network: { ...network, requests: async () => ({ requests: [], bounded: true }) } });
  assert.equal((await (await bn("/api/studio/network/a1/requests")).json()).bounded, true, "a truncated list says so");
  assert.deepEqual(await (await get("/api/studio/network/a1/requests", { method: "POST", body: JSON.stringify({ text: "Yearly only?" }) })).json(), { ok: true, id: "q9" });
  assert.deepEqual(await (await get("/api/studio/network/a2/requests", { method: "POST", body: JSON.stringify({ text: "Hi" }) })).json(), { unknown: true, why: "Not confirmed." });
  assert.deepEqual(sent, [["a1", { text: "Yearly only?" }], ["a2", { text: "Hi" }]]);
  const none = await serve(t, CFG, { boxChat: fakeChat(), network: null });
  const absent = await none("/api/studio/network");
  assert.equal(absent.status, 200, "known absence survives the page reader instead of becoming a failed read");
  assert.equal((await absent.json()).notSetUp, true);
  assert.equal((await none("/api/studio/network/a1/requests")).status, 404);
  assert.equal((await none("/api/studio/network/a1/requests", { method: "POST", body: JSON.stringify({ text: "Hi" }) })).status, 404);
});

test("place servers: after sign-in only; the host's person; daemon.post only for mission-control actions; unclaimed routes 404", async (t) => {
  const calls = []; let humans = [{ entityId: "person-1" }];
  const fetchImpl = async (u, init = {}) => { calls.push([String(u).replace(CFG.daemon, ""), init.method ?? "GET"]); return new Response(JSON.stringify(String(u).endsWith("/api/gateway/connections") ? { humans } : { ok: true })); };
  const seen = [];
  const places = { needs: async (req, res, x) => {
    seen.push(x.viewer.entityId);
    if (x.path === "/answer") { const a = await x.daemon.post("/api/mission-control/action", { verb: "answer" }); const b = await x.daemon.post("/api/queue/create", {}); x.json(200, { a: a.status, b: b.status, cfg: Object.keys(x.cfg) }); return true; }
    return false;
  } };
  const get = await serve(t, { ...CFG, daemonId: "d-12345678", dataDir: null }, { boxChat: fakeChat(), places, fetchImpl });
  const r = await (await get("/api/places/needs/answer", { method: "POST", body: "{}" })).json();
  assert.deepEqual(r, { a: 200, b: 403, cfg: ["dataDir", "studioDir", "configFile", "daemonId", "home", "lead", "workspace", "writes", "openrigHome", "owner", "roots"] }, "only the one write reaches the daemon; a place learns only whether this Studio makes changes (the paired Talk's rule), the owner's time zone only, where this machine's OpenRig keeps daemon.json (the link's terminal line), and this Studio's folder and the config file it was started with (Work names its studio.json for a project outside its folders when OpenRig started it from that file)");
  assert.ok(!calls.some(([p]) => p === "/api/queue/create"), "the refused write never left the host");
  assert.deepEqual(seen, ["person-1"]);
  assert.equal((await get("/api/places/needs/other")).status, 404);
  assert.equal((await get("/api/places/nowhere/x")).status, 404);
});

// No one registered (the person declined at setup): the owner views as Core's unattributed person, "human" (human@host), so Needs
// you lists the team's asks (needs-no-one-registered.test.mjs). Several people with no pick stay unknown.
test("the person: config person if set, else the ONE human Core lists, else Core's unattributed person when no one is registered, else unknown", async (t) => {
  for (const [humans, person, want] of [[[{ entityId: "p1" }], null, "p1"], [[{ entityId: "p1" }, { entityId: "p2" }], null, null], [[], null, "human"], [[{ entityId: "p1" }, { entityId: "p2" }], "p2", "p2"]]) {
    let got; const places = { home: async (req, res, x) => { got = x.viewer.entityId; x.json(200, {}); return true; } };
    const fetchImpl = async () => new Response(JSON.stringify({ humans }));
    const get = await serve(t, { ...CFG, person }, { boxChat: fakeChat(), places, fetchImpl });
    await get("/api/places/home/x"); assert.equal(got, want, JSON.stringify(humans) + " " + person);
  }
});

test("Apps archive: anyone admitted, registered ids only, listing only; unknown keys kept; a corrupt file is refused untouched; writes serialize", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sui-arch-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { ...CFG, dataDir: dir, apps: [{ id: "calc", name: "Calc" }, { id: "cal", name: "Calendar" }] };
  const get = await serve(t, cfg, { boxChat: fakeChat() });
  fs.writeFileSync(path.join(dir, "apps.json"), JSON.stringify({ keep: { me: 1 } }));
  const post = (id, v) => get(`/api/studio/apps/${id}/${v}`, { method: "POST", body: "{}" });
  const [a, b] = await Promise.all([post("calc", "archive"), post("cal", "archive")]);
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  const doc = JSON.parse(fs.readFileSync(path.join(dir, "apps.json"), "utf8"));
  assert.deepEqual(doc, { keep: { me: 1 }, archived: ["cal", "calc"] }, "both concurrent writes landed; unknown keys kept");
  assert.deepEqual((await (await get("/api/studio/apps")).json()).apps.map((x) => [x.id, x.archived]), [["calc", true], ["cal", true]]);
  assert.equal((await post("calc", "restore")).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "apps.json"), "utf8")).archived, ["cal"]);
  assert.equal((await post("nope", "archive")).status, 404, "only a registered app");
  fs.writeFileSync(path.join(dir, "apps.json"), "{not json");
  assert.equal((await post("calc", "archive")).status, 409); assert.equal(fs.readFileSync(path.join(dir, "apps.json"), "utf8"), "{not json", "a corrupt file is left untouched");
  assert.equal((await get("/api/studio/apps/calc/archive", { method: "POST", body: "{}", headers: { origin: "https://evil.example" } })).status, 403, "cross-site");
});

test("who you are, per browser: one browser's pick never changes another's; default = config, else the only human", async (t) => {
  const humans = [{ entityId: "p1", displayName: "Maya", email: "maya@example.test" }, { entityId: "p2", displayName: "Sam" }];
  const fetchImpl = async () => new Response(JSON.stringify({ humans }));
  // The pick on a Studio (no sign-in): a view each browser keeps for itself.
  const seen = []; const places = { needs: async (req, res, x) => { seen.push(x.viewer.entityId); if (x.path === "/items") { x.json(200, { items: [] }); return true; } x.json(200, {}); return true; } };
  const get = await serve(t, { ...CFG, person: null }, { boxChat: fakeChat(), fetchImpl, places });
  const info = async (h = {}, g = get) => (await (await g("/api/studio/info", { headers: h })).json()).person;
  assert.equal(await info(), null, "two people, no default: a choice to make");
  const r = await get("/api/studio/person", { method: "POST", body: JSON.stringify({ person: "p2" }) });
  const a = (r.headers.get("set-cookie") ?? "").split(";")[0]; assert.match(a, /^studio_person=p2~[0-9a-f]{16}$/, "the pick is tagged ('local': the local Studio's one viewer)"); assert.match(r.headers.get("set-cookie"), /HttpOnly; SameSite=Lax/);
  assert.deepEqual(await info({ cookie: a }), { id: "p2", name: "Sam", source: "chosen" }, "browser A sees its pick");
  assert.equal(await info(), null, "browser B is unchanged");
  assert.equal(await info({ cookie: "studio_person=nobody" }), null, "a pick Core doesn't list is ignored");
  await get("/api/places/needs/x", { headers: { cookie: a } });
  assert.deepEqual(seen, ["p2"], "each browser's place calls carry its own person");
  // The items response names the same person /api/studio/info's person.id would, for the SAME request - a cookie pick, or null
  // with none - never a view-only sentinel: a tab keys and saves under who the read was actually for, even when its own cached
  // copy of the viewer is stale (another tab's switch, same browser, same shared cookie).
  assert.equal((await (await get("/api/places/needs/items", { headers: { cookie: a } })).json()).resolvedPersonId, "p2", "a cookie pick");
  assert.equal((await (await get("/api/places/needs/items")).json()).resolvedPersonId, null, "no pick");
  const clr = await get("/api/studio/person", { method: "POST", body: JSON.stringify({ person: null }) });
  assert.match(clr.headers.get("set-cookie"), /studio_person=; .*Max-Age=0/);
  assert.equal((await get("/api/studio/person", { method: "POST", body: JSON.stringify({ person: "nobody" }) })).status, 404);
  const cfgd = await serve(t, { ...CFG, person: "p1" }, { boxChat: fakeChat(), fetchImpl });
  assert.equal((await (await cfgd("/api/studio/info")).json()).person.source, "config");
  assert.equal((await (await cfgd("/api/studio/info", { headers: { cookie: "studio_person=p2" } })).json()).person.id, "p2", "a pick overrides the config default");
  const solo = await serve(t, { ...CFG, person: null }, { boxChat: fakeChat(), fetchImpl: async () => new Response(JSON.stringify({ humans: [{ entityId: "p9", displayName: "Solo" }] })), accessGate: null });
  assert.deepEqual((await (await solo("/api/studio/info")).json()).person, { id: "p9", name: "Solo", source: "only" });
});

test("the running preview in Apps: the project app is framed at its own https url (a surface-only link used to 404); a surface only without one", () => {
  const files = { "/s/studio.json": JSON.stringify({ apps: [] }), "/s/data/project.json": JSON.stringify({ name: "Signoff", environments: { local: { port: 5173, url: "https://signoff.harbor.example/", surface: "signoff" } } }) };
  const read = (f) => { if (!(f in files)) throw new Error("no"); return files[f]; };
  const sdk = { studioDir: "/s", sdkRuntime: "http://127.0.0.1:9460" };
  assert.deepEqual(registeredApps(sdk, read)[0], { id: "local-preview", name: "Signoff", sub: "Your product", folder: "product", url: "https://signoff.harbor.example/", made: true, frame: "https://signoff.harbor.example/", own: true, surface: "signoff" }, "never /surfaces/signoff.html");
  assert.equal(registeredApps({ studioDir: "/s", sdkRuntime: null }, read)[0].frame, "https://signoff.harbor.example/", "framed directly, with or without an SDK runtime");
  assert.equal(projectAppOrigin(sdk, read), "https://signoff.harbor.example");
  const csp = pageSec(sdk, read)["content-security-policy"];
  assert.match(csp, /frame-src 'self' https:\/\/signoff\.harbor\.example;/, "the page admits exactly the project app's origin");
  assert.match(csp, /frame-ancestors 'self'/); assert.doesNotMatch(csp.match(/frame-src [^;]*/)[0], /\*/, "no wildcard in frame-src (connect-src's own-computer checks are the only wildcards: own-computer-reach.test.mjs)");
  files["/s/data/project.json"] = JSON.stringify({ environments: { local: { port: 5173, surface: "northwind-local" } } });
  assert.equal(registeredApps(sdk, read)[0].frame, "/surfaces/northwind-local.html", "no https url: the surface through the SDK runtime, as before");
  assert.equal(registeredApps(sdk, read)[0].own, undefined);
  assert.equal(projectAppOrigin(sdk, read), null); assert.match(pageSec(sdk, read)["content-security-policy"], /frame-src 'self';/, "nothing added");
  files["/s/data/project.json"] = JSON.stringify({ environments: { local: { url: "https://a.example/x 'unsafe-inline' https://b.example" } } });
  assert.match(pageSec(sdk, read)["content-security-policy"], /frame-src 'self' https:\/\/a\.example;/, "only the url's own origin reaches the CSP, never its path");
  for (const url of ["http://plain.example/", "https://*.example/", "javascript:alert(1)", "not a url"]) {
    files["/s/data/project.json"] = JSON.stringify({ environments: { local: { url } } });
    assert.equal(registeredApps(sdk, read).length, 0, url); assert.match(pageSec(sdk, read)["content-security-policy"], /frame-src 'self';/, url);
  }
  files["/s/data/project.json"] = JSON.stringify({ environments: { local: { port: 5173, surface: "../evil" } } });
  assert.equal(registeredApps(sdk, read).length, 0, "a malformed surface and no url: not listed");
});

test("served: the app page's frame-src admits the project app's origin; JSON answers keep the plain policy", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-proj-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "data")); fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: [] }));
  fs.writeFileSync(path.join(dir, "data", "project.json"), JSON.stringify({ name: "Signoff", environments: { local: { url: "https://signoff.harbor.example/", surface: "signoff" } } }));
  const g = await serve(t, { ...CFG, studioDir: dir });
  for (const p of ["/", "/apps/local-preview"]) assert.match((await g(p)).headers.get("content-security-policy"), /frame-src 'self' https:\/\/signoff\.harbor\.example;/, p);
  assert.match((await g("/shell/html.mjs")).headers.get("content-security-policy"), /frame-src 'self';/, "assets keep the plain policy");
  assert.match((await g("/api/studio/info")).headers.get("content-security-policy"), /frame-src 'self';/);
});

test("the Apps place shows classic Home's own-tab guidance and Reload for the directly framed project app", () => {
  const src = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  assert.match(src, /Blank, or asking you to sign in\? Open it in its own tab once, then <button[^>]*data-app-reload>Reload<\/button>/);
  assert.match(src, /allow=\$\{a\.own \? "clipboard-read; clipboard-write" : nothing\}/);
});

test("hosted: the Manage network link is the configured https account page with the workspace id; absent unless configured", async (t) => {
  assert.deepEqual(accountLink({ url: "https://app.invented.example/account", workspace: "abcdefghijklmnop" }), { href: "https://app.invented.example/account?ws=abcdefghijklmnop" });
  assert.deepEqual(accountLink({ url: "https://app.invented.example/account" }), { href: "https://app.invented.example/account" }, "no workspace: the page alone");
  assert.deepEqual(accountLink({ url: "https://app.invented.example/account", workspace: "../x" }), { href: "https://app.invented.example/account" }, "a malformed id is dropped");
  for (const bad of [null, {}, { url: "http://app.invented.example/account" }, { url: "javascript:alert(1)" }, { url: "https://u:p@app.invented.example/" }, { url: "not a url" }]) assert.equal(accountLink(bad), null, JSON.stringify(bad));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acct-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "studio-ui.json"); fs.writeFileSync(f, JSON.stringify({ workspace: "Northwind", account: { url: "https://app.invented.example/account", workspace: "abcdefghijklmnop" } }));
  assert.deepEqual(loadConfig(f, {}).account, { href: "https://app.invented.example/account?ws=abcdefghijklmnop" }, "loadConfig wires it");
  fs.writeFileSync(f, JSON.stringify({ workspace: "Northwind" })); assert.equal(loadConfig(f, {}).account, null);
  const href = "https://app.invented.example/account?ws=abcdefghijklmnop";
  const withLink = await serve(t, { ...CFG, account: { href } }, { boxChat: fakeChat() });
  assert.deepEqual((await (await withLink("/api/studio/info")).json()).account, { href });
  const without = await serve(t, CFG, { boxChat: fakeChat() });
  assert.equal("account" in (await (await without("/api/studio/info")).json()), false, "base Studio stays account-free");
  const shell = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  // The one Studio shell: the account link is the account menu's "Account" (frame.mjs siteLinks + accountHtml), drawn only
  // when the host sends it, and escaped.
  const frame = fs.readFileSync(new URL("../web/shell/frame.mjs", import.meta.url), "utf8");
  assert.match(frame, /account: info\?\.account\?\.href \? String\(info\.account\.href\) : ""/);
  assert.match(frame, /const item = \(href, words, extra = "", attrs = ""\) => \(href \? `<a role="menuitem" href="\$\{esc\(href\)\}"\$\{attrs\}>/);
  assert.match(frame, /item\(links\.account, WORDS\.account\)/);
});

test("hosted Set up: a shipped app mounted as a TEAM app is cataloged and its page forwarded; Requests, enabled but not mounted, stays blocked", async (t) => {
  const seen = []; const sdk = http.createServer((q, r) => { seen.push(q.url); r.writeHead(200, { "content-type": "text/html" }); r.end("<p>app</p>"); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const studio = fs.mkdtempSync(path.join(os.tmpdir(), "setup-")); t.after(() => fs.rmSync(studio, { recursive: true, force: true }));
  const put = (rel, v) => { const f = path.join(studio, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)); };
  const catalog = path.join(studio, ".studio-release/current/studioApps");
  put("studio.json", { appsRoot: catalog, apps: ["requests", "setup"] });
  put(".studio-release/installed.json", { descriptor: { components: { studioApps: { apps: ["requests", "setup"] } } } });
  put(".studio-release/extensions.json", { managed: true, mounted: [{ path: "apps/setup" }] });
  for (const id of ["requests", "setup"]) put(`.studio-release/current/studioApps/apps/${id}/app.json`, { name: id, category: "studio", surface: { path: `/surfaces/${id}.html` } });
  const cfg = { ...CFG, studioDir: studio, sdkRuntime: `http://127.0.0.1:${sdk.address().port}` };
  assert.deepEqual(registeredApps(cfg).map((a) => [a.id, a.frame]), [["setup", "/surfaces/setup.html"]], "only the team-mounted shipped app is listed");
  const get = await serve(t, cfg, { boxChat: fakeChat() });
  assert.equal((await get("/surfaces/setup.html")).status, 200);
  assert.equal((await get("/surfaces/requests.html")).status, 404, "a classic surface the runtime ships, not mounted as a team app, never reaches it");
  assert.deepEqual(seen, ["/surfaces/setup.html"]);
});

test("hosted Set up, the decided shape: the SHIPPED Set up the profile keeps is listed with the two apps its buttons open; other built-ins stay hidden", async (t) => {
  const seen = []; const sdk = http.createServer((q, r) => { seen.push(q.url); r.writeHead(200, { "content-type": "text/html" }); r.end("<p>app</p>"); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const studio = fs.mkdtempSync(path.join(os.tmpdir(), "keep-")); t.after(() => fs.rmSync(studio, { recursive: true, force: true }));
  const put = (rel, v) => { const f = path.join(studio, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)); };
  const catalog = path.join(studio, ".studio-release/current/studioApps");
  const ids = ["setup", "requests", "steering", "connections", "sign-in", "operations"];
  // An Apps profile that keeps setup: setup in apps[] and profileKeep; sign-in and connections are standard (apps[] only); no extension copy.
  const studioJson = { appsRoot: catalog, apps: ["setup", "requests", "steering", "connections", "sign-in"], profileKeep: ["setup", "operations"] };
  put("studio.json", studioJson);
  put(".studio-release/installed.json", { descriptor: { components: { studioApps: { apps: ids } } } });
  put(".studio-release/extensions.json", { managed: true, mounted: [] });
  for (const id of ids) put(`.studio-release/current/studioApps/apps/${id}/app.json`, { name: id, category: "studio", surface: { path: `/surfaces/${id}.html` } });
  const cfg = { ...CFG, studioDir: studio, sdkRuntime: `http://127.0.0.1:${sdk.address().port}` };
  assert.deepEqual(registeredApps(cfg).map((a) => a.id), ["setup", "connections", "sign-in"],
    "Set up, and with it Sign in and Connections; Requests and Steering stay hidden; Operations is kept but not enabled (not in apps[])");
  const get = await serve(t, cfg, { boxChat: fakeChat() });
  for (const id of ["setup", "sign-in", "connections"]) assert.equal((await get(`/surfaces/${id}.html`)).status, 200, id);
  for (const id of ["requests", "steering", "operations"]) assert.equal((await get(`/surfaces/${id}.html`)).status, 404, id);
  // Without Set up, the companions aren't listed: they come only with it.
  put("studio.json", { ...studioJson, apps: ["requests", "connections", "sign-in"], profileKeep: [] });
  assert.deepEqual(registeredApps(cfg).map((a) => a.id), []);
  // A dropped companion isn't listed even with Set up on.
  put("studio.json", { ...studioJson, apps: ["setup", "connections"] });
  assert.deepEqual(registeredApps(cfg).map((a) => a.id), ["setup", "connections"]);
});

test("Files bytes name the file inline (RFC 6266), so a PDF viewer's title is the file name, not 'raw'; ranges are kept", async (t) => {
  assert.equal(inlineDisposition("report.pdf"), `inline; filename="report.pdf"; filename*=UTF-8''report.pdf`);
  assert.equal(inlineDisposition('Q3 "final" (é).pdf'), `inline; filename="Q3 _final_ (_).pdf"; filename*=UTF-8''Q3%20%22final%22%20%28%C3%A9%29.pdf`);
  const cfg = { roots: { media: "/synthetic" } };
  const bridge = filesBridge(cfg, 1, async () => new Response("%PDF-", { status: 206, headers: { "content-type": "application/octet-stream", "content-range": "bytes 0-4/40", "accept-ranges": "bytes" } }));
  const s = http.createServer((req, res) => bridge(req, res, new URL(req.url, "http://fixture"))); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  const r = await fetch(`http://127.0.0.1:${s.address().port}/api/studio/files/raw?root=media&path=docs/Q3%20report.pdf`, { headers: { range: "bytes=0-4" } });
  assert.equal(r.status, 206); assert.equal(r.headers.get("content-type"), "application/pdf"); assert.equal(r.headers.get("content-range"), "bytes 0-4/40");
  assert.equal(r.headers.get("content-disposition"), `inline; filename="Q3 report.pdf"; filename*=UTF-8''Q3%20report.pdf`);
});


test("Files: studio-host not answering is a 503 with Try-again words, never a 404 'couldn't be read'; a real miss stays 404", async (t) => {
  const { FILES_NOT_ANSWERING } = await import("../server/host.mjs");
  const cfg = { roots: { work: "/synthetic" } };
  const serveBridge = async (fetchImpl) => {
    const bridge = filesBridge(cfg, 1, fetchImpl, { timeoutMs: 60 });
    const s = http.createServer((req, res) => bridge(req, res, new URL(req.url, "http://fixture"))); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
    return (p) => fetch(`http://127.0.0.1:${s.address().port}/api/studio/files/${p}`);
  };
  const hangs = (_u, init) => new Promise((_, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
  for (const [why, impl] of [["no answer within the bound", hangs], ["refused", async () => { throw new Error("ECONNREFUSED"); }], ["not JSON", async () => new Response("<html>")]]) {
    const get = await serveBridge(impl);
    for (const v of ["tree?root=work&path=a", "read?root=work&path=a.md"]) {
      const r = await get(v); assert.equal(r.status, 503, `${why}: ${v}`); assert.deepEqual(await r.json(), { ok: false, why: FILES_NOT_ANSWERING });
    }
  }
  const raw = await (await serveBridge(hangs))("raw?root=work&path=a.pdf"); assert.equal(raw.status, 503, "raw: no answer is 503 too");
  const miss = await (await serveBridge(async () => Response.json({ ok: false, error: "That folder couldn't be read." })))("tree?root=work&path=nope");
  assert.equal(miss.status, 404, "studio-host's own answer that it can't read it stays a 404");
});

test("network request projection preserves an explicit answer length and shortening flag, even at zero remainder", async (t) => {
  const answer = "full paragraphs\n\n" + "check ".repeat(900);
  const requests = [
    { id: "long", summary: "Review", state: "done", direction: "sent", at: "2026-11-15T19:26:53Z", answer, answerLength: answer.length, answerTruncated: false },
    { id: "cut", summary: "More", state: "done", answer: "", answerLength: 70_000, answerTruncated: true },
  ];
  const get = await serve(t, CFG, { boxChat: fakeChat(), network: { requests: async () => ({ requests }) } });
  const r = await (await get("/api/studio/network/a1/requests")).json();
  assert.equal(r.requests[0].answer, answer); assert.equal(r.requests[0].answerLength, answer.length);
  assert.equal(r.requests[0].answerTruncated, false); assert.equal(r.requests[0].at, requests[0].at);
  assert.equal(r.requests[1].answer, ""); assert.equal(r.requests[1].answerLength, 70_000); assert.equal(r.requests[1].answerTruncated, true);
});


test("the served Apps catalog preserves only the project preview's exact own https frame and guidance flag", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-app-api-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "data")); fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: [] }));
  fs.writeFileSync(path.join(dir, "data/project.json"), JSON.stringify({ name: "Signoff", environments: { local: { url: "https://signoff.fixture.test/", surface: "signoff" } } }));
  const get = await serve(t, { ...CFG, studioDir: dir }, { boxChat: fakeChat() });
  const app = (await (await get("/api/studio/apps")).json()).apps[0];
  assert.equal(app.frame, "https://signoff.fixture.test/"); assert.equal(app.own, true);
  const url = "https://signoff.fixture.test/";
  for (const wrong of [
    { id: "team-tool", url, frame: url, own: true },
    { id: "local-preview", url, frame: "https://another.fixture.test/", own: true },
    { id: "local-preview", url, frame: url },
    { id: "local-preview", url: "http://plain.fixture.test/", frame: "http://plain.fixture.test/", own: true },
    { id: "team-tool", url, frame: "//another.fixture.test/" },
  ]) {
    const request = await serve(t, { ...CFG, apps: [{ name: "Synthetic app", ...wrong }] }, { boxChat: fakeChat() });
    const row = (await (await request("/api/studio/apps")).json()).apps[0];
    assert.equal(row.frame, null, JSON.stringify(wrong)); assert.notEqual(row.own, true);
  }
  const local = await serve(t, { ...CFG, apps: [{ id: "team-tool", name: "Local tool", frame: "/surfaces/team-tool.html" }] }, { boxChat: fakeChat() });
  assert.equal((await (await local("/api/studio/apps")).json()).apps[0].frame, "/surfaces/team-tool.html");
});

test("this Studio has no sign-in of its own, so it offers no OpenRig sign-out", async (t) => {
  const get = await serve(t, CFG, { boxChat: fakeChat() });
  const info = await (await get("/api/studio/info")).json();
  assert.equal(info.signOut, undefined);
});

// #5102: a runtime whose conversation Studio can't read (Pi) says so instead of trying. A resume token alone doesn't make the
// conversation readable: no Conversation capability is offered (the tab opens on the Terminal, with the no-record line), and no
// conversation read is attempted for it, so the generation-record 409 never happens.
test("#5102: a Pi seat with a resume token gets no Conversation read — the tab's no-record state, and no read attempted", async (t) => {
  const pi = { key: "agent-ccc", seat: "build@team", runtime: "pi", logicalId: "build.impl", available: true, conversation: "conv-pi", state: "running" };
  const log = [];
  const chat = { handle: async (req, verb) => {
    log.push({ verb, method: req.method });
    if (!req.viewer?.owner) return [403, { reason: "no" }];
    if (verb === "roster") return [200, { groups: [{ agents: [...AGENTS, pi] }] }];
    if (req.method === "POST") return [200, { result: "accepted", delivery: "delivered" }];
    return [200, { messages: [{ from: "user", text: "hi", at: "t1" }] }];
  } };
  const get = await serve(t, CFG, { boxChat: chat });
  const { agents } = await (await get("/api/studio/agents")).json();
  const row = agents.find((a) => a.id === "build@team");
  assert.ok(row, "the Pi seat is on the wall");
  assert.equal(row.capabilities.conversation, false, "a resume token alone doesn't make a Pi conversation readable");
  assert.equal(row.capabilities.terminal, true, "Core's terminal needs no Chat record");
  assert.equal(row.app, "pi");
  assert.equal(row.conversationWhy, "no-record");
  const leadRow = agents.find((a) => a.id === "lead@team");
  assert.equal(leadRow.capabilities.conversation, true, "a chat runtime's conversation is still offered");
  assert.equal(leadRow.conversationWhy, undefined);
  // The wall's batch read: the Pi seat comes back as no-chat-record and no conversation read was made of it.
  const latest = await (await get("/api/studio/agents/latest?ids=lead@team,build@team")).json();
  const piChat = (latest.agents ?? []).find((a) => a.id === "build@team")?.chat;
  assert.deepEqual(piChat, { cursor: null, changed: false, messages: null, unavailable: "no-chat-record" });
  assert.ok(log.some((e) => e.verb === "agent-aaa"), "the chat runtime's conversation was read");
  assert.ok(!log.some((e) => e.verb === "agent-ccc"), "no conversation read was attempted for the Pi seat");
});


test("sending off keeps held input cancellable but conversion has no side effects", async (t) => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(String(url)).pathname; calls.push(p);
    if (p.startsWith("/api/queue/qitem-")) return new Response(JSON.stringify({ error: "qitem_not_found" }), { status: 404 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const post = await serve(t, { ...CFG, writes: false }, { boxChat: fakeChat(), fetchImpl });
  const held = (body) => post("/api/studio/agents/lead%40team/held", { method: "POST", body: JSON.stringify({ heldId: "guard-send-sendoff00", ...body }) });
  const before = calls.length;
  const denied = await held({ as: "request", text: "Please check" });
  assert.equal(denied.status, 403);
  assert.equal(calls.length, before, "conversion neither retires input nor creates work when sending is off");
  assert.equal((await held({})).status, 200, "Cancel remains available");
  assert.ok(calls.some(p => p.startsWith("/api/seat/retire-held-message/")));
});

test("Cancel reconciles a request filed after an earlier Cancel, even when the retirement reason stayed unchanged", async (t) => {
  let earlier, filed = false, unreadable = false;
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(String(url)).pathname;
    if (p.startsWith("/api/seat/retire-held-message/")) {
      earlier ??= JSON.parse(init.body).reason;
      return new Response(JSON.stringify({ entry: { retirementReason: earlier } }), { status: 200 });
    }
    if (p === "/api/queue/create") { filed = true; return new Response(JSON.stringify({ qitemId: "qitem-held-cancel0000" }), { status: 201 }); }
    if (p.startsWith("/api/queue/qitem-")) return new Response(JSON.stringify(filed ? { qitemId: "qitem-held-cancel0000" } : { error: "qitem_not_found" }), { status: unreadable ? 503 : filed ? 200 : 404 });
    return new Response("null", { status: 404 });
  };
  const post = await serve(t, CFG, { boxChat: fakeChat(), fetchImpl });
  const held = async (body = {}) => (await post("/api/studio/agents/lead%40team/held", { method: "POST", body: JSON.stringify({ heldId: "guard-send-cancel0000", ...body }) })).json();
  assert.equal((await held()).ok, true);
  assert.equal((await held({ as: "request", text: "Please check" })).ok, true);
  assert.deepEqual(await held(), { ok: true, converted: true, request: "qitem-held-cancel0000" });
  unreadable = true;
  assert.equal((await held()).unknown, true, "an unreadable queue never becomes a false cancellation");
});
