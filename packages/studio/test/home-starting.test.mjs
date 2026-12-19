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
import home, { todayTpl, TWORDS } from "../web/places/home/index.mjs";
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";

const LEAD = "operator-agent@kernel";
const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: LEAD, customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };

test("the words", () => {
  assert.equal(TWORDS.starting, "Starting your team, about a minute per agent.");
  assert.equal(TWORDS.signedOut.restartNoShell, "Your machine restarts it on its own. If it doesn't within a few minutes, contact whoever runs this machine.");
});

/** The host's agents answer, for the lead `lead`, over a Core whose lead's rig lists `nodes` (null: no such rig yet), whose kernel status
 *  reads `kernel` (its kernel_state; null: unread), and a roster listing `roster`. */
async function agents(t, { lead = LEAD, roster = null, nodes = null, psOk = true, kernel = null, kernelAgents = [] } = {}) {
  const cfg = { ...CFG, lead };
  const rig = lead.split("@")[1];
  const chat = { handle: async (_req, verb) => verb === "roster" ? (roster ? [200, { groups: [{ agents: roster }] }] : [500, { why: "The Studio's team couldn't be read." }]) : [404, {}] };
  const fetchImpl = async (url) => { const u = String(url);
    if (u.endsWith("/api/ps")) return psOk ? new Response(JSON.stringify(nodes ? [{ rigId: "rig-k", name: rig }] : []), { status: 200 }) : new Response("{}", { status: 503 });
    if (u.endsWith("/api/rigs/rig-k/nodes")) return new Response(JSON.stringify(nodes ?? []), { status: 200 });
    if (u.endsWith("/api/kernel/status")) return kernel ? new Response(JSON.stringify({ kernel_state: kernel, agents: kernelAgents }), { status: 200 }) : new Response("{}", { status: 503 });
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
  assert.equal((await agents(t, { kernel: "degraded", nodes: operator })).leadUp, undefined, "neither ready nor starting: nothing said");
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
