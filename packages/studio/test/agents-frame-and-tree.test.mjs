// The frame (the kit's <openrig-shell>, the chooser holding networks only, no "Ask your lead") and the Agents page
// (the kit's tree: All agents, Pinned, Locations, rig, pod, seat; Cards | Table | Graph; a location's own page; a person's own computer as a
// Location row by reach.mjs's states). Behaviour where the page can be drawn in node (lit-html read as text: test/browser/tpl-string.mjs);
// source checks only for app.mjs, which runs the shell on import.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";
import { buildModel, networkLocationOf, parseScope, rowsIn, LWORDS, inFilter, stateCounts, needsLook, quietOffline, LOST_RECENT_MS, asksFrom, pairedName } from "../web/places/agents/locations.mjs";
import { treeTpl, tableTpl, cardsTpl, graphTpl, locationTpl, agentsMain, keepGood, _othersListWhy, _forgetLast, agentsLink, reachWords, reachHref, openComputer, VWORDS, scheduleLine, zoneWords, drillTop, drillTpl } from "../web/places/agents/views.mjs";
import { forgetMachines } from "../web/places/agents/machines.mjs";
import { reachState, NOT_REACHABLE, BLOCKED, OPEN_TO_CHECK } from "../web/shell/reach.mjs";
import agentsPlace from "../web/places/agents/index.mjs";
import { WORDS, siteLinks } from "../web/shell/frame.mjs";
import { PLACES } from "../web/shell/registry.mjs";
import { peopleTpl } from "../web/places/people/index.mjs";

const src = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const agent = (name, rig, pod, extra = {}) => ({ id: `${name}@${rig}`, name, rig, pod, app: "claude-code", state: "running", capabilities: { conversation: true, terminal: true }, about: {}, ...extra });
const ROSTER = [agent("desk-lead", "desk", "lead"), agent("web-builder", "desk", "web", { app: "codex", about: { activity: "working" } }), agent("web-checker", "desk", "web", { about: { activity: "needs-input" } }),
  agent("scout", "research", "find", { app: "pi" })];
const NET = { network: { name: "Harbor" }, agents: [{ id: "n1", name: "ana-chatgpt", app: "chatgpt", owner: { label: "Ana", role: "member" } }, { id: "n2", name: "news-bot", app: "hermes" },
  { id: "n3", name: "kit-codex", app: "codex", owner: { role: "yours", label: "You" } }] };
const model = (o = {}) => buildModel({ hereName: "harbor-box", agents: ROSTER, net: NET, ...o });
const ctxOf = (extra = {}) => {
  const store = new Map();
  return { lead: "desk-lead@desk", workspace: "harbor-box", has: (k) => k === "network" || k === "owner", cloud: {},
    href: (t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}${t.tab ? `?tab=${t.tab}` : ""}` : t.needs ? `/needs?open=${t.needs.open ?? ""}` : "/"),
    store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) }, live() {},
    api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) } : p === "/api/places/machines/" ? { machines: [] } : p === "/api/studio/network" ? structuredClone(NET)
      : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {}, ...extra };
};

test("choosing a computer opens its proven Studio after the check, without a second click", async () => {
  const opened = []; let finish;
  const checked = new Promise((resolve) => { finish = resolve; });
  const visit = openComputer({}, { checkImpl: () => checked, open: (url) => opened.push(url) });
  assert.deepEqual(opened, [], "never navigate before identity is proved");
  finish({ state: "reachable", url: "http://127.0.0.1:9440" });
  await visit;
  assert.deepEqual(opened, ["http://127.0.0.1:9440"]);
});

test("a failed or uncheckable computer keeps its panel instead of navigating", async () => {
  const opened = [];
  for (const state of ["unreachable", "blocked", "older", "open-to-check"]) {
    await openComputer({}, { checkImpl: async () => ({ state, url: "http://192.168.1.2:9440" }), open: (url) => opened.push(url) });
  }
  assert.deepEqual(opened, []);
});

test("leaving while a computer check runs cancels its eventual navigation", async () => {
  const ctrl = new AbortController(), opened = []; let finish;
  const checked = new Promise((resolve) => { finish = resolve; });
  const visit = openComputer({}, { signal: ctrl.signal, checkImpl: () => checked, open: (url) => opened.push(url) });
  ctrl.abort();
  finish({ state: "reachable", url: "http://127.0.0.1:9440" });
  await visit;
  assert.deepEqual(opened, []);
});

// ---- the frame ----------------------------------------------------------------------------------------------------------------------------
test("the frame: <openrig-shell product=OpenRig Studio home-href=/home>, no brand slot; Help in 'help', the account in 'header-actions'; place-state and no-network", () => {
  const app = src("web/shell/app.mjs");
  assert.match(app, /<openrig-shell product="\$\{PRODUCT\}" home-href="\/home" tools-label="\$\{WORDS\.sections\}" switcher-label="\$\{WORDS\.switcher\}" places-label="\$\{WORDS\.places\}"/);
  assert.doesNotMatch(app, /slot="brand"|brandHtml|place-kind="studio"/);
  assert.match(app, /setSlots\(\["places", "help", "header-actions"\], html\)/);
  assert.match(app, /return placesNodes\(\) \+ helpHtml\(links\.help\)/);
  assert.match(app, /sh\.toggleAttribute\("no-network", ch\.none\);/);
  // Studio's words for it: the shell's default "No network" never shows.
  assert.match(app, /<openrig-shell [^>]*no-network-label="\$\{WORDS\.noNetwork\}"/);
  assert.match(app, /if \(ch\.state\) sh\.setAttribute\("place-state", ch\.state\); else sh\.removeAttribute\("place-state"\);/);
  // Phone: Agents drills down in main (no sidebar), and Needs you has its phone page; every other place keeps its
  // sidebar behind the menu button until it has one.
  assert.match(app, /const v2side = place\.id === "agents" \|\| place\.id === "needs" \|\| place\.id === "home";\s+sh\.toggleAttribute\("narrow-menu", !v2side\);/);
  assert.equal(WORDS.switcher, "Switch network"); assert.equal(WORDS.places, "Your networks");
});

test("no Ask your lead: no button, no ask() dialog, and neither Meta+K nor Control+K is bound", () => {
  const app = src("web/shell/app.mjs");
  assert.equal(fs.existsSync(new URL("../web/shell/ask.mjs", import.meta.url)), false, "the dialog's module is gone (nothing else used it)");
  assert.doesNotMatch(app, /ask\.mjs|openAsk|isAskShortcut|askbtn|slot="ask"|Ask your lead<|aria-keyshortcuts/);
  // Every keydown handler the shell installs, and the keys each one acts on: ⌘B / Ctrl+B (the sidebar) and Escape only.
  const handlers = app.split('addEventListener("keydown", ').slice(1).map((s) => s.slice(0, s.search(/\n(?:document\.|for |addEventListener)/)));
  assert.ok(handlers.length >= 2, "the shell's keydown handlers are found");
  for (const h of handlers) {
    assert.doesNotMatch(h, /"k"|'k'|KeyK|toLowerCase\(\) === "k"/i, "no K binding");
    const keys = [...h.matchAll(/=== "([^"]+)"/g)].map((m) => m[1]).filter((k) => k.length <= 8);
    for (const k of keys) assert.ok(["b", "Escape"].includes(k), `only ⌘B and Escape: ${k}`);
  }
  assert.doesNotMatch(src("web/shell/studio.css"), /\.askdlg|\.srch\{/, "its styles went with it");
});

// ---- the tree -------------------------------------------------------------------------------------------------------------------------------
test("the tree: All agents, Pinned, Locations (the kit's one tree: machines by name with this one marked, its rigs and seats, then yours by where they run, each person, Shared), Add a location", () => {
  const m = model(), ctx = ctxOf();
  const h = toHtml(treeTpl(m, { scope: "", agent: "web-checker@desk" }, ctx, { pins: ["desk-lead@desk"] }));
  const order = [">All agents<", ">Pinned<", 'data-key="a:desk-lead@desk"', ">Locations<", 'data-key="l:here"', 'data-key="r:here|desk"', 'data-key="a:web-checker@desk"',
    'data-key="r:here|research"', 'data-key="l:coding"', 'data-key="l:personal"', 'data-key="l:person:Ana"', 'data-key="add"'].map((k) => h.indexOf(k));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `in order: ${order}`);
  const level = (key) => new RegExp(`data-level="(\\d)" data-key="${key.replace(/[|]/g, "\\|")}"`).exec(h)?.[1];
  assert.deepEqual(["l:here", "r:here|desk", "a:web-checker@desk", "l:person:Ana", "a:net:n1"].map(level), ["0", "1", "2", "0", "1"], "12px a level: location, rig, agent");
  assert.doesNotMatch(h, /data-key="p:/, "no pod rows: the pod is part of the agent's name");
  assert.doesNotMatch(h, /data-key="l:chat"/, "Chat agents holds only your own; Ana's ChatGPT is under Ana");
  assert.match(h, /data-key="a:desk-lead@desk">[\s\S]*?<span class="or-tree-meta">lead<\/span>/, "the lead is labelled, not moved first");
  assert.match(h, /<nav class="or-tree" aria-label="Agents">/);
  assert.match(h, /data-key="a:web-checker@desk"><span class="or-tree-spacer"><\/span><a class="or-tree-item" href="\/agents\/web-checker%40desk" aria-current="page"/, "the open agent is the selected (ringed) row");
  assert.match(h, /title="harbor-box · 4 agents"[^>]*>[\s\S]*?<b>harbor-box<\/b><\/span><span class="or-tree-count">4<\/span>/, "a location: its name and count; its words are its hover");
  assert.match(h, /data-key="r:here\|desk"><button class="or-tree-toggle" type="button" data-key="r:here\|desk" aria-expanded="true"/, "the way to the selected agent is open");
  assert.match(h, /data-key="r:here\|research"><button class="or-tree-toggle" type="button" data-key="r:here\|research" aria-expanded="false"/, "other rigs start closed");
  assert.match(h, /<span class="or-dot waiting" title="Needs you"><\/span>/, "a rig or pod with someone waiting on you carries the dot");
  for (const never of ["Wall", "Everything", "Machines", "workspace", "Places"]) assert.ok(!h.includes(`>${never}<`), never);
  // No network agents: no network locations at all.
  assert.doesNotMatch(toHtml(treeTpl(model({ net: null }), { scope: "", agent: "" }, ctx, {})), /Chat agents|Other agents|Coding agents/);
});

test("search: one flat list of matching locations, rigs and seats; nothing found says so", () => {
  const h = toHtml(treeTpl(model(), { scope: "", agent: "" }, ctxOf(), { query: "web" }));
  assert.match(h, /web-builder/); assert.match(h, /web-checker/); assert.doesNotMatch(h, /desk-lead|>Pinned</);
  assert.match(toHtml(treeTpl(model(), { scope: "", agent: "" }, ctxOf(), { query: "zzz" })), new RegExp(LWORDS.noMatch));
  assert.deepEqual([networkLocationOf("chatgpt"), networkLocationOf("codex"), networkLocationOf("hermes"), networkLocationOf(null)], ["chat", "coding", "personal", "internet"]);
});

// ---- Cards | Table | Graph -------------------------------------------------------------------------------------------------------------------
async function drawMain(route, ctx = ctxOf()) {
  forgetMachines();
  const el = fakeEl({}), ac = new AbortController();
  const p = agentsMain(el, route, ctx, ac.signal);
  await new Promise((r) => setTimeout(r, 20)); ac.abort(); await p.catch(() => {});
  return el.innerHTML;
}

test("a primary machine (no seats of its own) while its machines are still being read: the kit's waiting ('Reading your agents…'), never '0 agents' or 'No agents yet'", async () => {
  const pending = ctxOf({ workspace: "primary-box", has: (k) => k === "owner",
    api: (p) => p === "/api/studio/agents" ? Promise.resolve({ ok: true, agents: [] }) : p === "/api/places/machines/" ? new Promise(() => {})
      : p === "/api/places/needs/items" ? Promise.resolve({ items: [] }) : Promise.resolve({}) });
  const h = await drawMain({ in: "", view: "cards", size: "" }, pending);
  assert.match(h, /class="or-wait" role="status"[\s\S]*Reading your agents…/);
  assert.doesNotMatch(h, /No agents|0 agents/, "an unread fleet is never an empty one");
});

test("a primary machine: one frozen machine never holds the page; the machines that answered show, the frozen one 'still reading'", async () => {
  const agent = { id: "m:shop-b:dev-build@shop", seat: "dev-build@shop", name: "dev-build", rig: "shop", pod: "dev", app: "claude-code", state: "running" };
  const ctx = ctxOf({ workspace: "primary-box", has: (k) => k === "owner",
    api: (p) => p === "/api/studio/agents" ? Promise.resolve({ ok: true, agents: [], why: "Conversations aren't set up on this machine.", noLead: true })
      : p === "/api/places/machines/" ? Promise.resolve({ machines: [{ id: "shop-b", name: "Shop B", reach: "reachable" }, { id: "shop-c", name: "Shop C", reach: "reachable" }] })
      : p === "/api/places/machines/shop-b/agents" ? Promise.resolve({ machine: { id: "shop-b", name: "Shop B" }, agents: [agent] })
      : p === "/api/places/machines/shop-c/agents" ? new Promise(() => {})
      : p === "/api/places/needs/items" ? Promise.resolve({ items: [] }) : Promise.resolve({}) });
  const h = await drawMain({ in: "", view: "cards", size: "" }, ctx);
  assert.doesNotMatch(h, /Loading…/, "Shop B answered: its agents show while Shop C is still being read");
  assert.match(h, /dev-build/);
  const model = buildModel({ hereName: "primary-box", agents: [], roster: { why: "Conversations aren't set up on this machine.", noLead: true },
    others: [{ machine: { id: "shop-c", name: "Shop C" }, agents: [], pending: true }] });
  assert.equal(model.locations.find((l) => l.key === "m:shop-c").sub, LWORDS.stillReading);
  assert.ok(!buildModel({ hereName: "primary-box", agents: [], roster: { why: "Conversations aren't set up on this machine.", noLead: true }, others: [], othersPending: true })
    .notes.includes("Conversations aren't set up on this machine."), "no flash of the no-lead line before the machines are known");
});

test("All agents with no agent anywhere: it says so by the location, never 'No agent matches.'; every listed location counts", async () => {
  const empty = ctxOf({ workspace: "mini-a", has: (k) => k === "owner",
    api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: [] } : p === "/api/places/machines/" ? { machines: [] } : p === "/api/places/needs/items" ? { items: [] } : {} });
  for (const view of ["cards", "table", "graph"]) {
    const h = await drawMain({ in: "", view, size: "" }, empty);
    assert.match(h, /<p class="v2-none">No agents on mini-a yet\.<\/p>/, view);
    assert.doesNotMatch(h, /No agent matches/, `${view}: nothing is filtered`);
    assert.match(h, /0 agents in 1 location · 0 working now/, `${view}: mini-a is listed, so it counts`);
  }
  assert.equal(VWORDS.noneYet(""), "No agents yet.", "several locations, none with agents: no name");
});

test("Cards | Table | Graph switch by address; Cards first at Default; Smaller and Larger; the choice is remembered", async () => {
  const ctx = ctxOf();
  const cards = await drawMain({ in: "", view: "", size: "" }, ctx);
  assert.match(cards, /<div class="or-tabs segmented" role="group" aria-label="View"><a href="\/agents\?view=cards&amp;size=default" data-v2="cards" aria-current="page">Cards<\/a><a href="\/agents\?view=table" data-v2="table">Table<\/a><a href="\/agents\?view=graph" data-v2="graph">Graph<\/a><\/div>/);
  assert.match(cards, /aria-label="Card size"><a href="\/agents\?view=cards&amp;size=smaller" data-v2="smaller">Smaller<\/a><a href="[^"]*" data-v2="default" aria-current="page">Default<\/a>/, "Default first");
  assert.match(cards, /<div class="or-agent-cards ">/); assert.match(cards, /<article class="or-agent-card needs" data-agent="web-checker@desk">/);
  assert.match(cards, /Needs a look · 1 <span>always first, whatever location<\/span>/);
  const table = await drawMain({ in: "", view: "table", size: "" }, ctx);
  assert.match(table, /<table class="or-table dense v2-table">/); assert.match(table, /data-v2="table" aria-current="page"/); assert.doesNotMatch(table, /aria-label="Card size"/, "sizes are for cards");
  assert.match(await drawMain({ in: "", view: "", size: "" }, ctx), /data-v2="table" aria-current="page"/, "the view chosen last is kept");
  assert.match(await drawMain({ in: "", view: "graph", size: "" }, ctx), /<div class="gc-canvas v2-graph" tabindex="0" role="group" aria-label="[^"]+" data-graph><div class="gc-stage"><div class="gc-content"/, "the diagram on its canvas");
  assert.match(await drawMain({ in: "", view: "cards", size: "larger" }, ctx), /<div class="or-agent-cards large">/);
  assert.match(await drawMain({ in: "", view: "cards", size: "smaller" }, ctx), /<div class="or-agent-cards small">/);
  // The old Wall and Everything addresses open as Cards and Table.
  assert.deepEqual([agentsPlace.parse(["wall"], {}).view, agentsPlace.parse(["everything"], {}).view, agentsPlace.parse(["wall"], {}).agent], ["cards", "table", ""]);
  assert.equal(agentsLink({ scope: "rig:here|desk", view: "table" }), "/agents?in=rig%3Ahere%7Cdesk&view=table");
});

test("the table: no harness column (the mark says it), no action menus; a row opens its agent", () => {
  const m = model(), h = toHtml(tableTpl(m, m.rows, parseScope(""), ctxOf()));
  assert.match(h, /<th>Agent<\/th><th class="v2-where">Location<\/th><th>State<\/th><th class="v2-doing">What it's doing now<\/th>/);
  assert.doesNotMatch(h, /Harness|>App<|or-menu|<details|<button/);
  const rows = h.match(/<tr data-agent=/g).length;
  assert.equal((h.match(/class="or-row-link"/g) || []).length, rows, "every row is one link");
  assert.match(h, /<a class="or-row-link" href="\/agents\/web-checker%40desk">web-checker<\/a>/);
  const rig = toHtml(tableTpl(m, rowsIn(m, parseScope("rig:here|desk")), parseScope("rig:here|desk"), ctxOf()));
  assert.match(rig, /<th class="v2-pod">Pod<\/th><th>Seat<\/th>/, "a rig's table groups by pod");
});

test("cards: the kit's card at three sizes; Terminal and Talk for this machine's agent, Answer when it waits at a prompt; Larger adds its last activity", () => {
  const m = model({ says: new Map([["desk-lead@desk", { says: "Writing the front page.", log: [{ at: "2026-12-04T10:41:00Z", text: "Asked about refunds" }] }]]) });
  const d = toHtml(cardsTpl(m, m.rows, parseScope(""), ctxOf(), "default"));
  assert.match(d, /<a class="act" href="\/agents\/web-checker%40desk\?tab=term">Answer<\/a><a href="\/agents\/web-checker%40desk">Talk<\/a><a href="\/agents\/web-checker%40desk\?tab=term" target="_blank" rel="noopener">Terminal ↗<\/a>/,
    "Answer · Talk · Terminal ↗ (Talk before Terminal); waiting at a prompt with no ask, Answer opens its terminal");
  assert.match(d, /<p class="or-agent-card-says">Writing the front page\.<\/p>/); assert.doesNotMatch(d, /or-agent-card-log/);
  assert.match(toHtml(cardsTpl(m, m.rows, parseScope(""), ctxOf(), "larger")), /<div class="or-agent-card-log"><div class="or-agent-card-kicker">Last activity<\/div><div><time>[^<]+<\/time><span>Asked about refunds<\/span>/);
  assert.match(d, /Gemini|ChatGPT · Ana&#39;s chat agent|ChatGPT · Ana's chat agent/);
  const g = toHtml(graphTpl(m, rowsIn(m, parseScope("rig:here|desk")), parseScope("rig:here|desk"), ctxOf()));
  assert.match(g, /<div class="gc-rig selected" style="[^"]*" data-graph-node="rig:here\|desk"><a class="gc-righead"[^>]*>[\s\S]*?<span class="gc-seltag">Selected<\/span>/, "the diagram rings the open rig");
  assert.match(g, /<a class="gc-node[^"]*" style="left:\d+px;top:\d+px;width:\d+px;height:\d+px" href="[^"]+" data-graph-node="a:[^"]+"[^>]*><span class="gc-mark"/, "each agent is a node, a link to its agent");
  assert.match(g, /<div class="gc-ctl gc-zoom" role="group" aria-label="Zoom"><button type="button" data-gc-zoom="in" aria-label="Zoom in">/, "its zoom");
  assert.match(g, /<svg class="gc-edges"[^>]*><path d="[^"]*"><\/path><\/svg>/, "the rig's own lines, one path");
});

// ---- a location's page -----------------------------------------------------------------------------------------------------------------------
test("a location's page: CPU, memory and storage as metric tiles that say 'Not reported' (no number Studio didn't read), Agents here, its rigs and agents", () => {
  const m = model(), here = m.locations.find((l) => l.key === "here");
  const h = toHtml(locationTpl(m, here, ctxOf()));
  // Before the read answers: "Reading…"; a read that didn't answer: "Not reported". Never a figure Studio didn't read (the live words are
  // in location-resources.test.mjs).
  const failed = toHtml(locationTpl(m, here, ctxOf(), { resources: { read: { ok: false }, samples: [] } }));
  for (const [html, words] of [[h, "Reading…"], [failed, "Not reported"]]) for (const t of [VWORDS.cpu, VWORDS.memory, VWORDS.storage]) {
    const tile = new RegExp(`<div class="or-metric unreported" data-metric="${t}" data-reported="false">([\\s\\S]*?)</div></div>`).exec(html)?.[1];
    assert.ok(tile, t); assert.match(tile, new RegExp(`<span class="or-metric-none">${words}</span>`), "the kit's metric with no figure");
    assert.doesNotMatch(tile.replace(/<[^>]+>/g, ""), /\d/, `${t}: no figure`); assert.doesNotMatch(tile, /or-spark/, "and no sparkline");
  }
  assert.match(h, /data-metric="Agents here"><div class="or-metric-head">Agents here<\/div><div class="or-metric-figure"><span class="or-metric-value">4<\/span><span class="or-metric-sub">in 2 rigs<\/span>/);
  assert.match(h, /<p class="v2-kicker">Location<\/p>/); assert.match(h, /<h2 class="v2-panelh">Rigs<\/h2>/); assert.match(h, /or-agent-card/);
  const chat = toHtml(locationTpl(m, m.locations.find((l) => l.key === "chat"), ctxOf()));
  assert.doesNotMatch(chat, /or-metric/, "a network location isn't a machine: no utilization tiles");
});

// ---- a person's own computer, reached at its own address -----------------------------------------------------------------------
test("People is in the strip with Invite people (openrig.ai, same tab); Accounts is Sign-ins at the same address", () => {
  const ids = PLACES.map((p) => p.id), people = PLACES.find((p) => p.id === "people"), signins = PLACES.find((p) => p.id === "accounts");
  assert.ok(ids.indexOf("work") < ids.indexOf("people") && ids.indexOf("people") < ids.indexOf("files"), "Home, Agents, Needs you, Work, People, Files, …");
  assert.equal(people.label, "People"); assert.equal(signins.label, "Sign-ins"); assert.equal(signins.id, "accounts", "the route stays /accounts");
  const h = toHtml(peopleTpl({ network: "Harbor", invite: "https://app.invented.example/account?view=people&n=net1", people: { state: "ok", people: [{ id: "p1", name: "Rosa" }] } }));
  assert.match(h, /Everyone in Harbor can ask any connected agent for help\. People bring their own agents\./); assert.match(h, /<a class="or-btn primary" href="https:\/\/app\.invented\.example\/account\?view=people&amp;n=net1" data-invite>/);
  assert.doesNotMatch(h, /target=/);
  // No invite link known (no openrig.ai link): no button, and never a line about who may invite.
  const none = toHtml(peopleTpl({ network: "Harbor", invite: "", people: null }));
  assert.doesNotMatch(none, /data-invite|owner invites|Only /);
});

test("card state lines use Core's activity in the boards' words; a disconnected network agent reads Disconnected in red", async () => {
  const { sinceWords } = await import("../web/places/agents/locations.mjs");
  const now = new Date(), min = (m) => new Date(now.getTime() - m * 60000).toISOString();
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  const roster = [agent("a", "r", "p", { about: { activity: "working", lastActivity: min(0) } }), agent("b", "r", "p", { about: { activity: "needs-input", lastActivity: min(12) } }),
    agent("c", "r", "p", { about: { activity: "idle", lastActivity: min(30) } }), agent("d", "r", "p", { about: {} })];
  const net = { agents: [{ id: "x", name: "ana-gemini", app: "gemini", connection: "disconnected", checkedInAt: yesterday.toISOString() }] };
  const m = buildModel({ hereName: "h", agents: roster, net });
  const words = Object.fromEntries(m.rows.map((r) => [r.name, r.words]));
  assert.equal(words.a, "Working · now"); assert.equal(words.b, "Waiting at a prompt · 12 min"); assert.match(words.c, /^Idle (for|since) /);
  assert.equal(words.d, "Running", "no reported activity: Running, never Idle or On");
  assert.equal(words["ana-gemini"], "Disconnected"); assert.equal(sinceWords(yesterday.toISOString(), now), "yesterday");
  const h = toHtml(cardsTpl(m, m.rows, parseScope(""), ctxOf(), "default"));
  assert.match(h, /<div class="or-agent-card-state stuck"><span class="or-dot offline"><\/span>Disconnected<\/div>/, "red words, the offline dot");
  assert.match(h, /<div class="or-agent-card-state waiting"><span class="or-dot waiting"><\/span>Waiting at a prompt · 12 min<\/div>/);
  assert.match(h, /<div class="or-agent-card-state working"><span class="or-dot working"><\/span>Working · now<\/div>/);
});

test("the frame's header is the kit's 52px (--or-topbar) and Agents' sidebar has no head (search first)", () => {
  const css = src("web/shell/studio.css"), app = src("web/shell/app.mjs");
  assert.match(css, /#studio > openrig-shell\{[^}]*--ors-head:var\(--or-topbar\)\}/); assert.doesNotMatch(css, /--ors-head:56px/);
  assert.match(app, /side\.innerHTML = `\$\{nohead \? "" : `<div class="sidehead">/);   // Agents and Needs you
  assert.match(app, /const nohead = v2side \|\| place\.id === "work";/, "Work's sidebar starts with its find too");
  assert.match(src("web/shell/frame.mjs"), /<span class="or-dot \$\{n === cur && !stale \? "working" : n\.connected \? "idle" : "hollow"\}"/, "the chooser's rows use the kit's status dot (hollow when not connected)");
});

test("the five chips always show; a 0 chip is greyed and can't be picked; Stuck only when something is stuck; Rigs stacks", async () => {
  const ROSTER0 = [{ id: "solo@desk", name: "solo", rig: "desk", app: "claude-code", pod: "lead", state: "idle", capabilities: { conversation: true, terminal: true, work: true } }];
  const quiet = ctxOf({ api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: ROSTER0 } : p === "/api/places/machines/" ? { machines: [] } : p === "/api/places/needs/items" ? { items: [] } : {} });
  const h = await drawMain({ in: "", view: "cards", size: "" }, quiet);
  const chips = [...h.matchAll(/<button class="or-chip([^"]*)" type="button" data-filter="(\w+)"[^>]*?( disabled)?[^>]*>/g)].map((m) => [m[2], m[1].includes("v2-chip-zero"), !!m[3]]);
  assert.deepEqual(chips.map(([f]) => f), ["all", "working", "needs", "idle", "offline", "other"], "the five, in order; no Stuck when nothing is stuck; Other only when it holds one (this agent reports no activity)");
  assert.deepEqual(chips.filter(([, zero]) => zero).map(([f]) => f), ["working", "needs", "idle", "offline"], "every 0 chip is greyed (an agent with no activity reported is On, so not Idle)");
  assert.match(h, /data-filter="working" aria-pressed="false" disabled="">Working now <span class="or-chip-count">0<\/span>|data-filter="working" aria-pressed="false" disabled>Working now <span class="or-chip-count">0<\/span>/, "Working now 0 is said, and can't be picked");
  assert.match(src("web/places/agents/views.mjs"), /class="v2-panel v2-rigs"/, "the location's Rigs panel stacks by its own width (studio.css container query)");
  assert.match(src("web/shell/studio.css"), /@container \(max-width: 480px\)[\s\S]*?\.v2-rigs tr[^{]*\{ padding/);
});

// ---- Agents notes -----------------------------------------------------------------------------
test("the chip reads 'Needs you <n>', never 'Needs me', anywhere in the Agents views", async () => {
  const { FILTER_WORDS } = await import("../web/places/agents/locations.mjs");
  assert.equal(FILTER_WORDS.needs, "Needs you");
  const m = model(), h = await drawMain({ in: "", view: "cards", size: "" });
  assert.match(h, /data-filter="needs" aria-pressed="false">Needs you <span class="or-chip-count">1<\/span>/);
  for (const f of ["views.mjs", "locations.mjs", "everything.mjs", "wall.mjs", "index.mjs"]) assert.doesNotMatch(src(`web/places/agents/${f}`), /"Needs me/, f);
  assert.ok(m);
});

test("ONE set of state words (stateOf), the same on cards, the table, the tree and the graph; 'Running' only when nothing more is reported, never 'On'", async () => {
  const { stateOf } = await import("../web/places/agents/locations.mjs");
  const now = Date.parse("2026-12-04T12:00:00Z"), at = (m) => new Date(now - m * 60000).toISOString();
  // Core's kind and activity -> the five words.
  const TABLE = [
    [{ kind: "working", last: at(0) }, "working", "Working · now"],
    [{ kind: "working", last: at(14) }, "working", "Working · 14 min"],
    [{ kind: "working" }, "working", "Working"],
    [{ kind: "prompt", last: at(12) }, "waiting", "Waiting at a prompt · 12 min"],
    [{ kind: "asked", askAt: at(125) }, "waiting", "Needs you · 2 h"],
    [{ kind: "idle", last: at(30) }, "idle", "Idle for 30 min"],
    [{ kind: "idle" }, "idle", "Idle"],
    [{ kind: "unknown", last: at(30) }, "unknown", "Running"],             // switched on, activity not reported (a Pi seat may be working)
    [{ kind: "unknown" }, "unknown", "Running"],
    [{ kind: "offline", last: at(30) }, "offline", "Offline"],
    [{ kind: "working", seen: true, seenAt: at(90) }, "unknown", /^Last seen /],   // its machine can't be reached: what it had, greyed, never green
    [{ kind: "offline", seen: true }, "unknown", "Last seen"],
    [{ kind: "", net: true, connection: "disconnected" }, "offline", "Disconnected"],
    [{ kind: "", net: true, connection: "removed" }, "offline", "Disconnected"],
    [{ kind: "", net: true, last: at(5) }, "working", "Active · 5 minutes ago"],   // a chat agent's calls are its activity: within 10 min
    [{ kind: "", net: true, last: at(10) }, "working", "Active · 10 minutes ago"],
    [{ kind: "", net: true, last: at(11) }, "idle", "Idle for 11 min"],
    [{ kind: "", net: true }, "unknown", "Connected"],
    // A machine's check-in says the agent is connected, not that it's doing anything: never Active (a seat read "Active · just now" on
    // the network while its own machine said "Idle for 1 min"). A real call still is.
    [{ kind: "", net: true, checkedIn: at(2) }, "unknown", "Checked in 2 minutes ago"],
    [{ kind: "", net: true, last: at(3), checkedIn: at(1) }, "working", "Active · 3 minutes ago"],
    [{ kind: "", net: true, checkedIn: at(30) }, "idle", "Idle for 30 min"],
    [{ kind: "", net: true, checkedIn: at(30), app: "openrig" }, "offline", "Last seen 30 minutes ago"],
  ];
  for (const [input, cls, words] of TABLE) {
    const s = stateOf(input, now);
    assert.equal(s.cls, cls, JSON.stringify(input));
    if (words instanceof RegExp) assert.match(s.words, words, JSON.stringify(input)); else assert.equal(s.words, words, JSON.stringify(input));
    if (input.kind !== "unknown") assert.doesNotMatch(s.words, /Running/); assert.doesNotMatch(s.words, /^On$|Not known/);
  }
  // Pi agents and every view take the same words from the model.
  const m = buildModel({ hereName: "h", agents: [agent("p", "r", "x", { app: "pi", about: {} }), agent("w", "r", "x", { about: { activity: "working", lastActivity: new Date().toISOString() } })] });
  const pi = m.rows.find((r) => r.name === "p");
  assert.equal(pi.words, "Running");
  const views = [toHtml(cardsTpl(m, m.rows, parseScope(""), ctxOf(), "default")), toHtml(tableTpl(m, m.rows, parseScope(""), ctxOf()))];
  // The card has room for the detail; the table keeps the short word.
  assert.match(views[0], /Running · activity isn't reported/); assert.match(views[1], />Running</);
  for (const v of views) { assert.match(v, /Working · now/); assert.doesNotMatch(v, />On</); }
  assert.match(toHtml(treeTpl(m, { scope: "", agent: "" }, ctxOf(), {})), /data-key="a:p@r">[\s\S]*?<span class="or-dot unknown" title="Not reported">/, "the tree's dot follows it");
});

test("no filler: an agent with no latest activity has no activity line on its card", () => {
  const m = buildModel({ hereName: "h", agents: [agent("quiet", "r", "x", { state: "exited" }), agent("talker", "r", "x")],
    says: new Map([["talker@r", { says: "Rewrote the setup guide's first page.", log: [] }]]) });
  const h = toHtml(cardsTpl(m, m.rows, parseScope(""), ctxOf(), "default"));
  const quiet = /<article class="or-agent-card [^"]*" data-agent="quiet@r">([\s\S]*?)<\/article>/.exec(h)[1];
  assert.doesNotMatch(quiet, /or-agent-card-says/, "nothing read: no line"); assert.match(quiet, />Offline</);
  assert.match(h, /<p class="or-agent-card-says">Rewrote the setup guide&#39;s first page\.<\/p>|<p class="or-agent-card-says">Rewrote the setup guide's first page\.<\/p>/);
  for (const f of ["views.mjs", "locations.mjs"]) assert.doesNotMatch(src(`web/places/agents/${f}`), /Working through the list/, f);
});

test("phone: All agents, Pinned and the Locations as collapsed rows; one level down by address, with the kit's breadcrumb", async () => {
  const { drillTop, drillTpl } = await import("../web/places/agents/views.mjs");
  const m = model(), top = toHtml(drillTpl(drillTop(m, ["desk-lead@desk"])));
  // The kit tree's order: machines by name, yours by where they run, then each person (Ana's ChatGPT is hers, so it's under her).
  const order = ['data-key="all"', 'data-key="pinned"', ">Locations<", 'data-key="l:here"', 'data-key="l:coding"', 'data-key="l:personal"', 'data-key="l:person:Ana"', 'data-key="add"'].map((k) => top.indexOf(k));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `in order: ${order}`);
  assert.doesNotMatch(top, /or-tree-toggle|data-level="[1-9]"|data-key="r:|data-key="a:/, "collapsed: no rigs, pods or seats on the first screen");
  assert.match(top, /data-key="l:here"><a class="or-tree-item" href="\/agents\?in=loc%3Ahere">/, "a row opens its level by address (Back works)");
  const all = await drawMain({ in: "", view: "cards", size: "" });
  assert.match(all, /<nav class="or-tree v2-drill" aria-label="Agents, one level">/); assert.match(all, /or-agent-card/, "the cards at that level follow");
  assert.doesNotMatch(all, /data-key="p:here\|desk\|web"/, "never the whole tree above the cards");
  const rig = await drawMain({ in: "rig:here|desk", view: "cards", size: "" });
  assert.match(rig, /<nav class="or-crumbs" aria-label="Breadcrumb"><ol><li class="v2-phone-only"><a href="\/agents">Agents<\/a><\/li><li><a href="\/agents\?in=loc%3Ahere">harbor-box<\/a><\/li>/);
  assert.match(rig, /<nav class="or-tree v2-drill"[^>]*>[\s\S]*data-key="p:web"><a class="or-tree-item" href="\/agents\?in=pod%3Ahere%7Cdesk%7Cweb">/, "a rig drills to its pods");
  const loc = toHtml(locationTpl(m, m.locations.find((l) => l.key === "here"), ctxOf()));
  assert.match(loc, /<nav class="or-crumbs v2-phone-only" aria-label="Breadcrumb"><ol><li class="v2-phone-only"><a href="\/agents">Agents<\/a><\/li><li><span aria-current="page">harbor-box<\/span><\/li><\/ol><\/nav>/);
  const css = src("web/shell/studio.css");
  assert.match(css, /\.v2-drill\{display:none\}/); assert.match(css, /openrig-shell\[narrow\] \.v2-drill\{display:flex\}/);
  assert.match(css, /openrig-shell:not\(\[narrow\]\) \.v2-phone-only\{display:none\}/);
});

test("'On' and 'Last seen' count only under All; a machine Studio can't reach is 'not reachable' with its note", () => {
  const seenAt = new Date(Date.now() - 90 * 60000).toISOString();
  const m = buildModel({ hereName: "h", owner: true, agents: [agent("pi-seat", "r", "x", { app: "pi", about: {} }), agent("quiet", "r", "x", { about: { activity: "idle", lastActivity: seenAt } })],
    others: [{ machine: { id: "far", name: "far-box" }, agents: [{ id: "m:far:w@r", seat: "w@r", name: "w", rig: "r", pod: "x", state: "running", activity: "working" }], lastSeen: seenAt, why: "far-box can't be reached." }] });
  const by = (n) => m.rows.find((r) => r.name === n);
  assert.equal(by("pi-seat").words, "Running"); assert.match(by("w").words, /^Last seen /); assert.equal(by("w").cls, "unknown", "the not-reported grey, never green");
  for (const n of ["pi-seat", "w"]) for (const f of ["idle", "working", "offline"]) assert.equal(inFilter(by(n), f), false, `${n} not under ${f}`);
  assert.equal(inFilter(by("pi-seat"), "all"), true); assert.equal(inFilter(by("quiet"), "idle"), true, "reported idle is Idle");
  assert.equal(stateCounts(m.rows).idle, 1); assert.equal(stateCounts(m.rows).offline, 0); assert.equal(needsLook(by("w")), false);
  const far = m.locations.find((l) => l.key === "m:far");
  assert.equal(far.sub, "not reachable");
  assert.match(toHtml(treeTpl(m, { scope: "", agent: "" }, ctxOf(), {})), /title="far-box · [^"]*not reachable[^"]*"[^>]*>[\s\S]*?<b>far-box<\/b><\/span>[\s\S]*?<span class="or-dot offline"/, "a dot, and the words on hover");
  assert.match(toHtml(locationTpl(m, far, ctxOf())), /<div class="or-notice stale band" role="status"><p>Can(&#39;|')t reach far-box right now\. Showing what it had at [^<]+\.<\/p><\/div>/);
  const chips = toHtml(cardsTpl(m, m.rows, parseScope(""), ctxOf(), "default"));
  assert.doesNotMatch(chips, /or-agent-card-state working[^"]*"><span class="or-dot working"><\/span>Last seen/, "a stale agent is never green");
});

test("connected chat agents read as the network side words them: Active (All only), Idle since (Idle), Disconnected (Offline); no partial 'waiting for it'", async () => {
  const { ACTIVE_MS } = await import("../web/places/agents/locations.mjs");
  assert.equal(ACTIVE_MS, 600_000, "the 10-minute activity window");
  const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
  const net = { agents: [{ id: "n1", name: "ana-chatgpt", app: "chatgpt", lastCallAt: ago(2) }, { id: "n2", name: "theo-claude", app: "claude", lastCallAt: ago(45) },
    { id: "n3", name: "ana-gemini", app: "gemini", connection: "disconnected" }, { id: "n4", name: "new-bot", app: "hermes" }] };
  const m = buildModel({ hereName: "h", net }), by = (n) => m.rows.find((r) => r.name === n);
  assert.equal(by("ana-chatgpt").words, "Active · 2 minutes ago"); assert.equal(by("theo-claude").words, "Idle for 45 min", "under an hour");
  assert.equal(by("ana-gemini").words, "Disconnected"); assert.equal(by("new-bot").words, "Connected");
  for (const f of ["working", "idle", "offline"]) assert.equal(inFilter(by("ana-chatgpt"), f), false, `Active isn't under ${f}`);
  assert.equal(inFilter(by("theo-claude"), "idle"), true); assert.equal(inFilter(by("ana-gemini"), "offline"), true); assert.equal(inFilter(by("new-bot"), "idle"), false);
  assert.deepEqual(stateCounts(m.rows), { working: 0, needs: 0, stuck: 0, offline: 1, idle: 1, other: 2 }, "Active and Connected are Other, so the chips add up to All");
  assert.equal(inFilter(by("ana-chatgpt"), "other"), true); assert.equal(inFilter(by("new-bot"), "other"), true); assert.equal(inFilter(by("theo-claude"), "other"), false);
  const h = toHtml(cardsTpl(m, m.rows, parseScope(""), ctxOf(), "default"));
  assert.match(h, /data-agent="net:n1">[\s\S]*?<div class="or-agent-card-state working"><span class="or-dot working"><\/span>Active · 2 minutes ago<\/div>/);
  assert.doesNotMatch(h, /waiting for it/, "no partial count in Studio (only the network sees every ask)");
});

test("idle words: 'Idle' in the first minute, 'Idle for N min' under an hour, 'Idle since HH:MM' today, 'Idle since 3 Dec' before today", async () => {
  const { idleWords } = await import("../web/places/agents/locations.mjs");
  const now = new Date(2026, 11, 4, 12, 0);
  assert.equal(idleWords(new Date(2026, 11, 4, 11, 20).toISOString(), now), "Idle for 40 min");
  assert.equal(idleWords(new Date(2026, 11, 4, 11, 59, 40).toISOString(), now), "Idle", "a team started seconds ago isn't 'Idle for 1 min'");
  assert.equal(idleWords(new Date(2026, 11, 4, 11, 58, 50).toISOString(), now), "Idle for 1 min");
  assert.match(idleWords(new Date(2026, 11, 4, 9, 20).toISOString(), now), /^Idle since 0?9:20/, "the viewer's clock, in their own locale");
  assert.equal(idleWords(new Date(2026, 11, 3, 18, 0).toISOString(), now), "Idle since 3 Dec");
  assert.equal(idleWords(null, now), "Idle");
});

// ---- the first voyage: a lead and a helper on your computer, one chat app agent --------------------------------------------
// The lead stopped a minute ago and its ask came up with the stop: that same question.
const FV_ROSTER = [agent("harbor-lead", "harbor", "lead", { about: { activity: "needs-input", lastActivity: new Date(Date.now() - 60000).toISOString() } }), agent("harbor-helper", "harbor", "build", { app: "codex", about: { activity: "working" } })];
const FV_NET = { network: { name: "Rosa's network" }, agents: [{ id: "c1", name: "ChatGPT · rosa-chatgpt (Rosa's agent, owner)", app: "chatgpt", owner: null, lastCallAt: new Date(Date.now() - 40 * 60000).toISOString() }] };
const FV_ASK = { id: "q-1", title: "Move the CI workflow to Node 22?", body: "harbor-helper ran every test on 22.\nMore below.", from: { kind: "agent", address: "harbor-lead@harbor" }, layer: "current",
  reference: { ref: "HBR-0001" }, ask: { questions: [{ id: "q1", question: "Move the CI workflow to Node 22?", options: [] }] }, createdAt: new Date().toISOString() };
const fvModel = (o = {}) => buildModel({ hereName: "rosa-air", hereSub: LWORDS.yourComputer, agents: FV_ROSTER, net: FV_NET, asks: asksFrom({ items: [FV_ASK] }),
  says: new Map([["harbor-lead@harbor", { says: "README is done.", log: [] }], ["harbor-helper@harbor", { says: "Rerunning the suite.", log: [] }]]), ...o });

test("first voyage: the ask card in Needs a look (its question, Answer · Terminal ↗ · Talk), the location's own count and page, Chat agents' whose and app", () => {
  const m = fvModel(), h = toHtml(cardsTpl(m, m.rows, parseScope(""), ctxOf({ lead: "harbor-lead@harbor" }), "default"));
  assert.match(h, /Needs a look · 1[\s\S]*?data-agent="harbor-lead@harbor"/, "the lead first, whatever its location");
  assert.match(h, /data-agent="harbor-lead@harbor">[\s\S]*?<div class="or-agent-card-meta">Claude Code · harbor · rosa-air<\/div>/, "the card's meta names the rig, as the boards do");
  assert.match(h, /<p class="or-agent-card-says" data-ask="">Move the CI workflow to Node 22\? harbor-helper ran every test on 22\.<\/p>/, "its open ask is the card's text: the question and its first line");
  assert.doesNotMatch(h, /README is done|More below/, "the ask, not what it said last; only the ask's first line");
  assert.match(h, /<div class="or-agent-card-links"><a class="act" href="\/needs\?open=q-1">Answer<\/a><a href="\/agents\/harbor-lead%40harbor">Talk<\/a><a href="\/agents\/harbor-lead%40harbor\?tab=term" target="_blank" rel="noopener">Terminal ↗<\/a>/,
    "Answer first, opening the ask in Needs you");
  assert.match(h, /<b>rosa-air<\/b><span class="v2-dim"> · your computer<\/span><\/h2><span class="v2-secmeta">2 agents · harbor · 1 working<\/span><a class="v2-showall v2-desk-only" href="\/agents\?in=loc%3Ahere">Open its page<\/a>/,
    "the location's own count (the lead shows above, in Needs a look), and its page; a phone opens it from its drill rows");
  assert.match(h, /<p class="or-agent-card-says">Rerunning the suite\.<\/p>/, "the helper keeps what it said last");
  assert.match(h, /<b>Chat agents<\/b><\/h2><span class="v2-secmeta">1 agent · Rosa's ChatGPT<\/span><\/div>/, "a network location: whose and app, no '0 working', no page link");
  assert.match(h, /<div class="or-agent-card-meta">ChatGPT · Rosa's chat agent<\/div>[\s\S]*?Idle for 40 min/);
  assert.doesNotMatch(h, /connected|Last:/, "nothing the network doesn't record");
});

test("first voyage, honestly: an ask without a body is its question alone; no ask, no said line, no text at all; no link to a page that's capped", async () => {
  const { netWhoseApps } = await import("../web/places/agents/views.mjs");
  const bare = fvModel({ asks: asksFrom({ items: [{ ...FV_ASK, body: "" }] }), says: new Map() });
  const h = toHtml(cardsTpl(bare, bare.rows, parseScope(""), ctxOf(), "default"));
  assert.match(h, /data-ask="">Move the CI workflow to Node 22\?<\/p>/);
  assert.doesNotMatch(h, /data-agent="harbor-helper@harbor">[^]*?or-agent-card-says[^]*?<\/article>/, "the helper said nothing read yet: no line");
  const none = fvModel({ asks: new Map() }), n = toHtml(cardsTpl(none, none.rows, parseScope(""), ctxOf(), "default"));
  assert.match(n, /<a class="act" href="\/agents\/harbor-lead%40harbor\?tab=term">Answer<\/a>/, "no ask: Answer opens the terminal where it waits");
  assert.match(n, /<p class="or-agent-card-says">README is done\.<\/p>/);
  assert.equal(netWhoseApps([{ net: true, whose: "yours", app: "claude" }, { net: true, whose: "shared", app: "chatgpt" }, { net: true, whose: "", app: "chatgpt" }]), "your Claude, shared ChatGPT, ChatGPT");
  assert.equal(netWhoseApps(["A", "B", "C", "D"].map((w) => ({ net: true, whose: w, app: "chatgpt" }))), "", "past three, left out rather than cut short");
});

test("a location's line counts its own agents only for All agents unfiltered; Pinned and a filter count the cards it shows", () => {
  const m = model(), all = m.rows, line = (h) => /<b>harbor-box<\/b>[\s\S]*?<span class="v2-secmeta">([^<]*)<\/span>/.exec(h)?.[1];
  assert.equal(line(toHtml(cardsTpl(m, all, parseScope(""), ctxOf(), "default"))), "4 agents · desk, research · 1 working", "All agents: the location's own count (web-checker shows above too)");
  const pinned = rowsIn(m, parseScope("pinned"), ["web-builder@desk"]);
  assert.equal(line(toHtml(cardsTpl(m, pinned, parseScope("pinned"), ctxOf(), "default"))), "1 agent · desk · 1 working", "Pinned: the one card it shows");
  const working = all.filter((r) => inFilter(r, "working"));
  assert.equal(line(toHtml(cardsTpl(m, working, parseScope(""), ctxOf(), "default", false))), "1 agent · desk · 1 working", "a filter: what shows");
  const idleOnes = all.filter((r) => r.id === "desk-lead@desk" || r.id === "scout@research");
  assert.equal(line(toHtml(cardsTpl(m, idleOnes, parseScope(""), ctxOf(), "default", false))), "2 agents · desk, research · 0 working", "the rigs and working count of the cards shown");
  assert.match(src("web/places/agents/views.mjs"), /cardsTpl\(model, rows, scope, ctx, size, filter === "all"\)/, "the page says when a chip narrows the rows");
});

test("needing sign-in or waiting at a prompt keeps the hint and the terminal's Answer, unless the open ask is that same question", () => {
  const at = (min) => new Date(Date.now() - min * 60000).toISOString();
  const lead = (about) => [agent("harbor-lead", "harbor", "lead", { about: { activity: "needs-input", ...about } })];
  const card = (roster, ask) => { const m = fvModel({ agents: roster, asks: asksFrom({ items: [{ ...FV_ASK, createdAt: ask }] }) });
    return /data-agent="harbor-lead@harbor">[\s\S]*?<\/article>/.exec(toHtml(cardsTpl(m, m.rows, parseScope(""), ctxOf(), "default")))?.[0] ?? ""; };
  const older = card(lead({ lastActivity: at(10) }), at(30));
  assert.match(older, /<a class="act" href="\/agents\/harbor-lead%40harbor\?tab=term">Answer<\/a>/, "an older ask: Answer opens the terminal where it waits");
  assert.match(older, /<p class="or-agent-card-says">README is done\.<\/p>/, "and the card keeps what it said, not the older ask");
  const unknown = card(lead({}), at(1));
  assert.match(unknown, /href="\/agents\/harbor-lead%40harbor\?tab=term">Answer</, "when it stopped isn't known, the ask isn't claimed to be the prompt");
  const same = card(lead({ lastActivity: at(10) }), at(9));
  assert.match(same, /<a class="act" href="\/needs\?open=q-1">Answer<\/a>/, "an ask that came up as it stopped is that question: Answer opens it");
  assert.match(same, /data-ask="">Move the CI workflow to Node 22\?/);
  const signin = card(lead({ lastActivity: at(10), needsInput: "sign_in", signinNeeded: "claude" }), at(30));
  assert.match(signin, /<p class="or-agent-card-says">This agent isn't signed in to Claude\.<\/p>/, "Core's sign-in requirement stays over an older ask");
  assert.doesNotMatch(signin, /needs\?open=q-1|Node 22/);
  const free = card([agent("harbor-lead", "harbor", "lead", { about: { activity: "idle", lastActivity: at(10) } })], at(30));
  assert.match(free, /<a class="act" href="\/needs\?open=q-1">Answer<\/a>/, "an agent that isn't held: its open ask, whatever its age");
});

test("asksFrom keeps each seat's newest current ask, the question it asks now", () => {
  const item = (id, min) => ({ ...FV_ASK, id, title: id, createdAt: new Date(Date.now() - min * 60000).toISOString() });
  assert.equal(asksFrom({ items: [item("old", 30), item("new", 2), item("mid", 10)] }).get("harbor-lead@harbor")?.id, "new");
  assert.equal(asksFrom({ items: [item("new", 2), { ...item("later", 1), layer: "later" }] }).get("harbor-lead@harbor")?.id, "new", "Later isn't waiting");
});

test("first voyage, the tree: a small location opens its rigs to its seats (no pod level); an open row's count and dot give way to the rows it shows", () => {
  const m = fvModel(), h = toHtml(treeTpl(m, { scope: "", agent: "" }, ctxOf({ lead: "harbor-lead@harbor" })));
  assert.match(h, /data-key="r:here\|harbor"><button class="or-tree-toggle" type="button" data-key="r:here\|harbor" aria-expanded="true"/);
  assert.doesNotMatch(h, /data-key="p:/, "no pod rows");
  assert.match(h, /data-key="a:harbor-helper@harbor">[\s\S]*?<span class="or-dot working"/, "the seats show with their dots");
  const big = buildModel({ hereName: "h", agents: Array.from({ length: 9 }, (_, i) => agent(`a${i}`, i < 5 ? "r1" : "r2", "p")) });
  assert.match(toHtml(treeTpl(big, { scope: "", agent: "" }, ctxOf())), /data-key="r:here\|r1"><button class="or-tree-toggle" type="button" data-key="r:here\|r1" aria-expanded="false"/, "a bigger one keeps its rigs closed");
  assert.match(src("web/shell/studio.css"), /\.v2-tree \.or-tree-row:has\(> \.or-tree-toggle\[aria-expanded="true"\]\) > \.or-tree-item > :is\(\.or-tree-count, \.or-dot\)\{display:none\}/);
});

test("two machines: another machine's lead waiting at its sign-in reads 'Waiting at a prompt', counts under Needs you, and says why", () => {
  const lead = { id: "m:far:lead@r", seat: "lead@r", name: "lead", rig: "r", pod: "lead", app: "claude-code", state: "running", activity: "needs-input", needsInput: "sign_in", signinNeeded: "claude" };
  const scout = { id: "m:far:scout@r", seat: "scout@r", name: "scout", rig: "r", pod: "find", app: "claude-code", state: "running", activity: "needs-input", needsInput: "startup", signinNeeded: null };
  const m = buildModel({ hereName: "h", agents: [], others: [{ machine: { id: "far", name: "Research" }, agents: [lead, scout] }] });
  const row = (id) => m.rows.find((r) => r.id === id);
  assert.equal(row(lead.id).kind, "prompt"); assert.match(row(lead.id).words, /^Waiting at a prompt/); assert.equal(row(lead.id).needsMe, true);
  assert.equal(row(lead.id).says, "This agent isn't signed in to Claude.");
  assert.equal(row(scout.id).kind, "prompt"); assert.equal(row(scout.id).says, "", "a prompt that isn't a sign-in isn't called one");
  const own = agent("home-lead", "home", "workshop", { about: { activity: "needs-input", needsInput: "sign_in", signinNeeded: "claude" } });
  for (const says of ["", "Earlier answer before the sign-in expired"]) {
    const current = buildModel({ hereName: "h", agents: [own], others: [{ machine: { id: "far", name: "Research" }, agents: [lead] }],
      says: new Map([[own.id, { says, log: [] }], [lead.id, { says, log: [] }]]) });
    for (const id of [own.id, lead.id]) {
      const r = current.rows.find((r) => r.id === id);
      assert.equal(r.kind, "prompt");
      assert.equal(r.says, "This agent isn't signed in to Claude.", "current Core auth facts survive an empty or old conversation read");
    }
  }
});

test("a paired machine is '<name> · through <this machine>', nested under it; never 'your computer', never 'Unnamed machine'", () => {
  const w = (seat, rig, mid) => ({ id: `m:${mid}:${seat}`, seat, name: seat.split("@")[0], rig, pod: "work", state: "running", activity: "idle" });
  const m = buildModel({ hereName: "vps-0000abcd", hereSub: LWORDS.yourComputer, owner: true, agents: [agent("work-lead", "walk", "work")], others: [
    { machine: { id: "peer", name: "Unnamed machine" }, agents: [w("work-builder@peerwork", "peerwork", "peer")] },
    { machine: { id: "oldpeer", name: "Unnamed machine" }, agents: [w("work-helper@oldpeer", "oldpeer", "oldpeer")], lastSeen: new Date().toISOString(), why: "Unnamed machine couldn't be reached just now." },
    { machine: { id: "ws-1", name: "Rosa's Mac" }, agents: [] }] });
  const loc = (k) => m.locations.find((l) => l.key === k);
  assert.equal(loc("here").sub, "your computer", "this machine keeps its own word");
  assert.deepEqual([loc("m:peer").name, loc("m:peer").sub, loc("m:peer").via], ["peerwork", "through vps-0000abcd", "vps-0000abcd"], "Core's last fallback, its one rig");
  assert.equal(loc("m:oldpeer").sub, "not reachable", "what Studio knows about reach still shows");
  assert.equal(loc("m:ws-1").name, "Rosa's Mac", "a name Studio has is kept");
  assert.ok(m.locations.every((l) => l.key === "here" || l.sub !== "your computer"), "only this machine is 'your computer'");
  assert.ok(m.locations.every((l) => l.name !== "Unnamed machine"));
  assert.equal(m.rows.find((r) => r.name === "work-builder").loc, "m:peer");
  // Core's own order when nothing names it: a name, else its one rig, else its id in home's registry (never "Unnamed machine").
  assert.equal(pairedName({ id: "p", name: "Unnamed machine" }, [{ rig: "a" }, { rig: "b" }]), "p");
  assert.equal(pairedName({ id: "p", name: "" }, []), "p");
  assert.equal(pairedName({ id: "p", name: " Studio Mac " }, [{ rig: "a" }]), "Studio Mac");
  const h = toHtml(treeTpl(m, { scope: "", agent: "" }, ctxOf(), {}));
  // Nested: inside this machine's group, one level in; the row is its name (plus "not reachable" when it isn't); the hover title says through.
  const here = h.indexOf('data-key="l:here"'), group = h.indexOf("<div class=\"or-tree-group\"", here);
  for (const k of ["m:peer", "m:oldpeer", "m:ws-1"]) {
    const at = h.indexOf(`data-key="l:${k}"`);
    assert.ok(at > group, `${k} is drawn inside this machine's group`);
    assert.match(h.slice(h.lastIndexOf("<div", at), at + 12), /data-level="1"/, `${k} is one level in`);
  }
  assert.match(h, /title="peerwork · through vps-0000abcd · 1 agent"/);
  assert.match(h, /<b>peerwork<\/b><\/span>/, "the row is its name alone");
  assert.match(h, /<b>oldpeer<\/b><\/span>[\s\S]{0,120}?<span class="or-dot offline"/, "not reachable: a dot (its words are the hover title below)");
  assert.match(h, /title="oldpeer · through vps-0000abcd · not reachable · 1 agent"/);
  assert.doesNotMatch(h, /Unnamed machine|<b>peerwork<\/b> <span class="or-tree-sub">/);
  // Its seats sit under it (rig level 2, seat 3: no pod level), and it still opens as a location.
  assert.match(h, /data-level="2" data-key="r:m:peer\|peerwork"/);
  assert.match(h, /data-level="3" data-key="a:m:peer:work-builder@peerwork"/);
  assert.match(h, /href="\/agents\?in=loc%3Am%3Apeer"/);
  // Its own page's title carries the whole "<name> · through <this machine>".
  assert.match(toHtml(locationTpl(m, loc("m:peer"), ctxOf())), /peerwork<span class="v2-titlesub"> · through vps-0000abcd<\/span>/);
});

// A machine that dials in and is refused said only "couldn't read it". Now its location says why, and what to do.
test("a machine linked without Tailscale: refused or never connected is the reason its location shows, by the name the person gave", () => {
  const seat = { id: "m:office-box:a@kernel", seat: "a@kernel", name: "a", rig: "kernel", pod: "advisor", state: "running" };
  const at = new Date(Date.now() - 60_000).toISOString();
  const refused = buildModel({ hereName: "h", agents: [], others: [{ machine: { id: "office-box", name: "office-box", link: "refused" }, agents: [seat], lastSeen: at, why: "office-box couldn't be reached just now." }] });
  const l = refused.locations.find((x) => x.key === "m:office-box");
  assert.equal(l.name, "office-box");
  assert.equal(l.why, "office-box tried to connect, and this Studio refused its key. Link office-box again.");
  assert.equal(l.readAt, null, "the reason, not the stale note");
  assert.equal(l.sub, LWORDS.notReachable);
  assert.equal(l.link, "refused");
  // The page: the header says it isn't connected (never "Running" beside "not reachable"), and the reason is what was seen.
  const page = toHtml(locationTpl(refused, l, ctxOf()));
  assert.match(page, /data-link-state="refused"[^>]*>.*Not connected/s);
  assert.doesNotMatch(page, new RegExp(VWORDS.running));
  assert.match(page, /office-box tried to connect, and this Studio refused its key\. Link office-box again\./);
  const waiting = buildModel({ hereName: "h", agents: [], others: [{ machine: { id: "office-box", name: "office-box", link: "never-connected" }, agents: [] }] });
  assert.match(waiting.locations.find((x) => x.key === "m:office-box").why, /^Waiting for office-box to connect\./);
  // A down link with nothing kept reads Not connected too, never "Running · 0 agents".
  const down = buildModel({ hereName: "h", agents: [], others: [{ machine: { id: "office-box", name: "office-box", link: "down" }, agents: [], why: "office-box couldn't be reached just now." }] });
  const downPage = toHtml(locationTpl(down, down.locations.find((x) => x.key === "m:office-box"), ctxOf()));
  assert.match(downPage, /data-link-state="down"[^>]*>.*Not connected/s); assert.doesNotMatch(downPage, new RegExp(VWORDS.running));
  const up = buildModel({ hereName: "h", agents: [], others: [{ machine: { id: "office-box", name: "office-box", link: "connected" }, agents: [seat] }] });
  assert.equal(up.locations.find((x) => x.key === "m:office-box").why, "");
});

// Needs a look keeps needs-you, stuck, and a network agent disconnected in the last day; every
// other offline or disconnected agent waits in one collapsed "Offline · N" group at the end.
const qrow = (name, extra = {}) => ({ id: `${name}@r`, name, app: "claude-code", rig: "r", pod: "x", loc: "here", kind: "idle", cls: "idle", line: "", words: "Idle",
  needsMe: false, stuck: false, says: "", askText: "", ask: "", log: [], terminal: true, conversation: true, net: false, whose: "", last: null, ...extra });
test("Needs a look narrows: needs-you and stuck however old; a disconnection only for a day; plain offline never", () => {
  const now = Date.parse("2026-12-06T12:00:00Z"), ago = (ms) => new Date(now - ms).toISOString();
  assert.equal(needsLook(qrow("asks", { kind: "offline", needsMe: true, last: ago(9 * LOST_RECENT_MS) }), now), true, "an offline agent with a needs-you stays");
  assert.equal(needsLook(qrow("stuck", { stuck: true, last: ago(9 * LOST_RECENT_MS) }), now), true, "stuck stays however old");
  assert.equal(needsLook(qrow("lost-now", { kind: "disconnected", net: true, last: ago(LOST_RECENT_MS - 60000) }), now), true, "lost within the day");
  assert.equal(needsLook(qrow("lost-old", { kind: "disconnected", net: true, last: ago(LOST_RECENT_MS + 60000) }), now), false, "lost more than a day ago");
  assert.equal(needsLook(qrow("lost-unknown", { kind: "disconnected", net: true, last: null }), now), false, "no readable time isn't recent");
  assert.equal(needsLook(qrow("lost-bad", { kind: "disconnected", net: true, last: "not a date" }), now), false);
  assert.equal(needsLook(qrow("stopped", { kind: "offline", cls: "offline", words: "Offline" }), now), false, "a stopped seat is simply offline");
  assert.equal(quietOffline(qrow("stopped", { kind: "offline" }), now), true);
  assert.equal(quietOffline(qrow("lost-old", { kind: "disconnected", last: ago(2 * LOST_RECENT_MS) }), now), true);
  assert.equal(quietOffline(qrow("seen", { kind: "stale", cls: "idle", words: "Last seen 3 Dec" }), now), false, "'Last seen' (unreachable) stays where it is");
  assert.equal(quietOffline(qrow("asks", { kind: "offline", needsMe: true }), now), false, "never in both groups");
});
test("Cards (All): the quiet Offline group comes last, collapsed, with its words; a filter chip or a pod shows no group", () => {
  const rows = [qrow("busy", { kind: "working", cls: "working", words: "Working" }), qrow("asks", { needsMe: true, kind: "asked", cls: "waiting", words: "Needs you" }),
    qrow("off-a", { kind: "offline", cls: "offline", words: "Offline" }), qrow("off-b", { kind: "offline", cls: "offline", words: "Offline" })];
  const model = { locations: [{ key: "here", name: "harbor-box", kind: "here", rows }] };
  const h = toHtml(cardsTpl(model, rows, parseScope(""), ctxOf(), "default", true));
  assert.match(h, /Needs a look · 1 <span>always first, whatever location<\/span>/, "only the one that needs you");
  assert.match(h, /<section class="v2-section v2-quiet"><details><summary class="v2-sec"><h2 class="v2-sech">Offline · 2<\/h2><\/summary><p class="v2-sub">Stopped on their machines, or disconnected for more than a day\.<\/p>/);
  assert.ok(h.lastIndexOf('data-agent="off-a@r"') > h.indexOf("Offline · 2"), "offline cards sit inside the group, after everything else");
  assert.equal((h.match(/data-agent="off-a@r"/g) ?? []).length, 1, "never repeated under the location");
  assert.doesNotMatch(toHtml(cardsTpl(model, rows.filter((r) => r.kind === "offline"), parseScope(""), ctxOf(), "default", false)), /v2-quiet/, "the Offline chip shows them plainly");
});

// The team's time zone: this machine's page says the daily schedule in the saved
// zone, else UTC on a Hosted machine (never a guess); Change, for everyone admitted, opens the machine's card on openrig.ai in this frame.
test("this machine's page: the team's 07:00 schedule in the saved zone, else UTC; Change for an owner and a collaborator alike, to openrig.ai's places", () => {
  const m = model(), here = m.locations.find((l) => l.key === "here");
  const CARD = "https://openrig.ai/account?view=places&n=net1";
  const owner = toHtml(locationTpl(m, here, ctxOf({ teamZone: "America/Los_Angeles", cloud: { addHosted: CARD } })));
  assert.match(owner, /<p class="v2-sub" data-team-tz>Your team's lead starts its front page at 07:00 Pacific Time each morning\. <a class="or-link" href="https:\/\/openrig\.ai\/account\?view=places&amp;n=net1">Change<\/a><\/p>/);
  assert.doesNotMatch(owner, /America\/Los_Angeles/, "never the IANA string");
  // A collaborator's links come from the same siteLinks (frame.mjs): the account link names the network, so Change.
  const member = siteLinks({ account: { href: "https://openrig.ai/account?n=net1" } });
  const collaborator = toHtml(locationTpl(m, here, ctxOf({ teamZone: "America/Los_Angeles", cloud: member })));
  assert.match(collaborator, /07:00 Pacific Time each morning\. <a class="or-link" href="https:\/\/openrig\.ai\/account\?view=places&amp;n=net1">Change<\/a><\/p>/, "a collaborator gets Change too");
  // No openrig.ai link known (no network): the line, with nothing to open.
  assert.doesNotMatch(toHtml(locationTpl(m, here, ctxOf({ teamZone: "America/Los_Angeles", cloud: {} }))), />Change</);
  assert.equal(scheduleLine({ zone: null, hosted: true, change: CARD }) !== null, true, "a Hosted machine with none saved: UTC, plainly");
  const chat = toHtml(locationTpl(m, m.locations.find((l) => l.key === "chat"), ctxOf({ teamZone: "America/Los_Angeles" })));
  assert.doesNotMatch(chat, /data-team-tz/, "only this machine's own page");
  assert.equal(scheduleLine({ zone: null, hosted: false, change: "" }), null, "a computer of the person's own with none saved says nothing");
  assert.equal(zoneWords("UTC"), "UTC");
});

test("phone: a machine this one pairs sits one level in under it, without repeating 'through <this machine>' (cut at 390 px before)", () => {
  const model = buildModel({ hereName: "Shop fleet", agents: [], others: [{ machine: { id: "shop-b", name: "Shop Twin (shop-b)" }, agents: [
    { id: "m:shop-b:dev-build@shop", seat: "dev-build@shop", name: "dev-build", rig: "shop", pod: "dev", app: "claude-code", state: "running" }] }] });
  const h = toHtml(drillTpl(drillTop(model, [], false)));
  assert.match(h, /data-level="0" data-key="l:here"/);
  assert.match(h, /data-level="1" data-key="l:m:shop-b"><a class="or-tree-item"[^>]*>[\s\S]*?Shop Twin \(shop-b\)<\/b><\/span>/, "one level in, its name alone");
  assert.doesNotMatch(h, /through Shop fleet/, "where it sits says it");
});

// A team launched while the Agents page is open shows without a reload: the wall's SAY_MS tick reads the roster again (at most every
// ROSTER_AGAIN_MS). The page's first read isn't repeated by the first tick.
test("the open Agents page reads the roster again on its tick, so a newly launched team appears; never twice on the first draw", async () => {
  forgetMachines();
  let reads = 0, clock = 0, newTeam = false;
  const realNow = Date.now, realSet = globalThis.setTimeout;
  Date.now = () => realNow() + clock;
  // The tick's SAY_MS wait runs at once, with the clock moved past ROSTER_AGAIN_MS.
  globalThis.setTimeout = (fn, ms, ...a) => ms === 15_000 ? realSet(() => { clock += 16_000; fn(...a); }, 5) : realSet(fn, ms, ...a);
  try {
    const team = { id: "starter-lead@starter", seat: "starter-lead@starter", name: "starter-lead", rig: "starter", pod: "starter", app: "claude-code", state: "running" };
    const ctx = ctxOf({ api: async (p) => p === "/api/studio/agents" ? (reads++, { ok: true, agents: [...structuredClone(ROSTER), ...(newTeam ? [team] : [])] })
      : p === "/api/places/machines/" ? { machines: [] } : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} });
    const el = fakeEl({}), ac = new AbortController();
    const p = agentsMain(el, { in: "", view: "cards", size: "" }, ctx, ac.signal);
    await new Promise((r) => realSet(r, 2));
    assert.equal(reads, 1, "the first draw reads the roster once");
    assert.doesNotMatch(el.innerHTML, /starter-lead/);
    newTeam = true;
    for (let i = 0; i < 100 && !/starter-lead/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    ac.abort(); await p.catch(() => {});
    assert.ok(reads >= 2, "read again on the tick");
    assert.match(el.innerHTML, /starter-lead/, "the new team's agent is drawn without a reload");
  } finally { Date.now = realNow; globalThis.setTimeout = realSet; }
});

// Any Studio shows the whole team, live: an agent started on another machine shows without a reload, on the same tick (no second timer).
test("the open Agents page reads the other machines again on its tick, so an agent started on another machine appears without a reload", async () => {
  forgetMachines();
  let clock = 0, started = false, machineReads = 0;
  const realNow = Date.now, realSet = globalThis.setTimeout;
  Date.now = () => realNow() + clock;
  globalThis.setTimeout = (fn, ms, ...a) => ms === 15_000 ? realSet(() => { clock += 16_000; fn(...a); }, 5) : realSet(fn, ms, ...a);
  try {
    const box = (name) => ({ id: `${name}@box`, seat: `${name}@box`, name, rig: "box", pod: "box", app: "claude-code", state: "running" });
    const ctx = ctxOf({ api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) }
      : p === "/api/places/machines/" ? { machines: [{ id: "box-1", name: "Rosa's box" }] }
      : p === "/api/places/machines/box-1/agents" ? (machineReads++, { agents: [box("box-lead"), ...(started ? [box("box-newcomer")] : [])] })
      : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} });
    const el = fakeEl({}), ac = new AbortController();
    const p = agentsMain(el, { in: "", view: "cards", size: "" }, ctx, ac.signal);
    for (let i = 0; i < 100 && !/box-lead/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    assert.match(el.innerHTML, /box-lead/); assert.doesNotMatch(el.innerHTML, /box-newcomer/);
    started = true;
    for (let i = 0; i < 200 && !/box-newcomer/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    ac.abort(); await p.catch(() => {});
    assert.match(el.innerHTML, /box-newcomer/, "the new agent on the other machine is drawn without a reload");
    assert.ok(machineReads >= 2 && machineReads < 10, `read again on the tick, at most once per kept read (${machineReads})`);
  } finally { Date.now = realNow; globalThis.setTimeout = realSet; forgetMachines(); }
});

// A network-only machine's page shows no resource tiles, so nothing reads them: its id routes nowhere.
test("a network-only machine's page reads no resources", async () => {
  forgetMachines();
  const asked = /** @type {string[]} */ ([]);
  const ctx = ctxOf({ api: async (p) => { asked.push(p); return p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) }
    : p === "/api/places/machines/" ? { machines: [], unrouted: [{ id: "h1", machineId: "h1", name: "Hosted machine 1", kind: "hosted" }] }
    : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {}; } });
  const el = fakeEl({}), ac = new AbortController();
  const p = agentsMain(el, { in: "loc:m:directory:h1", view: "cards", size: "" }, ctx, ac.signal);
  for (let i = 0; i < 100 && !/data-network-only/.test(el.innerHTML); i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 20));
  ac.abort(); await p.catch(() => {});
  assert.match(el.innerHTML, /data-network-only/, "its page is drawn");
  assert.deepEqual(asked.filter((x) => x.startsWith("/api/places/resources/")), [], "no resource read for it");
  forgetMachines();
});

// The network-only machines come with the list: they need no read, so a paired machine whose read never answers doesn't hold them back.
test("a network-only machine shows while a paired machine's read is still out", async () => {
  forgetMachines();
  const ctx = ctxOf({ api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) }
    : p === "/api/places/machines/" ? { machines: [{ id: "slow-box", name: "Slow box" }], unrouted: [{ id: "h1", machineId: "h1", name: "Hosted machine 1", kind: "hosted" }] }
    : p === "/api/places/machines/slow-box/agents" ? new Promise(() => {})
    : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} });
  const el = fakeEl({}), ac = new AbortController();
  const p = agentsMain(el, { in: "loc:m:directory:h1", view: "cards", size: "" }, ctx, ac.signal);
  for (let i = 0; i < 100 && !/data-network-only/.test(el.innerHTML); i++) await new Promise((r) => setTimeout(r, 5));
  ac.abort(); await p.catch(() => {});
  assert.match(el.innerHTML, /data-network-only/, "its page is drawn without waiting for Slow box");
  forgetMachines();
});

// A refresh that fails (Studio didn't answer for that machine) keeps the machine's last good agents, said as of when, never blanks them;
// a good read with no agents still clears them.
test("a failed refresh of another machine keeps its last good agents; a good empty read clears them", async () => {
  forgetMachines(); _forgetLast();
  let clock = 0, mode = "good", failedReads = 0;
  const ac = new AbortController();
  const realNow = Date.now, realSet = globalThis.setTimeout;
  Date.now = () => realNow() + clock;
  globalThis.setTimeout = (fn, ms, ...a) => ms === 15_000 ? realSet(() => { clock += 16_000; fn(...a); }, 5) : realSet(fn, ms, ...a);
  try {
    const box = (name) => ({ id: `${name}@box`, seat: `${name}@box`, name, rig: "box", pod: "box", app: "claude-code", state: "running" });
    const ctx = ctxOf({ api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) }
      : p === "/api/places/machines/" ? { machines: [{ id: "box-1", name: "Rosa's box" }] }
      : p === "/api/places/machines/box-1/agents" ? (mode === "good" ? { agents: [box("box-lead")] } : mode === "empty" ? { agents: [] } : (failedReads++, { ok: false, why: "Studio didn't answer." }))
      : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} });
    const el = fakeEl({});
    const p = agentsMain(el, { in: "", view: "cards", size: "" }, ctx, ac.signal);
    for (let i = 0; i < 100 && !/box-lead/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    assert.match(el.innerHTML, /box-lead/);
    mode = "failing";
    for (let i = 0; i < 300 && failedReads < 3; i++) await new Promise((r) => realSet(r, 5));
    await new Promise((r) => realSet(r, 20));
    assert.ok(failedReads >= 3, `the failing reads happened (${failedReads})`);
    assert.match(el.innerHTML, /box-lead/, "its last good agents stay after failed refreshes");
    mode = "empty";
    for (let i = 0; i < 300 && /box-lead/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    ac.abort(); await p.catch(() => {});
    assert.doesNotMatch(el.innerHTML, /box-lead/, "a good read with no agents clears them");
  } finally { ac.abort(); Date.now = realNow; globalThis.setTimeout = realSet; forgetMachines(); }
});

// Back on Agents, each machine starts from the last page's read; a first read that fails keeps those agents (as of their read), never
// blanking them until a later read succeeds.
test("returning to Agents with a machine whose read now fails keeps its agents from before", async () => {
  forgetMachines(); _forgetLast();
  let mode = "good";
  const box = (name) => ({ id: `${name}@box`, seat: `${name}@box`, name, rig: "box", pod: "box", app: "claude-code", state: "running" });
  const api = async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) }
    : p === "/api/places/machines/" ? { machines: [{ id: "box-1", name: "Rosa's box" }] }
    : p === "/api/places/machines/box-1/agents" ? (mode === "good" ? { agents: [box("box-lead")], readTime: new Date().toISOString() } : { ok: false, why: "Studio didn't answer." })
    : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {};
  const first = new AbortController(), el1 = fakeEl({});
  const p1 = agentsMain(el1, { in: "", view: "cards", size: "" }, ctxOf({ api }), first.signal);
  for (let i = 0; i < 100 && !/box-lead/.test(el1.innerHTML); i++) await new Promise((r) => setTimeout(r, 5));
  assert.match(el1.innerHTML, /box-lead/);
  await new Promise((r) => setTimeout(r, 30));
  first.abort(); await p1.catch(() => {});
  forgetMachines(); mode = "failing";
  let reads = 0;
  const api2 = async (p) => { if (p === "/api/places/machines/box-1/agents") reads++; return api(p); };
  const again = new AbortController(), el2 = fakeEl({});
  const p2 = agentsMain(el2, { in: "", view: "cards", size: "" }, ctxOf({ api: api2 }), again.signal);
  for (let i = 0; i < 100 && reads < 1; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 60));
  try { assert.ok(reads >= 1, "the machine was read again"); assert.match(el2.innerHTML, /box-lead/, "its agents from before stay after a failed first read"); }
  finally { again.abort(); await p2.catch(() => {}); forgetMachines(); _forgetLast(); }
});

// The machine list's failure is held apart from the machines (the tree says it): it's there when the list fails (the machines shown stay),
// and goes once the list reads again, even when it then lists no machines.
test("a machine list that fails, then reads again, says so and then stops saying so, whatever the machines", async () => {
  for (const [before, after, want] of [["failing", "none", [true, false]], ["one", "failing", [false, true]]]) {
    forgetMachines(); _forgetLast();
    let clock = 0, mode = before, listReads = 0;
    const ac = new AbortController(), realNow = Date.now, realSet = globalThis.setTimeout;
    Date.now = () => realNow() + clock;
    globalThis.setTimeout = (fn, ms, ...a) => ms === 15_000 ? realSet(() => { clock += 16_000; fn(...a); }, 5) : realSet(fn, ms, ...a);
    const WHY = "The machine list is out right now.";
    try {
      const ctx = ctxOf({ api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) }
        : p === "/api/places/machines/" ? (listReads++, mode === "failing" ? { ok: false, why: WHY } : mode === "none" ? { machines: [] } : { machines: [{ id: "box-1", name: "Rosa's box" }] })
        : p === "/api/places/machines/box-1/agents" ? { agents: [{ id: "box-lead@box", seat: "box-lead@box", name: "box-lead", rig: "box", pod: "box", app: "claude-code", state: "running" }] }
        : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} });
      const el = fakeEl({});
      const p = agentsMain(el, { in: "", view: "cards", size: "" }, ctx, ac.signal);
      const says = () => _othersListWhy(ctx) === WHY;
      for (let i = 0; i < 100 && says() !== want[0]; i++) await new Promise((r) => realSet(r, 5));
      assert.equal(says(), want[0], `${before}: said ${want[0]}`);
      const at = listReads; mode = after;
      for (let i = 0; i < 400 && (listReads < at + 2 || says() !== want[1]); i++) await new Promise((r) => realSet(r, 5));
      assert.equal(says(), want[1], `${before} then ${after}: said ${want[1]}`);
      if (after === "failing") assert.match(el.innerHTML, /box-lead/, "the machines shown stay");
      ac.abort(); await p.catch(() => {});
    } finally { ac.abort(); Date.now = realNow; globalThis.setTimeout = realSet; forgetMachines(); }
  }
});

// One machine whose read never answers doesn't hold the others' refresh: the reads of a refresh are bounded (OTHERS_READ_MS), so the next
// tick reads the rest again.
test("a machine whose read never answers doesn't stop the other machines from refreshing", async () => {
  forgetMachines(); _forgetLast();
  let clock = 0, started = false, boxReads = 0;
  const ac = new AbortController(), realNow = Date.now, realSet = globalThis.setTimeout;
  Date.now = () => realNow() + clock;
  globalThis.setTimeout = (fn, ms, ...a) => ms === 15_000 ? realSet(() => { clock += 16_000; fn(...a); }, 5) : ms === 45_000 ? realSet(() => { clock += 46_000; fn(...a); }, 30) : realSet(fn, ms, ...a);
  try {
    const box = (name) => ({ id: `${name}@box`, seat: `${name}@box`, name, rig: "box", pod: "box", app: "claude-code", state: "running" });
    const ctx = ctxOf({ api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) }
      : p === "/api/places/machines/" ? { machines: [{ id: "box-1", name: "Rosa's box" }, { id: "stuck", name: "Stuck box" }] }
      : p === "/api/places/machines/box-1/agents" ? (boxReads++, { agents: [box("box-lead"), ...(started ? [box("box-newcomer")] : [])] })
      : p === "/api/places/machines/stuck/agents" ? new Promise(() => {})
      : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} });
    const el = fakeEl({});
    const p = agentsMain(el, { in: "", view: "cards", size: "" }, ctx, ac.signal);
    for (let i = 0; i < 100 && !(boxReads && /box-lead/.test(el.innerHTML)); i++) await new Promise((r) => realSet(r, 5));
    assert.match(el.innerHTML, /box-lead/); assert.equal(boxReads, 1, "drawn from its first read");
    started = true;
    for (let i = 0; i < 400 && !/box-newcomer/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    ac.abort(); await p.catch(() => {});
    assert.match(el.innerHTML, /box-newcomer/, "Rosa's box refreshed though Stuck box never answered");
  } finally { ac.abort(); Date.now = realNow; globalThis.setTimeout = realSet; forgetMachines(); }
});

test("multi-machine regressions: an added machine's page adds no location; another machine's unread rigs are named; a failed machine list is said", async () => {
  const { buildModel } = await import("../web/places/agents/locations.mjs");
  const m = buildModel({ hereName: "desk", agents: [], others: [{ machine: { id: "m2", name: "box two" }, agents: [], unreadRigs: ["research", "ops"] }] });
  const l = m.locations.find((x) => x.key === "m:m2");
  assert.equal(l.why, "Agents in research, ops couldn't be read just now. They show as last seen.", "named, never '0 agents' alone");
  const failed = Object.assign([], { listWhy: "Your other machines couldn't be listed just now. Check again in a moment." });
  assert.ok(buildModel({ hereName: "desk", agents: [], others: failed }).notes.includes(failed.listWhy), "the failed list is said");
  const top = toHtml(drillTpl(drillTop(model(), [], true)));
  assert.doesNotMatch(top, /data-key="add"/, "an added machine's own page: no Add a location");
  assert.match(toHtml(drillTpl(drillTop(model(), []))), /data-key="add"/);
  const v = fs.readFileSync(new URL("../web/places/agents/views.mjs", import.meta.url), "utf8");
  assert.match(v, /onMachinePage\(ctx\) \? nothing : row\(0, \{ key: "add"/);
  assert.match(v, /if \(was\) \{ seeded\.add\(m\.id\);[^}]*return was; \}/, "a machine the last page read starts from that read, not 'still reading'");
  assert.match(v, /: l\.why \? nothing : html`<p class="v2-none">\$\{VWORDS\.none\}<\/p>`/);
});

test("a Hosted box's generic rig 'hosted' reads as its team in the tree, the rigs table and the rig page", () => {
  const v = fs.readFileSync(new URL("../web/places/agents/views.mjs", import.meta.url), "utf8");
  // The location is "Hosted machine <n>"; the rig is its team (l.team), else the location's name.
  assert.match(v, /rig === HOSTED_RIG && \(l\?\.team \|\| l\?\.name\) \? String\(l\.team \|\| l\.name\) : rig/);
  assert.match(v, /import \{ HOSTED_RIG \} from "\.\/agent-page\.mjs";/, "one constant");
  assert.match(v, /label: rigName\(rig, l\) \|\| "—", text: rigName\(rig, l\),/, "the tree");
  assert.match(v, /<b>\$\{rigName\(g\.rig, l\) \|\| "—"\}<\/b><\/a>/, "the location's rigs table");
  assert.match(v, /scope\.kind === "rig" \? rigName\(scope\.rig \?\? "", loc\) \|\| "—"/, "the rig page's title");
});

// A Hosted box's sign-in ask showed on the lead's card as raw Markdown.
test("the ask on an agent's card reads as words: a Markdown link as its text, a machine path as the file name", async () => {
  const { askLine } = await import("../web/places/agents/locations.mjs");
  const ask = { title: "General team: sign in to Claude", body: "Sign in from its Sign-ins page: [Sign in to Claude on General team](https://x.rigs.example/accounts)" };
  assert.equal(askLine(ask), "General team: sign in to Claude Sign in from its Sign-ins page: Sign in to Claude on General team");
  assert.equal(askLine({ title: "Ship /home/hosted/work/site/index.html?", body: "" }), "Ship index.html?");
  assert.equal(askLine(null), "");
});

test("everyone admitted gets Restart and Remove on an agent's About", async () => {
  const { aboutWrites } = await import("../web/places/agents/agent-page.mjs");
  for (const access of ["owner", "collaborator"]) {
    const el = { innerHTML: "", closest: () => null }, ac = new AbortController();
    /** @type {any} */ (el)._$litPart$ = { _$AI: (/** @type {any} */ v) => { el.innerHTML = toHtml(v); } };   // lit draws straight into it
    aboutWrites(/** @type {any} */ (el), { id: "w@team", name: "w", rig: "team" }, { ...ctxOf(), access, api: async () => null }, ac.signal, { canSend: true });
    assert.match(el.innerHTML, /data-restart/, access); assert.match(el.innerHTML, /data-remove/, access);
    ac.abort();
  }
});

// A failed read keeps the last good agents only for the same machine (its alias may now reach another), and for at most the time the
// server keeps them too.
test("a failed read keeps the last good agents only for the same directory machine, and not past ten minutes", () => {
  const agents = [{ id: "lead@box", seat: "lead@box", name: "lead" }];
  const prev = { machine: { id: "box", name: "Box", machineId: "m-old" }, agents, lastSeen: new Date(Date.now() - 60_000).toISOString() };
  const failed = (/** @type {string | undefined} */ machineId) => ({ machine: { id: "box", name: "Box", ...(machineId ? { machineId } : {}) }, agents: [], why: "Studio didn't answer." });
  assert.equal(keepGood(prev, failed("m-old"), undefined).agents, agents, "the same machine keeps them");
  assert.equal(keepGood(prev, failed(undefined), undefined).agents, agents, "an unknown machine id keeps them (no identity to compare)");
  assert.deepEqual(keepGood(prev, failed("m-new"), undefined).agents, [], "the alias now reaches another machine: none of the old ones");
  const old = { ...prev, lastSeen: new Date(Date.now() - 11 * 60_000).toISOString() };
  assert.deepEqual(keepGood(old, failed("m-old"), undefined).agents, [], "read over ten minutes ago: not kept");
});

// The first read's final answer never replaces a newer refresh's list (a machine the refresh no longer lists doesn't come back).
test("a slow first read never brings back a machine a newer refresh removed", async () => {
  forgetMachines(); _forgetLast();
  let clock = 0, release = () => {};
  /** @type {string[] | null} */ let listed = ["box-1", "box-2"];
  const ac = new AbortController();
  const realNow = Date.now, realSet = globalThis.setTimeout;
  Date.now = () => realNow() + clock;
  globalThis.setTimeout = (fn, ms, ...a) => ms === 15_000 ? realSet(() => { clock += 16_000; fn(...a); }, 5) : realSet(fn, ms, ...a);
  const box = (name) => ({ id: `${name}@box`, seat: `${name}@box`, name, rig: "box", pod: "box", app: "claude-code", state: "running" });
  const slow = new Promise((r) => { release = () => r({ agents: [box("two-lead")] }); });
  let firstTwo = true;
  try {
    const ctx = ctxOf({ api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) }
      : p === "/api/places/machines/" ? (listed ? { machines: listed.map((id) => ({ id, name: id === "box-1" ? "Rosa's box" : "June's box" })) } : new Promise(() => {}))
      : p === "/api/places/machines/box-1/agents" ? { agents: [box("one-lead")] }
      : p === "/api/places/machines/box-2/agents" ? (firstTwo ? (firstTwo = false, slow) : { agents: [box("two-lead")] })
      : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} });
    const el = fakeEl({});
    const p = agentsMain(el, { in: "", view: "cards", size: "" }, ctx, ac.signal);
    for (let i = 0; i < 100 && !/one-lead/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    assert.match(el.innerHTML, /one-lead/);
    listed = ["box-1"]; forgetMachines();
    for (let i = 0; i < 300 && /June&#39;s box|June's box/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    assert.doesNotMatch(el.innerHTML, /June&#39;s box|June's box/, "the refresh removed June's box");
    // No later refresh lands (the next list read never answers), so only the first read's answer could change the list now.
    listed = null; forgetMachines(); await new Promise((r) => realSet(r, 30));
    release();
    await new Promise((r) => realSet(r, 60));
    ac.abort(); await p.catch(() => {});
    assert.doesNotMatch(el.innerHTML, /two-lead|June&#39;s box|June's box/, "the first read's late answer doesn't bring it back");
  } finally { ac.abort(); Date.now = realNow; globalThis.setTimeout = realSet; forgetMachines(); _forgetLast(); }
});

// A refresh whose list reads well shows that list's machines as soon as it lands: a machine it no longer lists goes, and a new network-only
// machine comes, while another machine's read is still out.
test("a refresh's new list shows before a stalled machine read finishes", async () => {
  forgetMachines(); _forgetLast();
  let clock = 0, phase = 1;
  const ac = new AbortController();
  const realNow = Date.now, realSet = globalThis.setTimeout;
  Date.now = () => realNow() + clock;
  globalThis.setTimeout = (fn, ms, ...a) => ms === 15_000 ? realSet(() => { clock += 16_000; fn(...a); }, 5) : realSet(fn, ms, ...a);
  const box = (name) => ({ id: `${name}@box`, seat: `${name}@box`, name, rig: "box", pod: "box", app: "claude-code", state: "running" });
  try {
    const ctx = ctxOf({ api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) }
      : p === "/api/places/machines/" ? (phase === 1 ? { machines: [{ id: "box-1", name: "Rosa's box" }], unrouted: [{ id: "old-1", machineId: "old-1", name: "Old network box", kind: "own" }] }
        : { machines: [{ id: "box-1", name: "Rosa's box" }], unrouted: [{ id: "new-1", machineId: "new-1", name: "New network box", kind: "own" }] })
      : p === "/api/places/machines/box-1/agents" ? (phase === 1 ? { agents: [box("one-lead")] } : new Promise(() => {}))
      : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} });
    const el = fakeEl({});
    const p = agentsMain(el, { in: "", view: "tree", size: "" }, ctx, ac.signal);
    for (let i = 0; i < 100 && !/Old network box/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    assert.match(el.innerHTML, /Old network box/);
    phase = 2; forgetMachines();
    for (let i = 0; i < 300 && !/New network box/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    ac.abort(); await p.catch(() => {});
    assert.match(el.innerHTML, /New network box/, "the new list's machine shows");
    assert.doesNotMatch(el.innerHTML, /Old network box/, "the machine it no longer lists goes");
    assert.match(el.innerHTML, /one-lead/, "the machine still being read keeps its agents");
  } finally { ac.abort(); Date.now = realNow; globalThis.setTimeout = realSet; forgetMachines(); _forgetLast(); }
});

// The same, when the refresh lists the same machines: its newer read of one machine stands over the first read's older answer.
test("a slow first read never replaces a newer refresh's read of a machine, when the list is unchanged", async () => {
  forgetMachines(); _forgetLast();
  let clock = 0, gen = "old", release = () => {}, twoReads = 0;
  const ac = new AbortController();
  const realNow = Date.now, realSet = globalThis.setTimeout;
  Date.now = () => realNow() + clock;
  globalThis.setTimeout = (fn, ms, ...a) => ms === 15_000 ? realSet(() => { clock += 16_000; fn(...a); }, 5) : realSet(fn, ms, ...a);
  const box = (name) => ({ id: `${name}@box`, seat: `${name}@box`, name, rig: "box", pod: "box", app: "claude-code", state: "running" });
  const slow = new Promise((r) => { release = () => r({ agents: [box("two-lead")] }); });
  try {
    const ctx = ctxOf({ api: async (p) => p === "/api/studio/agents" ? { ok: true, agents: structuredClone(ROSTER) }
      : p === "/api/places/machines/" ? { machines: [{ id: "box-1", name: "Rosa's box" }, { id: "box-2", name: "June's box" }] }
      : p === "/api/places/machines/box-1/agents" ? { agents: [box(gen === "old" ? "old-lead" : "new-lead")] }
      // The first read of box-2 is held; every later one never answers, so the refresh's own final answer never lands.
      : p === "/api/places/machines/box-2/agents" ? (twoReads++ === 0 ? slow : new Promise(() => {}))
      : p === "/api/places/needs/items" ? { items: [] } : p.startsWith("/api/studio/agents/latest") ? { agents: [] } : {} });
    const el = fakeEl({});
    const p = agentsMain(el, { in: "", view: "cards", size: "" }, ctx, ac.signal);
    for (let i = 0; i < 100 && !/old-lead/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    assert.match(el.innerHTML, /old-lead/);
    gen = "new"; forgetMachines();
    for (let i = 0; i < 300 && !/new-lead/.test(el.innerHTML); i++) await new Promise((r) => realSet(r, 5));
    assert.match(el.innerHTML, /new-lead/, "the refresh read box-1 again");
    release();
    await new Promise((r) => realSet(r, 60));
    ac.abort(); await p.catch(() => {});
    assert.match(el.innerHTML, /new-lead/, "the newer read stands");
    assert.doesNotMatch(el.innerHTML, /old-lead/, "the first read's older answer doesn't come back");
  } finally { ac.abort(); Date.now = realNow; globalThis.setTimeout = realSet; forgetMachines(); _forgetLast(); }
});
