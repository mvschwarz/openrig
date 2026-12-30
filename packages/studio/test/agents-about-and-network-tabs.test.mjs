// One agent view: About on every agent, no Terminal for a network
// agent, the recorded thread states in the confirmed words, the host's About facts from Core, and the own-lead fold by explicit binding.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import { createHost } from "../server/host.mjs";
import { tabsFor, NET_TABS, localAboutRows, networkAboutRows, sentStatus, workState, threadItem as threadItemTpl, splitRosterName, netName, netWhose, clipTitle, netWorkTitle as netWorkTitleTpl, raceTimeout, aboutOf, aboutBar as aboutBarTpl, netHeaderLine } from "../web/places/agents/index.mjs";
import { ownHubSeats, ownHubConnections, leadNetworkOf } from "../server/host.mjs";
// The Agents place draws through lit-html, so these return templates; the checks read them as the HTML lit-html draws
// (test/browser/agents.mjs checks that reading against a real render). What needs a page (main(), the Network group) is checked there.
import { toHtml } from "./browser/tpl-string.mjs";
import { trusted } from "../web/shell/tpl.mjs";
const threadItem = (q, name, answer = "", md = "") => toHtml(threadItemTpl(q, name, answer ? trusted(answer) : "", md));
const netWorkTitle = (q) => toHtml(netWorkTitleTpl(q)), aboutBar = (...a) => toHtml(aboutBarTpl(...a));

const text = (rows) => rows.map(([k, v]) => `${k}: ${toHtml(v).replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")}`).join("\n");
// Text as a person reads it: tags stripped and esc()'s entities decoded (the page escapes ' as &#39;).
const unent = (x) => x.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const row = (rows, k) => unent(toHtml(rows.find(([x]) => x === k)?.[1] ?? "").replace(/<[^>]+>/g, ""));

test("About is offered for every local agent, beside only the tabs its capabilities allow", () => {
  assert.deepEqual(tabsFor({ capabilities: { conversation: true, terminal: true, work: true } }).map(([id]) => id), ["conv", "term", "work", "knows", "told", "about"]);
  // Conversation never vanishes : it shows, and says why there's none.
  assert.deepEqual(tabsFor({ capabilities: { conversation: false, terminal: false, work: true } }).map(([id]) => id), ["conv", "work", "knows", "told", "about"]);
  assert.deepEqual(tabsFor({}).map(([id]) => id), ["conv", "knows", "told", "about"], "Knows (the seat's own knowledge, or why not) and About even when nothing else is reachable");
});

test("no conversation yet: the tab says why with the one useful action, and the page opens on a tab that has something", async () => {
  const { firstTab, convWhyTpl, CONV_WHY } = await import("../web/places/agents/index.mjs");
  const ctx = { href: (t) => `/agents/${encodeURIComponent(t.agent)}${t.tab ? `?tab=${t.tab}` : ""}` };
  const lead = (over) => ({ id: "lead@harbor", name: "lead", capabilities: { conversation: false, terminal: true, work: true }, ...over });
  assert.equal(firstTab(lead({ conversationWhy: "pending" })), "term", "no conversation: it opens on the Terminal");
  assert.equal(firstTab(lead({ capabilities: { conversation: true, terminal: true, work: true } })), "conv");
  assert.equal(firstTab({ capabilities: {} }), "knows");
  const h = toHtml(convWhyTpl(lead({ conversationWhy: "pending" }), ctx));
  assert.match(unent(h), /No conversation yet\. It shows here once lead's conversation is recorded, usually soon after it starts\. If it's waiting at a prompt, answer it in its terminal\./);
  assert.match(h, /<a class="or-link" href="\/agents\/lead%40harbor\?tab=term">Open its terminal →<\/a>/);
  assert.match(unent(toHtml(convWhyTpl(lead({ conversationWhy: "not-running", capabilities: { conversation: false, terminal: false } }), ctx))), /lead isn't running, so there's no conversation to show/);
  assert.doesNotMatch(toHtml(convWhyTpl(lead({ conversationWhy: "not-running", capabilities: { conversation: false, terminal: false } }), ctx)), /Open its terminal/, "no Terminal: no link to one");
  assert.match(unent(toHtml(convWhyTpl(lead({ conversationWhy: "no-record", app: "pi" }), ctx))), /lead's app \(pi\) keeps no conversation Studio can show/);
  assert.doesNotMatch(unent(toHtml(convWhyTpl(lead({ conversationWhy: "no-record", app: "pi" }), ctx))), /couldn't be read|can't confirm/, "an unsupported runtime is said as such, never as a provenance failure");
  assert.match(unent(toHtml(convWhyTpl(lead({ conversationWhy: "no-record" }), ctx))), /lead's app keeps no conversation Studio can show/);
  assert.match(unent(toHtml(convWhyTpl(lead({}), ctx))), new RegExp(CONV_WHY.unknown({ name: "lead" }).replace(/[.']/g, ".")), "an older host sends no reason");
});

test("a network agent gets Conversation, Work and About, never a Terminal", () => {
  assert.deepEqual(NET_TABS.map(([id, lab]) => [id, lab]), [["conv", "Conversation"], ["work", "Work"], ["about", "About"]]);
  assert.ok(!NET_TABS.some(([id, lab]) => id === "term" || /Terminal/.test(lab)));
});

test("local About: missing facts read \"Not known\"; the role is the member and pod, never an invented role word", () => {
  const none = { logicalId: null, rigName: null, runtime: null, model: null, modelObservation: null, lastActivity: null, hostSelfId: null, thisMachine: null, networkAlias: null };
  const bare = localAboutRows({ id: "x@r", name: "x", app: null, rig: "", pod: "", state: "running", about: none });
  for (const k of ["Role", "Team", "Harness", "Runs on"]) assert.equal(row(bare, k), "Not known", k);
  assert.equal(row(bare, "State"), "RunningLast active: Not known", "the state is known; only its time is missing");
  assert.match(row(bare, "Model"), /^Not known/); assert.match(row(bare, "Model"), /Last seen: Not known/);
  assert.equal(row(bare, "On a network"), "Not on a network");
  assert.doesNotMatch(text(bare), /Not shared|since/i, "a local agent has nothing 'not shared', and no state-since time exists");

  const lead = "lead@team";
  const full = { logicalId: "dev.impl", rigName: "team", runtime: "codex", model: "gpt-5", modelObservation: { model: "gpt-5", source: "transcript", at: "2026-11-15T20:00:00Z" }, lastActivity: "2026-11-15T20:01:00Z", activity: null, hostSelfId: "host-1", thisMachine: true, networkAlias: null };
  const r = localAboutRows({ id: "dev-impl@team", name: "dev-impl", app: "codex", rig: "team", pod: "dev", state: "running", about: full }, { lead, leadAlias: "lead@team@host-1", workspace: "Northwind" });
  assert.equal(row(r, "Role"), "impl in the dev pod");
  assert.equal(row(r, "Team"), "Northwind · lead lead", "the team is the workspace's name, not the rig's");
  assert.equal(row(r, "Harness"), "Codex");
  assert.match(row(r, "Model"), /^gpt-5Last seen: gpt-5 · \S/); assert.doesNotMatch(row(r, "Model"), /transcript/, "Core's observation source is internal");
  assert.match(row(r, "State"), /^Running · last active \S/);
  assert.equal(row(r, "Runs on"), "This machine");
  assert.equal(row(r, "On a network"), "Not on its own; it's reached through lead.");
  const l = localAboutRows({ id: lead, name: "lead", app: "claude-code", rig: "team", pod: "lead", state: "idle", about: { ...full, logicalId: "lead.orch", networkAlias: "lead@team@host-1" } }, { lead });
  assert.equal(row(l, "On a network"), "On a network", "a binding but no network words: never the hub address");
  const unbound = localAboutRows({ id: "dev-impl@team", name: "dev-impl", rig: "team", state: "running", about: full }, { lead, leadAlias: null });
  assert.equal(row(unbound, "On a network"), "Not on a network", "reached through the lead only when the lead's own binding is known");
});

test("network About: \"Not shared\" for what the network doesn't share, \"Not known\" for unknowns; label words verbatim; never `kind`", () => {
  const bare = networkAboutRows({ id: "a1", name: "sam-claude", app: null, owner: null, checkedInAt: null, connection: null, kind: "infrastructure" });
  for (const k of ["App", "Kind", "Connected since", "Model"]) assert.equal(row(bare, k), "Not shared", k);
  for (const k of ["Whose", "Network", "Last check-in", "Picks up work"]) assert.equal(row(bare, k), "Not known", k);
  assert.doesNotMatch(text(bare), /infrastructure/, "Core's nodeKind is never shown");
  const r = networkAboutRows({ id: "a1", name: "sam-claude", app: null, owner: { label: "Sam <b>", role: "member" }, label: "Sam's <b>Claude</b>", useWhen: "Ask about plans", capabilities: ["billing", "plans"], caveat: "Answers in the morning", lastCallAt: "2026-11-15T20:00:00Z", checkedInAt: "2026-11-01T00:00:00Z" }, { network: "Northwind team" });
  const html = toHtml(r.find(([k]) => k === "Whose")[1]);
  assert.equal(html, "Sam &lt;b&gt;'s", "the structured owner first, escaped");
  assert.equal(row(r, "Network"), "Northwind team");
  assert.equal(row(r, "Picks up work"), "Not known", "never the roster's raw useWhen/capabilities/caveat text");
  assert.doesNotMatch(row(r, "Last check-in"), /Nov 1\b/, "lastCallAt is used before checkedInAt");
  const fiveH = new Date(Date.now() - 5 * 3600e3 - 60e3).toISOString();
  const aged = networkAboutRows({ id: "a1", name: "n", lastCallAt: fiveH, connectedAt: fiveH });
  assert.equal(row(aged, "Last check-in"), "5 hours ago", "its age, in the same words as Connected since, never a clock time");
  assert.equal(row(aged, "Connected since"), row(aged, "Last check-in"));
  assert.equal(row(networkAboutRows({ owner: { label: "Sam", role: "member" } }), "Whose"), "Sam's", "the owner's label as whose");
});

test("the network thread says only the recorded state, in the confirmed words", () => {
  assert.equal(sentStatus({ state: "pending" }, "sam-claude"), "Waiting");
  assert.match(sentStatus({ state: "in-progress", claimedAt: "2026-11-15T17:02:00Z" }, "sam-claude"), /^Claimed by sam-claude · \S/);
  assert.equal(sentStatus({ state: "blocked", claimedAt: "2026-11-15T17:02:00Z" }, "sam-claude"), "Waiting on something else");
  for (const q of [{ state: "pending" }, { state: "in-progress", claimedAt: "2026-11-15T17:02:00Z" }, { state: "done", answer: "x" }]) assert.doesNotMatch(sentStatus(q, "n"), /Delivered/, "no destination kind exists, so never 'Delivered'");
  const done = threadItem({ id: "q1", summary: "Which plan?", state: "done", direction: "sent", at: "2026-11-15T16:10:00Z", answer: "Free" }, "sam-claude", '<div class="bub">Free</div>');
  assert.match(done, /<div class="msg me"><span class="lab">You · [^<]+<\/span><div class="bub">Which plan\?<\/div><\/div><div class="msg"><span class="lab">sam-claude<\/span><div class="bub">Free<\/div><\/div>$/, "the answer lands under its message, as the agent's");
  assert.match(threadItem({ summary: "", state: "pending", direction: "sent", at: "2026-11-15T16:10:00Z" }, "n"), /<div class="bub"><span class="muted">Message<\/span><\/div>/, "an empty summary reads 'Message', never a blank");
  assert.match(threadItem({ summary: "<img src=x>", state: "pending", direction: "sent" }, "n"), /&lt;img src=x&gt;/);
  assert.match(threadItem({ summary: "Hi", direction: "received", at: "2026-11-15T16:10:00Z" }, "sam-claude"), /^<div class="msg"><span class="lab">sam-claude · /);
  assert.deepEqual(["pending", "in-progress", "blocked"].map((state) => workState({ state })), ["Waiting", "Claimed", "Waiting on something else"]);
  assert.equal(workState({ state: "done", answer: "x" }), "Done");
});

test("Studio's own words in the Agents place say message or item, never request", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  for (const w of [/Send it a request/, /Send request/, /No requests between you/, /most recent requests/, />Requests</, /Request to /, /a request…/]) assert.doesNotMatch(src, w);
  assert.match(src, /No messages between you yet\./); assert.match(src, /Each message is tracked as an item, so it shows in Work too\./);
  assert.match(src, /What you've sent \$\{name\}/);
  assert.doesNotMatch(src.split("\n").filter((l) => !l.trimStart().startsWith("//")).join("\n"), /owner not stated/i, "the header never says it");
  const host = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(host, /Write the request first|Not a valid request|agent’s requests before/);
});

// ---------- the host ----------
const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Northwind", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {} };
const AGENTS = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", logicalId: "lead.orch", available: true, conversation: "conv-1", state: "running" },
  { key: "agent-bbb", seat: "dev-qa@team", runtime: "codex", logicalId: "build.qa", available: false, conversation: null, state: "stopped" }];
const chat = { handle: async (req, verb) => verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [200, { messages: [] }] };
const NODE = { rigName: "team", logicalId: "lead.orch", canonicalSessionName: "lead@team", nodeKind: "agent", runtime: "claude-code", model: "claude-opus-4-1", modelObservation: ["claude-opus-4-1", "transcript", "2026-11-15T20:00:00Z"], lastActivityAt: "2026-11-15T20:01:00Z", hostSelfId: "host-abc", sessionStatus: "running" };
function daemon(routes) {
  const seen = [];
  return { seen, fetchImpl: async (u) => {
    const p = String(u).replace(CFG.daemon, ""); seen.push(p);
    const r = routes[p.split("?")[0]];
    return r ? new Response(JSON.stringify(r[1]), { status: r[0] }) : new Response("{}", { status: 404 });
  } };
}
async function serve(t, opts, cfg0 = CFG) {
  const cfg = { origins: [], dataDir: null, ...cfg0 };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, ...opts }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  return async (p) => (await fetch(`http://127.0.0.1:${cfg.port}${p}`)).json();
}
const NULLS = { rigName: null, runtime: null, model: null, modelObservation: null, lastActivity: null, hostSelfId: null, thisMachine: null };

test("GET /api/studio/agents adds `about` from Core's nodes (GET /api/ps, then the rig's nodes) and the lead's alias from its binding", async (t) => {
  const d = daemon({ "/api/ps": [200, [{ rigId: "rig-1", name: "team" }, { rigId: "rig-2", name: "elsewhere" }]], "/api/rigs/rig-1/nodes": [200, [NODE]],
    "/api/network/bindings": [200, { bindings: [{ id: "b1", localSession: "lead@team", hubSeat: "lead@team@host-abc", networkId: "net7f3a9c", state: "active" }, { id: "b2", localSession: "dev-qa@team", hubSeat: "dev-qa@team@host-abc", networkId: "net7f3a9c" }] }] });
  const get = await serve(t, { fetchImpl: d.fetchImpl });
  const { agents } = await get("/api/studio/agents");
  assert.deepEqual(agents.map((a) => [a.id, a.capabilities.conversation, a.state]), [["lead@team", true, "running"], ["dev-qa@team", false, "stopped"]], "the existing shape is kept");
  assert.deepEqual(agents[0].about, { logicalId: "lead.orch", rigName: "team", runtime: "claude-code", model: "claude-opus-4-1", modelObservation: { model: "claude-opus-4-1", source: "transcript", at: "2026-11-15T20:00:00Z" }, lastActivity: "2026-11-15T20:01:00Z", activity: null, agentGone: false, shellBlocked: false, needsInput: null, promptCommand: null, promptProgram: null, folder: null, workdir: null, startedAt: null, rigId: "rig-1", signinNeeded: null, signinLost: false, hostSelfId: "host-abc", thisMachine: true, networkAlias: "lead@team@host-abc" });
  assert.deepEqual(agents[1].about, { logicalId: "build.qa", ...NULLS, networkAlias: null }, "a node Core doesn't list: Not known; only the LEAD gets an alias");
  assert.ok(!d.seen.includes("/api/rigs/rig-2/nodes"), "only the agents' own rigs are read");
  assert.ok(!JSON.stringify(agents).includes("nodeKind"));
});

test("GET /api/studio/agents: when /api/ps or the bindings can't be read, every about fact is null (never guessed)", async (t) => {
  for (const routes of [{ "/api/ps": [500, { error: "down" }] }, { "/api/ps": [200, { not: "a list" }] }, {}]) {
    const d = daemon(routes);
    const { agents } = await (await serve(t, { fetchImpl: d.fetchImpl }))("/api/studio/agents");
    assert.equal(agents.length, 2);
    assert.deepEqual(agents[0].about, { logicalId: "lead.orch", ...NULLS, networkAlias: null }, JSON.stringify(routes));
  }
  const thrown = await serve(t, { fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
  assert.equal((await thrown("/api/studio/agents")).agents[0].about.model, null);
});

const NET_AGENTS = [
  { id: "leadnet", name: "lead", session: "northwind-lead@northwind-team", app: null, owner: null, checkedInAt: null, connection: null },
  { id: "samenam", name: "lead", label: "lead", session: "lead@northwind-team", app: null, owner: null, checkedInAt: null, connection: null },
  { id: "sam1", name: "sam-claude", session: "sam-claude@northwind-team", label: "x".repeat(300), capabilities: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", 7, "y".repeat(300)], useWhen: "u".repeat(500), caveat: 5, lastCallAt: "not a time", checkedInAt: "2026-11-15T19:00:00Z" },
  { id: "sam2", name: "sam-codex", session: "sam-codex@northwind-team", label: "Sam's Codex", capabilities: ["review"], useWhen: "Ask for a review", caveat: "Answers in the morning", lastCallAt: "2026-11-15T20:00:00Z" },
];
const network = { agents: async () => ({ network: { name: "Northwind team" }, agents: NET_AGENTS }),
  requests: async () => ({ requests: [{ id: "r1", summary: "", state: "in-progress", direction: "sent", at: "2026-11-15T16:00:00Z", claimedAt: "2026-11-15T16:05:00Z" }, { id: "r2", summary: "Hi", state: "pending", direction: "sent", at: "2026-11-15T16:00:00Z", claimedAt: "yesterday-ish" }] }) };

test("own agents are folded INSIDE the network module by their explicit bindings (ownSeats), never by name", async (t) => {
  // The seats: each Path A binding whose localSession is one of THIS workspace's seats; another workspace's or a bad entry never counts.
  const B = [{ id: "b1", localSession: "lead@team", hubSeat: "lead@team@host-abc" }, { id: "b2", localSession: "someone@else", hubSeat: "someone@else@host-def" }, { localSession: "dev-qa@team" }, null];
  assert.deepEqual(ownHubSeats(B, ["lead@team", "dev-qa@team"]), ["lead@team@host-abc"]);
  assert.deepEqual(ownHubSeats({ bindings: B }, ["lead@team"]), ["lead@team@host-abc"], "the wrapped shape too");
  for (const bad of [null, {}, "x", { bindings: "x" }]) assert.deepEqual(ownHubSeats(bad, ["lead@team"]), [], String(bad));
  // And their connections (Core's connectionId, what a binding's work is matched by): an address the binding doesn't hold is still its own.
  const C = [{ localSession: "lead@team", hubSeat: "lead@team@host-abc", connectionId: "con_lead" }, { localSession: "someone@else", connectionId: "con_else" }, { localSession: "dev-qa@team", connectionId: null }];
  assert.deepEqual(ownHubConnections(C, ["lead@team", "dev-qa@team"]), ["con_lead"]);
  assert.deepEqual(ownHubConnections({ bindings: C }, ["lead@team"]), ["con_lead"]);
  for (const bad of [null, {}, "x"]) assert.deepEqual(ownHubConnections(bad, ["lead@team"]), [], String(bad));
  // About's "as <listed name>": by the binding's address, else by its connection when the network lists the lead under a moved address.
  assert.deepEqual(leadNetworkOf({ network: { name: "Bench" }, ownNames: { "lead@team@north-box": "Team lead" }, ownConnectionNames: { con_lead: "Team lead" } }, ["lead@team@host-abc"], ["con_lead"]), { name: "Bench", as: "Team lead" });
  assert.deepEqual(leadNetworkOf({ network: { name: "Bench" }, ownNames: {} }, ["lead@team@host-abc"], ["con_lead"]), { name: "Bench", as: null }, "nothing listed: no name");
  // The host hands the module its function, and no longer filters by any session itself (the module never sends one to the host).
  const host = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(host, /default\(cfg, \{ binding: cfg\.network\.binding, ownSeats: \(\) => ownSeatsCache, ownConnections: \(\) => ownConnectionsCache \}\)/);
  assert.doesNotMatch(host, /a\.session/);
  const l = await (await serve(t, { fetchImpl: daemon({ "/api/network/bindings": [200, [{ id: "b1", localSession: "lead@team", hubSeat: "lead@team@host-abc" }]] }).fetchImpl, network }))("/api/studio/network");
  assert.deepEqual(l.agents.map((a) => a.id), ["leadnet", "samenam", "sam1", "sam2"], "an injected module's list is passed through whole: the fold is the module's");
  assert.ok(!JSON.stringify(l).includes("@northwind-team"), "no hub session reaches the page");
});

test("GET /api/studio/network passes the roster's own words through by name, type-checked and capped; requests carry claimedAt", async (t) => {
  const get = await serve(t, { fetchImpl: daemon({}).fetchImpl, network });
  const { agents } = await get("/api/studio/network");
  const s1 = agents.find((a) => a.id === "sam1"), s2 = agents.find((a) => a.id === "sam2");
  assert.equal(s1.label.length, 200); assert.equal(s1.capabilities.length, 8); assert.deepEqual(s1.capabilities, ["a", "b", "c", "d", "e", "f", "g", "h"]);
  assert.equal(s1.useWhen.length, 400); assert.equal(s1.caveat, null); assert.equal(s1.lastCallAt, null); assert.equal(s1.checkedInAt, "2026-11-15T19:00:00Z");
  assert.deepEqual({ label: s2.label, capabilities: s2.capabilities, useWhen: s2.useWhen, caveat: s2.caveat, lastCallAt: s2.lastCallAt }, { label: "Sam's Codex", capabilities: ["review"], useWhen: "Ask for a review", caveat: "Answers in the morning", lastCallAt: "2026-11-15T20:00:00Z" });
  assert.equal(agents.find((a) => a.id === "leadnet").label, null, "absent is null");
  const rq = await get("/api/studio/network/sam1/requests");
  assert.equal(rq.requests[0].claimedAt, "2026-11-15T16:05:00Z"); assert.equal(rq.requests[1].claimedAt, null, "not a time: null");
  assert.equal(rq.requests[0].summary, "", "an empty summary stays empty here; the page reads it as 'Message'");
});

test('missing recorded message state is explicit; full sent text is escaped and not replaced by its title',()=>{
  assert.equal(sentStatus({state:''},'Sam'),'Not known');assert.equal(workState({state:''}),'Not known');
  const t=threadItem({summary:'Title only',text:'First paragraph\n\nSENT FINAL <script>never()</script>',textLength:52,state:'pending',direction:'sent'},'Sam');
  assert.match(t,/SENT FINAL &lt;script&gt;/);assert.match(t,/white-space:pre-wrap/);assert.doesNotMatch(t,/>Title only</);assert.doesNotMatch(t,/<script>/);
  const unavailable=threadItem({summary:'Title',textUnavailable:true,state:'pending',direction:'sent'},'Sam');assert.match(unavailable,/The full message couldn’t be read/);assert.match(unavailable,/<button[^>]+data-message-retry>Check again<\/button>/);
});

test("an older message that was never loaded (textNotLoaded) is drawn compactly with no error; a failed read still says so", () => {
  const old = threadItem({ id: "o1", summary: "", state: "done", direction: "sent", at: "2026-11-10T10:00:00Z", textNotLoaded: true }, "sam");
  assert.doesNotMatch(old, /couldn.t be read|data-message-retry/, "no error, no retry for a message a retry wouldn't load");
  assert.match(old, /Message/, "the compact 'Message' line, never a blank");
  const failed = threadItem({ id: "f1", summary: "Hi", state: "pending", direction: "sent", at: "2026-11-15T10:00:00Z", textUnavailable: true }, "sam");
  assert.match(failed, /couldn.t be read/); assert.match(failed, /data-message-retry/);
});

// ---------- Polish: clean names, Whose, Picks up work, the lead's network, Team, Work titles, the Network group ----------
import { setTimeout as sleep } from "node:timers/promises";

test("splitRosterName recognises only the network's fixed label suffixes at the end; anything else is left whole with no whose", () => {
  assert.deepEqual(splitRosterName("northwind-qa-research-1115 (the network owner's agent)"), { name: "northwind-qa-research-1115", whose: "The network owner's" });
  assert.deepEqual(splitRosterName("sam-claude (Sam Lee's agent, owner)"), { name: "sam-claude", whose: "Sam Lee's" });
  assert.deepEqual(splitRosterName("pat-codex (Pat's agent, invited)"), { name: "pat-codex", whose: "Pat's" });
  assert.deepEqual(splitRosterName("rev-1 (a reviewer's agent)"), { name: "rev-1", whose: "A reviewer's" });
  assert.deepEqual(splitRosterName("helper (the network's shared agent)"), { name: "helper", whose: "The network's shared agent" });
  for (const t of ["sam-claude (Sam's assistant)", "sam-claude (owner)", "x (the network owner's agent) later", "build (v2) runner", "a (b) (c)", "(the network owner's agent)", "plain-name", ""]) {
    assert.deepEqual(splitRosterName(t), { name: t, whose: null }, t);
  }
  assert.deepEqual(splitRosterName(null), { name: "", whose: null });
});

const LONG = "northwind-qa-research-1115 (the network owner's agent)";
const suffix = /\(the network owner|owner's agent|'s agent, /;

test("a network agent's name never carries the label suffix: header, About intro, Work caption, thread labels and status lines", async () => {
  const a = { id: "q1", name: LONG, label: LONG, app: null, owner: null, checkedInAt: null, connection: null, lastCallAt: null };
  assert.equal(netName(a), "northwind-qa-research-1115");
  // The header, About intro and Work caption as drawn: test/browser/agents.mjs ("network agent: the clean name ...").
  const n = netName(a);
  assert.equal(sentStatus({ state: "pending" }, n), "Waiting");
  assert.match(sentStatus({ state: "in-progress", claimedAt: "2026-11-15T17:02:00Z" }, n), /^Claimed by northwind-qa-research-1115 · /);
  assert.doesNotMatch(unent(threadItem({ id: "r1", summary: "Hi", state: "done", direction: "sent", answer: "Yes" }, n, '<div class="bub">Yes</div>')), suffix);
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const netView = src.slice(src.indexOf("async function networkAgent("));
  assert.doesNotMatch(netView, /a\.name/, "the network view uses the clean name everywhere (composer placeholder and aria too)");
  assert.match(netView, /placeholder="Message \$\{name\}…"/); assert.match(netView, /aria-label="Message \$\{name\}"/);
  // The tree's network locations name each agent by splitRosterName's clean name, as netName does.
  assert.match(fs.readFileSync(new URL("../web/places/agents/locations.mjs", import.meta.url), "utf8"), /(?:name|base) = ?:? ?\(?split\.name \|\| String\(a\.name \?\? ""\)|name: \(?split\.name \|\| String\(a\.name \?\? ""\)|const base = split\.name \|\| String\(a\.name \?\? ""\)/, "the tree's network rows too");
});

test("network About: Whose is the structured owner, else the label's suffix, else Not known, and never repeats the name", () => {
  const whose = (a) => row(networkAboutRows(a), "Whose");
  assert.equal(whose({ name: LONG, label: LONG }), "The network owner's");
  assert.equal(whose({ name: "pat-codex", label: "pat-codex (Pat's agent, invited)" }), "Pat's");
  assert.equal(whose({ name: "rev-1 (a reviewer's agent)" }), "A reviewer's", "the name's own suffix when there's no label");
  assert.equal(whose({ name: LONG, label: LONG, owner: { label: "Maya", role: "member" } }), "Maya's", "the structured owner wins");
  assert.equal(whose({ name: "helper", owner: { label: "OpenRig", role: "shared" } }), "The network's shared agent");
  assert.equal(whose({ name: "sam-claude", label: "sam-claude (Sam's assistant)" }), "Not known", "an unknown suffix is never guessed");
  assert.doesNotMatch(whose({ name: LONG, label: LONG }), /northwind-qa/);
  assert.equal(netWhose({ name: "x" }), null);
});

test("network About: Picks up work is the one approved line for an OpenRig team lead, else Not known; never the raw text, never 'request'", () => {
  const lead = networkAboutRows({ name: "northwind-lead", label: "Northwind’s OpenRig team lead (northwind-lead); send work for Northwind’s team here", useWhen: "answers requests for the owner", caveat: "Ask it something", capabilities: ["x"] });
  assert.equal(row(lead, "Picks up work"), "Straight away: OpenRig lets it know while its machine is running.");
  const other = networkAboutRows({ name: LONG, label: LONG, useWhen: "answers requests for the network's owner, who connected it", caveat: "Ask it something for the network's owner, who connected it." });
  assert.equal(row(other, "Picks up work"), "Not known");
  for (const r of [lead, other]) { assert.doesNotMatch(row(r, "Picks up work"), /request|Ask it|connected it/i); assert.doesNotMatch(text(r), /requests for/); }
});

test("local About: the lead's network reads '<network>, as <listed name>', with fallbacks, and never the hub address", () => {
  const lead = "workshop-lead@bakery", hub = `${lead}@host-1a2b3c4d`;
  const base = { logicalId: "workshop.lead", rigName: "bakery", runtime: "codex", model: null, modelObservation: null, lastActivity: null, activity: null, hostSelfId: null, thisMachine: true, networkAlias: hub };
  const at = (about) => localAboutRows({ id: lead, name: "workshop-lead", app: "codex", rig: "bakery", pod: "workshop", state: "running", about }, { lead, workspace: "Northwind" });
  const cases = [[{ ...base, network: { name: "Northwind", as: "northwind-lead" } }, "Northwind, as northwind-lead"], [{ ...base, network: { name: "Northwind", as: null } }, "Northwind"],
    [{ ...base, network: { name: null, as: null } }, "On a network"], [base, "On a network"], [{ ...base, networkAlias: null }, "Not on a network"]];
  for (const [about, want] of cases) {
    const r = at(about);
    assert.equal(row(r, "On a network"), want);
    assert.ok(!text(r).includes(hub) && !text(r).includes("@host-"), want);
  }
  const r = at(cases[0][0]);
  assert.equal(row(r, "Team"), "NorthwindLead of this team", "the workspace's name, then the sub-line");
  assert.doesNotMatch(text(r), /This workspace's lead|bakery/);
  assert.equal(row(localAboutRows({ id: "x@bakery", name: "x", rig: "bakery", state: "running", about: { ...base, networkAlias: null } }, { lead }), "Team"), "Not known (bakery) · lead workshop-lead", "no workspace name: the rig only as a muted detail");
});

// "the local agent's header drops the rig; the Team row comes from the roster's workspace": test/browser/agents.mjs (it draws a page).

test("a long network Work title is clipped at a word boundary with …, never mid-word; the whole title is on hover", () => {
  const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
  const c = clipTitle(long);
  assert.ok(c.endsWith("…") && c.length <= 121, c);
  const kept = c.slice(0, -1);
  assert.ok(long.startsWith(kept) && long[kept.length] === " ", "cut where a word ends");
  assert.equal(clipTitle("Short title"), "Short title");
  assert.equal(clipTitle("Ends, at a comma " + "x".repeat(115)), "Ends, at a comma…");
  const cell = netWorkTitle({ summary: long });
  assert.match(cell, /title="word0 word1 /); assert.match(cell, />word0 [^<]*…<\/b>$/);
  assert.match(netWorkTitle({ summary: "", at: "2026-11-15T16:00:00Z" }), />Message · /);
  assert.doesNotMatch(netWorkTitle({ summary: "Hi" }), /title=/);
});

test("the sidebar's Network group never stays on Loading: a slow read says so with Check again and a later answer is still drawn; an error says so", async () => {
  assert.deepEqual(await raceTimeout(sleep(50).then(() => 1), 5), { timedOut: true });
  assert.deepEqual(await raceTimeout(Promise.resolve(2), 50), { value: 2 });
  assert.ok((await raceTimeout(Promise.reject(new Error("x")), 50)).error);
  // The group itself (Loading, can't-load with Check again, a late answer still drawn, each error): test/browser/agents.mjs.
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /export const NET_WAIT_MS = 8000;/);
});

test("GET /api/studio/agents: the lead's about.network is the module's network name and its listed name (ownNames), never the hub address", async (t) => {
  const hub = "lead@team@host-1a2b3c4d";
  const routes = { "/api/network/bindings": [200, { bindings: [{ id: "b1", localSession: "lead@team", hubSeat: hub }] }] };
  let calls = 0;
  const mod = (extra) => ({ agents: async () => { calls++; return { network: { name: "Northwind" }, agents: [], ...extra }; }, requests: async () => ({ requests: [] }) });
  const warmed = async (network) => {
    let clock = 1_000_000;
    const get = await serve(t, { fetchImpl: daemon(routes).fetchImpl, network, now: () => clock });
    const first = await get("/api/studio/agents");
    assert.equal(first.agents[0].about.network, undefined, "the first roster does not await the network");
    await new Promise((r) => setTimeout(r, 20)); clock += 6000;
    await get("/api/studio/agents"); await new Promise((r) => setTimeout(r, 20));
    return get("/api/studio/agents");
  };
  const r1 = await warmed(mod({ ownNames: { [hub]: "northwind-lead (the network owner's agent)" } }));
  assert.equal(r1.workspace, "Northwind", "the workspace's name reaches the page");
  assert.deepEqual(r1.agents[0].about.network, { name: "Northwind", as: "northwind-lead" });
  assert.equal(r1.agents[1].about.network, undefined, "only the lead");
  const rows = localAboutRows(r1.agents[0], { lead: "lead@team", workspace: r1.workspace });
  assert.equal(row(rows, "On a network"), "Northwind, as northwind-lead"); assert.ok(!text(rows).includes(hub));
  const r2 = await warmed(mod({}));
  assert.deepEqual(r2.agents[0].about.network, { name: "Northwind", as: null }, "no ownNames yet: the network's name alone");
  const broken = { agents: async () => { throw new Error("down"); } };
  const r3 = await (await serve(t, { fetchImpl: daemon(routes).fetchImpl, network: broken }))("/api/studio/agents");
  assert.equal(r3.agents[0].about.network, undefined, "a failed read: no network fields");
  assert.equal(row(localAboutRows(r3.agents[0], { lead: "lead@team" }), "On a network"), "On a network");
  const before = calls;
  await (await serve(t, { fetchImpl: daemon({}).fetchImpl, network: mod({ ownNames: { [hub]: "x" } }) }))("/api/studio/agents");
  assert.equal(calls, before, "no lead binding: the module isn't read");
  assert.deepEqual(leadNetworkOf({ network: { name: "Northwind" }, ownNames: { [hub]: hub } }, [hub]), { name: "Northwind", as: null }, "a listed name that is an address is dropped");
  assert.equal(leadNetworkOf(null, [hub]), null);
});

test("the team-lead label gives its slug as the listed name (so the lead's About reads '<Network>, as <slug>')", async () => {
  const { splitRosterName } = await import("../web/places/agents/names.mjs");
  assert.deepEqual(splitRosterName("Northwind's OpenRig team lead (northwind-lead); send work for Northwind's team here"), { name: "northwind-lead", whose: "Northwind's" });
  assert.deepEqual(splitRosterName("Northwind’s OpenRig team lead (northwind-lead)"), { name: "northwind-lead", whose: "Northwind's" });
  assert.equal(splitRosterName("an OpenRig team lead (with spaces) here").name, "an OpenRig team lead (with spaces) here", "not the network's shape: left whole");
});


test("pickup is known only for the network's exact team-lead label, never a phrase in a custom label", () => {
  for (const label of ["Researcher writing OpenRig team lead notes", "not an OpenRig team lead", "northwind-lead (OpenRig team lead)", "Northwind’s OpenRig team lead (with spaces)"]) {
    assert.equal(row(networkAboutRows({ name: label, label }), "Picks up work"), "Not known", label);
  }
  assert.equal(row(networkAboutRows({ name: "northwind-lead", label: "Northwind's OpenRig team lead (northwind-lead); send work for Northwind's team here" }), "Picks up work"), "Straight away: OpenRig lets it know while its machine is running.");
});

// The app-first label (exact prefixes, and the Kind table).
test("app prefix: only the network's fixed '<App> · ' list, longest first, then the usual suffix; anything else stays the whole name", async () => {
  const { APP_PREFIXES } = await import("../web/places/agents/names.mjs");
  assert.deepEqual(APP_PREFIXES.map(([n]) => n), ["Claude Code", "ChatGPT", "Claude", "Codex", "Hermes", "OpenRig"]);
  assert.deepEqual(splitRosterName("ChatGPT · northwind-qa-research-1115 (the network owner’s agent)"),
    { name: "northwind-qa-research-1115", whose: "The network owner's", app: { id: "chatgpt", name: "ChatGPT" } });
  assert.deepEqual(splitRosterName("Claude Code · build-bot (Sam's agent, invited)").app, { id: "claude-code", name: "Claude Code" }, "longest first");
  assert.deepEqual(splitRosterName("Claude · helper").app, { id: "claude", name: "Claude" });
  assert.deepEqual(splitRosterName("Hermes · scout"), { name: "scout", whose: null, app: { id: "hermes", name: "Hermes" } });
  for (const t of ["Gemini · helper", "ChatGPT ·helper", "ChatGPT· helper", "chatgpt · helper", "ChatGPT · ", "my ChatGPT · helper", "ChatGPT - helper"]) {
    const r = splitRosterName(t);
    assert.equal(r.app, undefined, t); assert.equal(r.name, t, `${t}: left whole, never guessed`);
  }
  // Without a prefix the answer is exactly today's shape (no app key).
  assert.deepEqual(splitRosterName("northwind-qa (the network owner's agent)"), { name: "northwind-qa", whose: "The network owner's" });
});

test("About App and Kind come from the same app (structured first, then the prefix); the closed Kind table; Hermes and no app read Not shared", () => {
  const about = (a) => networkAboutRows({ name: a.label, ...a });
  const gpt = about({ label: "ChatGPT · northwind-qa (the network owner's agent)" });
  assert.equal(row(gpt, "App"), "ChatGPTas the network records it"); assert.equal(row(gpt, "Kind"), "Chat agent");
  assert.equal(row(gpt, "Whose"), "The network owner's");
  assert.equal(row(about({ label: "Claude · x" }), "Kind"), "Chat agent");
  assert.equal(row(about({ label: "Claude Code · x" }), "Kind"), "Coding agent")   // the kit's one word;
  assert.equal(row(about({ label: "Codex · x" }), "Kind"), "Coding agent")   // the kit's one word;
  assert.equal(row(about({ name: "Invented Pi", app: "pi" }), "Kind"), "Coding agent")   // the kit's one word;
  assert.match(row(about({ name: "Invented Pi", app: "pi" }), "App"), /Pias the network records it$/);
  assert.equal(row(about({ name: "Unlisted app", app: "unlisted" }), "Kind"), "Not shared");
  assert.equal(row(about({ label: "OpenRig · x" }), "Kind"), "Agent", "an OpenRig seat with no known harness: Agent");
  const hermes = about({ label: "Hermes · scout" });
  assert.equal(row(hermes, "App"), "Hermesas the network records it"); assert.equal(row(hermes, "Kind"), "Not shared", "no table entry: never guessed");
  const lead = about({ label: "Northwind’s OpenRig team lead (northwind-lead); send work for Northwind’s team here" });
  assert.equal(row(lead, "Kind"), "OpenRig team lead"); assert.equal(row(lead, "App"), "Not shared");
  const plain = about({ label: "northwind-qa (the network owner's agent)" });
  assert.equal(row(plain, "App"), "Not shared"); assert.equal(row(plain, "Kind"), "Not shared");
  assert.equal(row(about({ label: "Hermes · scout", app: "codex" }), "App"), "Codexas the network records it", "a structured app wins over the label");
  assert.equal(row(about({ label: "x", owner: { role: "shared" } }), "Kind"), "The network's shared agent");
  assert.equal(row(gpt, "Model"), "Not shared");
});

test("a Work row whose summary the module really cut ends at a word with '…'; an uncut one is unchanged; the host passes the flag strictly", () => {
  const cut = (summary, extra = {}) => unent(netWorkTitle({ summary, ...extra }).replace(/<[^>]+>/g, ""));
  assert.equal(cut("Make the A4 portrait photo sheet with whole imag", { summaryTruncated: true }), "Make the A4 portrait photo sheet with whole…");
  assert.equal(cut("Make the A4 portrait photo sheet"), "Make the A4 portrait photo sheet");
  assert.equal(cut("Short", { summaryTruncated: "yes" }), "Short", "only a strict true");
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(src, /summary: String\(x\.summary \?\? ""\), \.\.\.\(x\.summaryTruncated === true \? \{ summaryTruncated: true \} : \{\}\)/);
});

test("About a proposed slice: folder=<root>:<path> opens the lead's conversation with 'About proposed slice: <title>', Open goes to its folder", () => {
  const ctx = { href: (r) => JSON.stringify(r) };
  const a = { id: "lead@team", name: "lead" };
  const s = aboutOf({ folder: "work:missions/m1/slices/02-sharing", title: "Sharing with a friend" });
  assert.deepEqual(s, { kind: "slice", folder: { root: "work", path: "missions/m1/slices/02-sharing" }, title: "Sharing with a friend" });
  const bar = aboutBar(s, a, ctx);
  assert.match(bar.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), /About proposed slice: Sharing with a friend Open/);
  assert.ok(bar.includes(JSON.stringify({ file: { root: "work", path: "missions/m1/slices/02-sharing" } }).replace(/"/g, "&quot;")), "Open goes to the slice's folder");
  assert.match(bar, /aria-label="Stop asking about this proposal"/);
  // A proposed release: kind=release, the same folder rule.
  const rel = aboutOf({ folder: "work:missions/m2", kind: "release", title: "Spring launch" });
  assert.deepEqual(rel, { kind: "release", folder: { root: "work", path: "missions/m2" }, title: "Spring launch" });
  assert.match(aboutBar(rel, a, ctx).replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), /About proposed release: Spring launch Open/);
  assert.equal(aboutOf({ folder: "work:x", kind: "anything" }).kind, "slice", "only release or slice");
  // No title: the folder's own name. An item still wins, and nothing without either.
  assert.match(aboutBar(aboutOf({ folder: "work:missions/m1/slices/03-x/" }), a, ctx), /<b>03-x<\/b>/);
  assert.deepEqual(aboutOf({ about: "qitem-20261114000000-abcdef12", folder: "work:x", ref: "NWX-1", title: "T" }), { item: "qitem-20261114000000-abcdef12", ref: "NWX-1", title: "T" });
  assert.match(aboutBar(aboutOf({ about: "qitem-20261114000000-abcdef12", ref: "NWX-1", title: "T" }), a, ctx), /<span class="refc">NWX-1<\/span><b>T<\/b>/);
  for (const folder of ["", "work", ":x", "a b:x", "work:"]) assert.equal(aboutOf({ folder }), null, folder);
});

test("the network agent header never says 'The network owner's'; a known owner reads '<Name>'s'", () => {
  const owner = "northwind-qa-research-1115 (the network owner's agent)";
  assert.equal(netHeaderLine({ label: `ChatGPT · ${owner}`, name: owner }, "Northwind"), "ChatGPT · on the Northwind network", "owner not known: whose dropped");
  assert.equal(netHeaderLine({ name: owner }, "Northwind"), "on the Northwind network");
  assert.equal(netHeaderLine({ name: "r1", owner: { label: "Sam Rivera" } }, "Northwind"), "Sam Rivera's · on the Northwind network", "a known owner, spelling kept");
  assert.equal(netHeaderLine({ name: "x", owner: { role: "shared" } }, "Northwind"), "shared, run by OpenRig · on the Northwind network");
  assert.equal(netHeaderLine({ name: "rev-1 (a reviewer's agent)" }, "Northwind"), "a reviewer's · on the Northwind network", "the network's other generic phrases stay");
  assert.equal(netHeaderLine({ name: owner }, ""), "Network agent", "nothing known at all");
});

test("About's Kind is the kit's one word per app, on Studio's own agents as on the network; an app the kit doesn't know has no Kind row", async () => {
  const { aboutRows } = await import("../web/places/agents/agent-page.mjs");
  const kind = (app) => aboutRows({ app, about: {} }, {}, { APP: {}, appIcon: () => "", machine: "m" }).who.find(([k]) => k === "Kind")?.[1];
  assert.equal(kind("claude-code"), "Coding agent"); assert.equal(kind("codex"), "Coding agent"); assert.equal(kind("pi"), "Coding agent");
  assert.equal(kind("chatgpt"), "Chat agent");
  assert.equal(kind("hermes"), undefined, "an unlisted app is never guessed");
});

test("the module's membersIncomplete reaches the page, which says hosted members may be missing; absent when complete", async (t) => {
  const mod = (extra) => ({ agents: async () => ({ network: { name: "Northwind team" }, agents: NET_AGENTS, ...extra }) });
  const fetchImpl = daemon({ "/api/network/bindings": [200, []] }).fetchImpl;
  const inc = await (await serve(t, { fetchImpl, network: mod({ membersIncomplete: true }) }))("/api/studio/network");
  assert.equal(inc.membersIncomplete, true);
  const full = await (await serve(t, { fetchImpl, network: mod({}) }))("/api/studio/network");
  assert.equal("membersIncomplete" in full, false, "only when the module says so");
  // The tree says it under the network locations (locations.mjs notes).
  const { buildModel } = await import("../web/places/agents/locations.mjs");
  assert.ok(buildModel({ hereName: "x", net: { membersIncomplete: true, agents: [] } }).notes.includes("Some agents on the network may be missing: their list couldn't be read just now."));
  assert.deepEqual(buildModel({ hereName: "x", net: { agents: [] } }).notes, []);
});

test("aboutOf reads Core's ModelObservation object: observedAt as the time; status and reason carried when present", async () => {
  const { aboutOf } = await import("../server/host.mjs");
  const known = aboutOf({ logicalId: "a.b", modelObservation: { status: "observed", model: "claude-haiku-5-5", source: "claude-assistant-response", observedAt: "2026-12-04T17:25:32.149Z", generation: "g", reason: null } });
  assert.deepEqual(known.modelObservation, { model: "claude-haiku-5-5", source: "claude-assistant-response", at: "2026-12-04T17:25:32.149Z", status: "observed" });
  const unknown = aboutOf({ logicalId: "a.b", modelObservation: { status: "unknown", model: null, source: null, observedAt: null, generation: null, reason: "record-predates-current-occupant" } });
  assert.deepEqual(unknown.modelObservation, { model: null, source: null, at: null, status: "unknown", reason: "record-predates-current-occupant" });
  assert.deepEqual(aboutOf({ logicalId: "a.b", modelObservation: ["gpt-5", "transcript", "2026-11-15T20:00:00Z"] }).modelObservation, { model: "gpt-5", source: "transcript", at: "2026-11-15T20:00:00Z" }, "an older Core's array still reads");
});

test("a network never named ('Your network', the hub's placeholder) reads as unnamed: About's Network and the renamed-lead line", async () => {
  const { aboutRows, AWORDS } = await import("../web/places/agents/agent-page.mjs");
  const { NWORDS } = await import("../web/places/agents/network-words.mjs");
  const net = (name) => aboutRows({ id: "lead@team", app: "claude-code", about: { network: { name } } }, { lead: "lead@team" }, { APP: {}, appIcon: () => "", machine: "m" }).state.find(([k]) => k === AWORDS.network)?.[1];
  assert.equal(net("Your network"), "Shared with your OpenRig network");
  assert.equal(net("Greystone"), "Shared with Greystone's network");
  assert.equal(NWORDS.sentAsRenamed("chatgpt", "team-lead", "shop-lead", "Your network"), "chatgpt sees this from your team's lead agent, team-lead, which is called shop-lead on your network.");
  assert.equal(NWORDS.sentAsRenamed("chatgpt", "team-lead", "shop-lead", "Greystone"), "chatgpt sees this from your team's lead agent, team-lead, which is called shop-lead on Greystone.");
});
