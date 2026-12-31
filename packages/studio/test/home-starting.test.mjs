// The first look tells the truth about the team starting. Home said "...are ready. Ask them for anything." as soon as a lead was
// configured, before the lead's seat existed; it now says "Starting your team, about a minute per agent." until the host says the lead is
// ready (leadUp, from Core's kernel status, or the lead node's startupStatus). And where the person has no terminal (the host's noShell), Home never tells them to run "rig daemon stop / start".
// Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHost, loadConfig } from "../server/host.mjs";
import home, * as homeMod from "../web/places/home/index.mjs";
import { kept, takeArrival } from "../web/places/agents/index.mjs";
const { todayTpl, TWORDS } = homeMod;
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";

const LEAD = "operator-agent@kernel";
const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: LEAD, customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };

test("the words", () => {
  assert.equal(TWORDS.starting, "Starting your team, about a minute per agent.");
  assert.equal(TWORDS.signedOut.restartNoShell, "Your machine restarts it on its own. If it doesn't within a few minutes, contact whoever runs this machine.");
});

/** The host's agents answer, for the lead `lead`, over a Core whose lead's rig lists `nodes` (null: no such rig yet), whose kernel status
 *  reads `kernel` (its kernel_state; null: unread), and a roster listing `roster`. */
async function agents(t, { lead = LEAD, roster = null, nodes = null, psOk = true, kernel = null, kernelAgents = [], kernelMore = {} } = {}) {
  const cfg = { ...CFG, lead };
  const rig = lead.split("@")[1];
  const chat = { handle: async (_req, verb) => verb === "roster" ? (roster ? [200, { groups: [{ agents: roster }] }] : [500, { why: "The Studio's team couldn't be read." }]) : [404, {}] };
  const fetchImpl = async (url) => { const u = String(url);
    if (u.endsWith("/api/ps")) return psOk ? new Response(JSON.stringify(nodes ? [{ rigId: "rig-k", name: rig }] : []), { status: 200 }) : new Response("{}", { status: 503 });
    if (u.endsWith("/api/rigs/rig-k/nodes")) return new Response(JSON.stringify(nodes ?? []), { status: 200 });
    if (u.endsWith("/api/kernel/status")) return kernel ? new Response(JSON.stringify({ kernel_state: kernel, agents: kernelAgents, ...kernelMore }), { status: 200 }) : new Response("{}", { status: 503 });
    return new Response("{}", { status: 404 }); };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  return (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
}
const listed = (seat, logicalId) => ({ key: `k-${seat}`, seat, runtime: "claude-code", logicalId, available: true, conversation: "c", state: "running" });

// The kernel (the Advisor and Operator) is ready only when Core's kernel status says so: every kernel node has a session and its agents
// are ready. A node, or a roster entry, exists before its agent has started (Core creates the node, then launches it).
test("the host says the kernel is ready only on Core's kernel_state ready: starting while booting or partial_ready; nothing when unread", async (t) => {
  const operator = [{ canonicalSessionName: LEAD, runtime: "claude-code", startupStatus: "ready" }];
  assert.equal((await agents(t, { kernel: "booting", nodes: [{ canonicalSessionName: "advisor-lead@kernel", runtime: "claude-code", startupStatus: null }] })).leadUp, false,
    "the kernel's first node exists, still launching: starting, never ready");
  assert.equal((await agents(t, { kernel: "partial_ready", roster: [listed(LEAD, "operator.agent")], nodes: operator })).leadUp, false,
    "the Operator is listed and ready, but not every kernel agent is: still starting");
  assert.equal((await agents(t, { kernel: "ready", roster: [listed(LEAD, "operator.agent")], nodes: operator })).leadUp, true, "every kernel agent is ready");
  assert.equal((await agents(t, { kernel: null, roster: [listed(LEAD, "operator.agent")], nodes: operator })).leadUp, undefined,
    "the kernel's status unread: nothing said, never ready");
  assert.equal((await agents(t, { kernel: "degraded", nodes: operator })).leadUp, false, "degraded (past Core's 90 s deadline, still going): still starting, never ready");
  // #5275: Core started Claude while its sign-in check couldn't decide. Its seats having started doesn't show they can work.
  assert.equal((await agents(t, { kernel: "ready", roster: [listed(LEAD, "operator.agent")], nodes: operator,
    kernelMore: { sign_in_unconfirmed: "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran." } })).leadUp, undefined,
    "ready with Claude's sign-in unconfirmed: no ready claim, and not starting either");
});

// Core's partial_ready also covers a kernel agent that's down, failed or waiting for attention: that team isn't starting, so Home claims
// neither ready nor starting, and shows the box.
test("partial_ready counts as starting only while every not-ready kernel agent is still starting; a down or failed one says nothing", async (t) => {
  const operator = [{ canonicalSessionName: LEAD, runtime: "claude-code", startupStatus: "ready" }];
  const ag = (startup_status, extra = {}) => ({ session_name: "operator-agent@kernel", runtime: "claude-code", startup_status, ...extra });   // Core's own field names
  const adv = { session_name: "advisor-lead@kernel", runtime: "claude-code", startup_status: "ready" };
  const run = (kernelAgents) => agents(t, { kernel: "partial_ready", roster: [listed(LEAD, "operator.agent")], nodes: operator, kernelAgents });
  assert.equal((await run([adv, ag("pending")])).leadUp, false, "the Operator still launching: starting");
  assert.equal((await run([adv, ag("ready", { down: true })])).leadUp, undefined, "the Operator stopped, the Advisor ready: no starting line, no ready claim");
  assert.equal((await run([adv, ag("failed")])).leadUp, undefined, "a failed agent: not starting");
  assert.equal((await run([adv, ag("attention_required")])).leadUp, undefined, "an agent waiting for attention: not starting");
  assert.equal((await run([adv, ag("pending", { down: true })])).leadUp, undefined, "pending but its session is gone: not starting");
  const boot = (kernelAgents) => agents(t, { kernel: "booting", nodes: operator, kernelAgents });
  assert.equal((await boot([])).leadUp, false, "booting with no agents listed yet: starting");
  assert.equal((await boot([{ ...adv, startup_status: "pending" }, ag(null)])).leadUp, false, "booting, both still launching: starting");
  assert.equal((await boot([{ ...adv, startup_status: "attention_required" }, ag("attention_required")])).leadUp, undefined,
    "booting with both waiting for attention (a first boot's question): not 'starting', nothing claimed");
});

// Any other lead: its own node's startup state (startupStatus), roster or not.
test("the host says another lead is up only once its node's startupStatus is ready: pending or no session is starting; nothing when unread", async (t) => {
  const lead = "lead-agent@team";
  const node = (/** @type {any} */ startupStatus) => [{ canonicalSessionName: lead, runtime: "claude-code", startupStatus }];
  assert.equal((await agents(t, { lead, nodes: null })).leadUp, false, "no rig yet: the lead's seat doesn't exist");
  assert.equal((await agents(t, { lead, nodes: [{ canonicalSessionName: "other@team", runtime: "claude-code", startupStatus: "ready" }] })).leadUp, false,
    "another agent's node only: the lead's seat doesn't exist yet");
  assert.equal((await agents(t, { lead, nodes: node(null) })).leadUp, false, "its node exists with no session yet: starting");
  assert.equal((await agents(t, { lead, roster: [listed(lead, "lead.agent")], nodes: node("pending") })).leadUp, false,
    "listed, but its agent is still starting: starting, never ready");
  assert.equal((await agents(t, { lead, roster: [listed(lead, "lead.agent")], nodes: node("ready") })).leadUp, true, "its agent is ready");
  assert.equal((await agents(t, { lead, nodes: node("ready") })).leadUp, true, "ready, with no roster");
  assert.equal((await agents(t, { lead, nodes: node("failed") })).leadUp, undefined, "failed: neither ready nor starting, so nothing said");
  assert.equal((await agents(t, { lead, roster: [listed(lead, "lead.agent")], nodes: [{ canonicalSessionName: lead, runtime: "claude-code" }] })).leadUp, undefined,
    "a Core that doesn't say its startup state: nothing said");
  assert.equal((await agents(t, { lead, roster: null, psOk: false })).leadUp, undefined, "Core unread: nothing said, never a guess");
});

const ctx = { href: (/** @type {any} */ t) => (t.agent ? `/agents/${t.agent}?tab=${t.tab}` : "/needs") };
const base = { name: "Bench", lead: LEAD, talk: "/t", apps: [], done: [], needs: 0, foot: "", ctx };

test("Home says 'Starting your team' until the lead's seat is up, never 'ready'; then the line and the box; unknown: the box without 'ready'", () => {
  const starting = toHtml(todayTpl({ ...base, leadUp: false }));
  assert.match(starting, /data-today-starting>Starting your team, about a minute per agent\.<\/p>/);
  assert.doesNotMatch(starting, /ready|data-today-ask|something above/, "no 'ready', no box, no pointer to a box");
  const up = toHtml(todayTpl({ ...base, leadUp: true }));
  assert.match(up, /Your Advisor and Operator are ready\. Ask them for anything\./); assert.match(up, /data-today-ask/);
  assert.doesNotMatch(up, /Starting your team/);
  const unknown = toHtml(todayTpl({ ...base, leadUp: null }));
  assert.match(unknown, /data-today-ask/); assert.doesNotMatch(unknown, /ready|Starting your team/);
  const reading = toHtml(todayTpl({ ...base, leadUp: null, askReading: true }));
  assert.doesNotMatch(reading, /ready|Starting your team|data-today-ask/, "while the agents answer is on its way: neither");
  // A sign-in still needed comes first, as before.
  assert.match(toHtml(todayTpl({ ...base, leadUp: false, signin: "claude" })), /need Claude signed in first/);
});

test("Home, drawn: 'Starting your team' while the host says the lead isn't up, the line and box once it is", async () => {
  const draw = async (roster) => {
    const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
    const c = { lead: LEAD, workspace: "Bench", api: async (u) => (String(u).startsWith("/api/places/home/press") ? { ok: true, empty: true, groups: [] } : String(u) === "/api/studio/agents" ? roster
      : String(u) === "/api/places/needs/badge" ? { count: 0 } : {}), href: ctx.href, go() {}, live() {}, has: () => false, store: { get: () => null, set() {} } };
    await home.main(el, {}, c, new AbortController().signal);
    return el.innerHTML;
  };
  const before = await draw({ agents: [], why: "The Studio's team couldn't be read.", leadNotUp: true, leadUp: false });
  assert.match(before, /Starting your team, about a minute per agent\./); assert.doesNotMatch(before, /are ready/);
  const after = await draw({ agents: [{ id: LEAD, rig: "kernel", about: { logicalId: "operator.agent" } }], leadUp: true });
  assert.match(after, /Your Advisor and Operator are ready\./); assert.doesNotMatch(after, /Starting your team/);
  // Listed, with no word from the host on whether it's ready (a read that couldn't say): the box, never "ready".
  const unsaid = await draw({ agents: [{ id: LEAD, rig: "kernel", about: { logicalId: "operator.agent" } }] });
  assert.doesNotMatch(unsaid, /are ready/); assert.doesNotMatch(unsaid, /Starting your team/); assert.match(unsaid, /data-today-ask/);
});

test("where the person has no terminal (noShell), Home never says 'rig daemon stop / start'; with a shell, today's advice", () => {
  const blocked = { ...base, lead: "", blocked: true, signinOk: true };
  for (const o of [{ providers: ["claude"], signedIn: ["claude"] }, { providers: null }, {}]) {
    const none = toHtml(todayTpl({ ...blocked, ...o, noShell: true }));
    assert.match(none, /<p data-today-restart>Your machine restarts it on its own\. If it doesn(?:&#39;|')t within a few minutes, contact whoever runs this machine\.<\/p>/, JSON.stringify(o));
    assert.doesNotMatch(none, /rig daemon/);
    const shell = toHtml(todayTpl({ ...blocked, ...o }));
    assert.match(shell, /<code class="mono">rig daemon stop<\/code>, then <code class="mono">rig daemon start<\/code>/);
    assert.doesNotMatch(shell, /restarts it on its own/);
  }
});

// Every branch of Core's "no coding agent signed in" (which agents were chosen read or not, Sign-ins answering here or not): with no
// terminal, no command at all, only Studio's own Sign-ins page.
test("where the person has no terminal (noShell), no sign-in branch shows a command: only Studio's Sign-ins page", () => {
  const blocked = { ...base, lead: "", blocked: true };
  const commands = /<code|rig config get provider\.selected|claude auth login|codex login|rig daemon/;
  for (const o of [{ providers: null, signinOk: true }, { providers: null, signinOk: false }, { providers: ["claude"], signinOk: false }, { providers: [], signinOk: false },
    { providers: ["codex"], signinOk: true }, { providers: ["claude"], signedIn: ["claude"], signinOk: false }]) {
    const none = toHtml(todayTpl({ ...blocked, ...o, noShell: true }));
    assert.doesNotMatch(none, commands, JSON.stringify(o));
    if (!o.signedIn) assert.match(none, /<a class="or-btn primary" href="\/accounts" data-today-signin-go>Go to Sign-ins<\/a>/, JSON.stringify(o));
  }
  const unread = toHtml(todayTpl({ ...blocked, providers: null, signinOk: false, noShell: true }));
  assert.match(unread, /<p data-today-which>Sign in on the Sign-ins page, or ask whoever runs this machine which one it uses\.<\/p>/);
  const noSignins = toHtml(todayTpl({ ...blocked, providers: ["claude"], signinOk: false, noShell: true }));
  assert.match(noSignins, /<p data-today-signin-cmd>Sign in on the Sign-ins page\.<\/p>/);
  // With a shell, today's commands.
  assert.match(toHtml(todayTpl({ ...blocked, providers: null, signinOk: false })), /<code class="mono">rig config get provider\.selected<\/code>/);
  assert.match(toHtml(todayTpl({ ...blocked, providers: ["claude"], signinOk: false })), /<code class="mono">claude auth login<\/code>/);
});

test("the host reads noShell from its config and tells the page; without it, nothing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-noshell-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "studio-ui.json");
  fs.writeFileSync(f, JSON.stringify({ port: 0, workspace: "Bench", noShell: true }));
  assert.equal(loadConfig(f, {}, { log: () => {} }).noShell, true);
  fs.writeFileSync(f, JSON.stringify({ port: 0, workspace: "Bench" }));
  assert.equal(loadConfig(f, {}, { log: () => {} }).noShell, false);
  const info = async (extra) => {
    const cfg = { ...CFG, ...extra };
    const h = await createHost(cfg, { boxChat: { handle: async () => [404, {}] }, fetchImpl: async () => new Response("{}", { status: 404 }) });
    h.reach.network = async () => ({ known: true, none: true });
    const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
    return (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/info`)).json();
  };
  assert.equal((await info({ noShell: true })).noShell, true);
  assert.equal((await info({})).noShell, undefined);
});

// Opened while the team starts, Home followed nothing: it said "Starting your team" until the person navigated away or reloaded, long
// after the lead was ready. The same open page now reads the agents answer again while the lead is starting, and once the host says it's
// ready, the line and the Ask box appear in place, aimed where the agents answer says (the Advisor). It stops reading then, and when the
// page is left; a typed Ask is sent once.
const ADVISOR = "advisor-lead@kernel";
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
function startingHome(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = { roster: { agents: [], why: "The Studio's team couldn't be read.", leadUp: false }, reads: [], gone: [], store: new Map() };
  const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
  const ac = new AbortController(); t.after(() => ac.abort());
  const c = { lead: LEAD, workspace: "Bench", href: ctx.href, live() {}, has: () => false,
    go: (/** @type {string} */ to) => { s.gone.push(to); },
    store: { get: (/** @type {string} */ k, d) => (s.store.has(k) ? s.store.get(k) : d), set: (/** @type {string} */ k, v) => { s.store.set(k, v); } },
    api: async (/** @type {string} */ u, init = {}) => {
      const p = String(u);
      if (p.startsWith("/api/places/home/press")) return { ok: true, empty: true, groups: [] };
      if (p === "/api/studio/agents") { s.reads.push(init); return s.roster; }
      if (p === "/api/places/needs/badge") return { count: 0 };
      return {};
    } };
  return { s, el, ac, c, open: () => home.main(el, {}, c, ac.signal) };
}
const ready = { agents: [{ id: LEAD, rig: "kernel", about: { logicalId: "operator.agent" } }, { id: ADVISOR, rig: "kernel", state: "running", about: { logicalId: "advisor.lead" } }], leadUp: true };

test("Home opened while the team starts shows the line and the Ask box on the same page once the lead is ready, aimed at the Advisor", async (t) => {
  const { s, el, open } = startingHome(t);
  await open();
  assert.match(el.innerHTML, /Starting your team, about a minute per agent\./);
  assert.doesNotMatch(el.innerHTML, /data-today-ask/);
  // Still starting a few seconds on: still the starting line, and no box.
  t.mock.timers.tick(5000); await flush();
  assert.match(el.innerHTML, /Starting your team/);
  // The lead is ready: the same page, with no reload or navigation, says so and shows the box, aimed at the Advisor.
  s.roster = ready;
  t.mock.timers.tick(5000); await flush();
  assert.doesNotMatch(el.innerHTML, /Starting your team/, "the page followed the lead: no longer 'starting'");
  assert.match(el.innerHTML, /Your Advisor and Operator are ready\. Ask them for anything\./);
  assert.match(el.innerHTML, new RegExp(`<form class="press-ask" data-today-ask action="/agents/${ADVISOR}\\?tab=conv" data-ask-to="${ADVISOR}">`));
  const follow = s.reads.filter((init) => init?.fresh === true);
  assert.equal(follow.length, 2, "one fresh read each time it looked again");
  assert.ok(follow.every((init) => init.signal instanceof AbortSignal), "under the page's signal");
  // Ready: it reads no more.
  const n = s.reads.length;
  t.mock.timers.tick(60_000); await flush();
  assert.equal(s.reads.length, n, "no reads once the lead is ready");
  assert.equal(s.gone.length, 0, "never a navigation");
});

test("Home stops following the starting lead when the page is left, and a failed read is tried again", async (t) => {
  const { s, el, ac, c, open } = startingHome(t);
  await open();
  const api = c.api;
  c.api = async (u, init) => (String(u) === "/api/studio/agents" ? (s.reads.push(init), null) : api(u, init));
  t.mock.timers.tick(5000); await flush();
  assert.match(el.innerHTML, /Starting your team/, "a failed read changes nothing");
  c.api = api;
  const before = s.reads.length;
  ac.abort();
  s.roster = ready;
  t.mock.timers.tick(60_000); await flush();
  assert.equal(s.reads.length, before, "the page was left: no more reads");
  assert.ok(before >= 2, "the failed read was followed by another try before the page was left");
});

test("Home's Ask, once the box appears, sends the person's words once to the Advisor and opens its Conversation once", async (t) => {
  const { s, el, c, open } = startingHome(t);
  await open();
  s.roster = ready;
  t.mock.timers.tick(5000); await flush();
  assert.match(el.innerHTML, /data-today-ask/);
  const form = { getAttribute: (/** @type {string} */ k) => (k === "data-ask-to" ? ADVISOR : k === "action" ? `/agents/${ADVISOR}?tab=conv` : null),
    querySelector: () => ({ value: "  Find out why sign-up fails  " }) };
  const submit = () => el.onsubmit({ target: { closest: (/** @type {string} */ q) => (q === "[data-today-ask]" ? form : null) }, preventDefault() {} });
  submit(); submit();
  assert.deepEqual(s.gone, [`/agents/${ADVISOR}?tab=conv`], "one navigation for two presses");
  // Home and the Conversation share the workspace-scoped store, including when localStorage is unavailable.
  const key = `draft:${JSON.stringify([ADVISOR, ""])}`;
  assert.equal(kept(c).get(key, ""), "Find out why sign-up fails", "the words as the Advisor's Conversation reads them");
  assert.equal(kept({ ...c, workspace: "Other workspace" }).get(key, ""), "", "another workspace gets none of this Ask");
  assert.deepEqual(takeArrival(c, ADVISOR), { kept: false, send: true, words: "Find out why sign-up fails" });
  assert.equal(takeArrival(c, ADVISOR), null, "opening the Conversation again cannot send this Ask twice");
});

test("followReady skips reads while the page is hidden and reads at once when it's shown again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const listeners = new Map(), doc = { visibilityState: "hidden", addEventListener: (/** @type {string} */ k, f) => listeners.set(k, f) };
  let reads = 0; const ac = new AbortController(), seen = [];
  homeMod.followReady({ api: async () => { reads++; return { leadUp: true }; } }, ac.signal, (r) => { seen.push(r); return false; }, { win: { document: doc } });
  t.mock.timers.tick(20_000); await flush();
  assert.equal(reads, 0, "hidden: no reads");
  doc.visibilityState = "visible"; listeners.get("visibilitychange")(); await flush();
  assert.equal(reads, 1, "shown again: read at once");
  assert.equal(seen.length, 1);
  t.mock.timers.tick(20_000); await flush();
  assert.equal(reads, 1, "it said it's no longer starting: it stops");
});

// Off the paste, the kernel boots before this Studio's config names its lead. Home opened then said "This machine has no team lead set up
// yet, so there's no one to ask." while Core's kernel status said it was booting, and kept saying it on the open page. The host now says the
// kernel is starting from Core's own status (never from an empty lead), and names the lead once its config does; Home says it's starting,
// follows it on the same page, and shows the box once the lead is configured and ready.
test("with no lead configured yet, the host says the kernel is starting from Core's kernel status, and nothing when it isn't", async (t) => {
  const serve = async (kernel, kernelAgents = []) => {
    const cfg = { ...CFG, lead: null };
    const chat = { handle: async (_req, verb) => verb === "roster" ? [500, { why: "This Studio has no team lead set up." }] : [404, {}] };
    const fetchImpl = async (url) => { const u = String(url);
      if (u.endsWith("/api/kernel/status")) return kernel ? new Response(JSON.stringify({ kernel_state: kernel, agents: kernelAgents }), { status: 200 }) : new Response("{}", { status: 503 });
      if (u.endsWith("/api/ps")) return new Response("[]", { status: 200 });
      return new Response("{}", { status: 404 }); };
    const h = await createHost(cfg, { boxChat: chat, fetchImpl });
    const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
    return (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  };
  assert.equal((await serve("booting")).kernelStarting, true, "booting: starting");
  assert.equal((await serve("partial_ready", [{ session_name: "advisor-lead@kernel", startup_status: "pending" }])).kernelStarting, true, "partly ready, still starting");
  assert.equal((await serve("ready")).kernelStarting, undefined, "ready: not starting");
  assert.equal((await serve(null)).kernelStarting, undefined, "unread: nothing said");
});

test("Home opened before the lead is configured says it's starting while the kernel boots, then shows the box on the same page", async (t) => {
  const { s, el, c, open } = startingHome(t);
  c.lead = null;
  s.roster = { agents: [], why: "This Studio has no team lead set up.", noLead: true, kernelStarting: true };
  await open();
  assert.match(el.innerHTML, /Starting your team, about a minute per agent\./);
  assert.doesNotMatch(el.innerHTML, /no team lead set up/, "never 'no team lead' while Core says the kernel is starting");
  s.roster = { ...ready, lead: LEAD };
  t.mock.timers.tick(5000); await flush();
  assert.doesNotMatch(el.innerHTML, /Starting your team|no team lead/);
  assert.match(el.innerHTML, /Your Advisor and Operator are ready\. Ask them for anything\./);
  assert.match(el.innerHTML, new RegExp(`data-ask-to="${ADVISOR}"`));
  const n = s.reads.length; t.mock.timers.tick(60_000); await flush();
  assert.equal(s.reads.length, n, "no reads once it's ready");
});

// A kernel whose boot failed (Core's bootstrap_failed or spec_missing; not degraded, a slow boot) isn't starting, and it isn't a machine with no lead:
// Home says the team couldn't start, with the one step Core supports for it (starting OpenRig again), and doesn't follow or offer a box.
test("a failed kernel boot: the host says so from Core's status, and Home says the team couldn't start, with the restart, never 'starting' or 'no lead'", async (t) => {
  const serve = async (kernel, lead = null) => {
    const cfg = { ...CFG, lead };
    const chat = { handle: async (_req, verb) => verb === "roster" ? [500, { why: "This Studio has no team lead set up." }] : [404, {}] };
    const fetchImpl = async (url) => { const u = String(url);
      if (u.endsWith("/api/kernel/status")) return new Response(JSON.stringify({ kernel_state: kernel, agents: [], detail: "the kernel's database couldn't be created" }), { status: 200 });
      if (u.endsWith("/api/ps")) return new Response("[]", { status: 200 });
      return new Response("{}", { status: 404 }); };
    const h = await createHost(cfg, { boxChat: chat, fetchImpl });
    const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
    return (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  };
  for (const state of ["bootstrap_failed", "spec_missing"]) {
    const body = await serve(state);
    assert.equal(body.kernelFailed, true, state); assert.equal(body.kernelStarting, undefined, `${state}: never starting`);
  }
  // degraded is a boot past Core's 90 s deadline that's still going (a first boot takes about a minute per agent): starting, not failed.
  const slow = await serve("degraded");
  assert.equal(slow.kernelFailed, undefined, "degraded: never 'couldn't start'"); assert.equal(slow.kernelStarting, true, "degraded: still starting");
  assert.equal((await serve("bootstrap_failed", LEAD)).kernelFailed, true, "with the kernel's lead configured too");
  assert.equal((await serve("booting")).kernelFailed, undefined);
  const { s, el, c, open } = startingHome(t);
  c.lead = null;
  s.roster = { agents: [], why: "This Studio has no team lead set up.", noLead: true, kernelFailed: true };
  await open();
  assert.match(el.innerHTML, /<p class="press-welcome-line" data-today-failed>Your team couldn(?:&#39;|')t start on this computer\.<\/p>/);
  assert.match(el.innerHTML, /To try again, restart OpenRig: <code class="mono">rig daemon stop<\/code>, then <code class="mono">rig daemon start<\/code>\./);
  assert.doesNotMatch(el.innerHTML, /Starting your team|no team lead|data-today-ask/);
  const n = s.reads.length; t.mock.timers.tick(60_000); await flush();
  assert.equal(s.reads.length, n, "nothing to follow");
});

// With no terminal (noShell), a failed kernel boot said "Your machine restarts it on its own...", the line written for a signed-out start.
// Nothing restarts a failed boot (Core keeps running), so it now says who to ask.
test("control: with no terminal, a failed kernel boot says to ask whoever runs this machine, never that it restarts on its own", () => {
  const html = toHtml(todayTpl({ ...base, lead: "", kernelFailed: true, noShell: true }));
  assert.match(html, /<p class="press-welcome-line" data-today-failed>Your team couldn(?:&#39;|')t start on this computer\.<\/p><p data-today-restart>Ask whoever looks after this computer to restart OpenRig\.<\/p>/);
  assert.doesNotMatch(html, /restarts it on its own|rig daemon/);
  // The kernel's own lead, too.
  assert.match(toHtml(todayTpl({ ...base, kernelFailed: true, noShell: true })), /Ask whoever looks after this computer to restart OpenRig\./);
});

// One slow or failed read of Core's kernel status while the team started turned the open Home page from "Starting your team" into "This
// machine has no team lead set up yet, so there's no one to ask." (no lead configured yet), or into the box with no "starting" line (the
// kernel's lead), and Home stopped following. A readiness the host couldn't read is now said as unknown (kernelUnknown), never as "no lead"
// or "not starting"; Home keeps its last state, keeps following, and recovers when a later read succeeds.
test("control: the host says the kernel's readiness is unknown when Core's kernel status fails or is slow, never 'no lead' or 'not starting'", async (t) => {
  const serve = async ({ lead = null, status = 503, slowMs = 0, body = {} } = {}) => {
    const cfg = { ...CFG, lead };
    const chat = { handle: async (_req, verb) => verb === "roster" ? [500, { why: "This Studio has no team lead set up." }] : [404, {}] };
    const fetchImpl = async (url, init) => { const u = String(url);
      if (u.endsWith("/api/kernel/status")) {
        if (slowMs) await new Promise((r, no) => { const tm = setTimeout(r, slowMs); init?.signal?.addEventListener?.("abort", () => { clearTimeout(tm); no(new Error("aborted")); }); });
        return new Response(JSON.stringify(body), { status });
      }
      if (u.endsWith("/api/ps")) return new Response("[]", { status: 200 });
      return new Response("{}", { status: 404 }); };
    const h = await createHost(cfg, { boxChat: chat, fetchImpl });
    const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
    return (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  };
  const failed = await serve({ status: 503 });
  assert.equal(failed.kernelUnknown, true, "Core's kernel status failed: unknown"); assert.equal(failed.kernelStarting, undefined); assert.equal(failed.kernelFailed, undefined);
  const slow = await serve({ status: 200, slowMs: 2500, body: { kernel_state: "booting", agents: [] } });
  assert.equal(slow.kernelUnknown, true, "slower than the 1.5 s cap: unknown, never 'not starting'");
  assert.equal((await serve({ lead: LEAD, status: 503 })).kernelUnknown, true, "the kernel's own lead, its status unread: unknown");
  // Core answered: known, whatever it said.
  assert.equal((await serve({ status: 200, body: { kernel_state: "booting", agents: [] } })).kernelUnknown, undefined, "booting: known");
  assert.equal((await serve({ status: 404 })).kernelUnknown, undefined, "a Core with no kernel status (it answered): known");
  assert.equal((await serve({ lead: LEAD, status: 200, body: { kernel_state: "ready", agents: [] } })).kernelUnknown, undefined, "ready: known");
});

test("control: Home opened while the kernel starts keeps 'Starting your team' through an unread answer, keeps following, and shows the box once ready", async (t) => {
  const { s, el, c, open } = startingHome(t);
  c.lead = null;
  s.roster = { agents: [], why: "This Studio has no team lead set up.", noLead: true, kernelStarting: true };
  await open();
  assert.match(el.innerHTML, /Starting your team/);
  // One read whose kernel status couldn't be read.
  s.roster = { agents: [], why: "This Studio has no team lead set up.", noLead: true, kernelUnknown: true };
  t.mock.timers.tick(5000); await flush();
  assert.match(el.innerHTML, /Starting your team/, "an unread answer keeps the last state");
  assert.doesNotMatch(el.innerHTML, /no team lead/, "never 'no team lead' from an unread answer");
  s.roster = { ...ready, lead: LEAD };
  t.mock.timers.tick(5000); await flush();
  assert.match(el.innerHTML, /Your Advisor and Operator are ready\. Ask them for anything\./, "it kept following and recovered");
});

test("control: with the kernel's lead, an unread answer keeps 'Starting your team' and following, never the box without 'starting'", async (t) => {
  const { s, el, open } = startingHome(t);
  await open();
  assert.match(el.innerHTML, /Starting your team/);
  s.roster = { agents: [], why: "The Studio's team couldn't be read.", kernelUnknown: true };
  t.mock.timers.tick(5000); await flush();
  assert.match(el.innerHTML, /Starting your team/); assert.doesNotMatch(el.innerHTML, /data-today-ask/);
  s.roster = ready;
  t.mock.timers.tick(5000); await flush();
  assert.match(el.innerHTML, /Your Advisor and Operator are ready\./, "it kept following and recovered");
});

test("control: Home's first draw on an unread answer claims neither 'no team lead' nor 'ready', and keeps checking until a read succeeds", async (t) => {
  const { s, el, c, open } = startingHome(t);
  c.lead = null;
  s.roster = { agents: [], why: "This Studio has no team lead set up.", noLead: true, kernelUnknown: true };
  await open();
  assert.doesNotMatch(el.innerHTML, /no team lead|are ready|is ready|Starting your team|data-today-ask/, "nothing claimed");
  t.mock.timers.tick(5000); await flush();
  assert.doesNotMatch(el.innerHTML, /no team lead|are ready|Starting your team/, "still unread: still nothing claimed");
  const n = s.reads.length;
  s.roster = { agents: [], why: "This Studio has no team lead set up.", noLead: true, kernelStarting: true };
  t.mock.timers.tick(5000); await flush();
  assert.ok(s.reads.length > n, "it kept checking");
  assert.match(el.innerHTML, /Starting your team/, "a read that succeeds is drawn");
});

test("control: a first agents read that failed outright is unread too: never 'no team lead', and Home keeps checking", async (t) => {
  const second = startingHome(t);
  second.c.lead = null;
  second.c.api = async (u, init) => (String(u) === "/api/studio/agents" ? null : (String(u).startsWith("/api/places/home/press") ? { ok: true, empty: true, groups: [] } : String(u) === "/api/places/needs/badge" ? { count: 0 } : {}));
  await second.open();
  assert.doesNotMatch(second.el.innerHTML, /no team lead/, "a failed first read: never 'no team lead'");
  second.c.api = async (u, init) => (String(u) === "/api/studio/agents" ? (second.s.reads.push(init), { agents: [], why: "This Studio has no team lead set up.", noLead: true, kernelStarting: true }) : {});
  t.mock.timers.tick(5000); await flush();
  assert.equal(second.s.reads.length, 1, "it looked again");
  assert.match(second.el.innerHTML, /Starting your team/);
});

// A line that stays blank looks broken: once Core's readiness still can't be read after CHECKING_AFTER_MS (15 s), the lead's line says the
// page is checking, and it keeps checking every 5 s; a read that succeeds replaces it. Also when every read fails outright.
test("control: Home says 'Checking on your team…' once readiness stays unread for 15 seconds, and a later read replaces it", async (t) => {
  const { s, el, c, open } = startingHome(t);
  t.mock.timers.reset(); t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-20T01:30:00Z") });
  c.lead = null;
  s.roster = { agents: [], why: "This Studio has no team lead set up.", noLead: true, kernelUnknown: true };
  await open();
  assert.doesNotMatch(el.innerHTML, /Checking on your team/, "not at once: the first seconds draw nothing, as while loading");
  t.mock.timers.tick(10000); await flush();
  assert.doesNotMatch(el.innerHTML, /Checking on your team|no team lead/);
  t.mock.timers.tick(5100); await flush();
  assert.match(el.innerHTML, /<p class="press-welcome-line" data-today-checking>Checking on your team…<\/p>/, "15 s unread: it says it's checking");
  assert.doesNotMatch(el.innerHTML, /no team lead|are ready|Starting your team/);
  s.roster = { agents: [], why: "This Studio has no team lead set up.", noLead: true, kernelStarting: true };
  t.mock.timers.tick(5000); await flush();
  assert.match(el.innerHTML, /Starting your team/); assert.doesNotMatch(el.innerHTML, /Checking on your team/, "a read that succeeds replaces it");
});

test("control: with every agents read failing outright, the line still says 'Checking on your team…' after 15 seconds", async (t) => {
  const h = startingHome(t);
  t.mock.timers.reset(); t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-20T01:30:00Z") });
  h.c.lead = null;
  h.c.api = async (u) => (String(u) === "/api/studio/agents" ? null : (String(u).startsWith("/api/places/home/press") ? { ok: true, empty: true, groups: [] } : String(u) === "/api/places/needs/badge" ? { count: 0 } : {}));
  await h.open();
  assert.doesNotMatch(h.el.innerHTML, /Checking on your team|no team lead/);
  t.mock.timers.tick(15100); await flush();
  assert.match(h.el.innerHTML, /data-today-checking>Checking on your team…/);
});

// Opened while a general lead is starting, the first roster read is empty, so the page had no name for the lead. The readiness answer that
// follows names it, and the page's lines take that name (the workstream line: "Ask Ada to start one"), never the seat id's prefix.
test("Home opened while a general lead starts takes the lead's name from the readiness answer for its lines, never the seat id", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const GENERAL = "ada-lead@my-team";
  let roster = { agents: [], why: "The Studio's team couldn't be read.", leadUp: false };
  const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
  const ac = new AbortController(); t.after(() => ac.abort());
  const c = { lead: GENERAL, workspace: "Bench", href: ctx.href, live() {}, has: () => false, go() {}, store: { get: (_k, d) => d, set() {} },
    api: async (/** @type {string} */ u) => {
      const p = String(u);
      if (p.startsWith("/api/places/home/press")) return { ok: true, empty: true, groups: [], firstDue: { post: { lead: GENERAL, at: new Date(Date.now() + 3_600_000).toISOString() }, front: null, tz: "UTC" } };
      if (p === "/api/studio/agents") return roster;
      if (p === "/api/places/needs/badge") return { count: 0 };
      if (p === "/api/places/needs/workstreams") return { streams: [], known: true };
      return {};
    } };
  await home.main(el, {}, c, ac.signal); await flush();
  roster = { agents: [{ id: GENERAL, name: "Ada", rig: "my-team", state: "running" }], leadUp: true };
  t.mock.timers.tick(5000); await flush();
  assert.match(el.innerHTML, /Ask Ada to start one\./);
  assert.doesNotMatch(el.innerHTML, /Ask ada-lead to start one/);
  // The first post's line (who writes it) names the lead the same way, once the roster names it.
  assert.match(el.innerHTML, /Ada/);
  assert.doesNotMatch(el.innerHTML, /ada-lead(?!@)/, "never the seat id's prefix as a name");
});
