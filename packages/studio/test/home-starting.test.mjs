// The first look tells the truth about the team starting. Home said "...are ready. Ask them for anything." as soon as a lead was
// configured, before the lead's seat existed; it now says "Starting your team, about a minute per agent." until the host says the lead's
// seat is up (leadUp). And where the person has no terminal (the host's noShell), Home never tells them to run "rig daemon stop / start".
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

/** The host's agents answer, over a Core whose kernel rig lists `nodes` (null: no kernel rig yet), and a roster listing `roster`. */
async function agents(t, { roster = null, nodes = null, psOk = true } = {}) {
  const cfg = { ...CFG };
  const chat = { handle: async (_req, verb) => verb === "roster" ? (roster ? [200, { groups: [{ agents: roster }] }] : [500, { why: "The Studio's team couldn't be read." }]) : [404, {}] };
  const fetchImpl = async (url) => { const u = String(url);
    if (u.endsWith("/api/ps")) return psOk ? new Response(JSON.stringify(nodes ? [{ rigId: "rig-k", name: "kernel" }] : []), { status: 200 }) : new Response("{}", { status: 503 });
    if (u.endsWith("/api/rigs/rig-k/nodes")) return new Response(JSON.stringify(nodes ?? []), { status: 200 });
    return new Response("{}", { status: 404 }); };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  return (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
}
const listed = (seat, logicalId) => ({ key: `k-${seat}`, seat, runtime: "claude-code", logicalId, available: true, conversation: "c", state: "running" });

test("the host says leadUp: true once the lead is listed or Core has its node; false while Core lists no node for it; nothing when unread", async (t) => {
  assert.equal((await agents(t, { roster: null, nodes: null })).leadUp, false, "no kernel rig yet: the lead's seat doesn't exist");
  assert.equal((await agents(t, { roster: [listed("queue-worker@kernel", "queue.worker")], nodes: [{ canonicalSessionName: "queue-worker@kernel", runtime: "claude-code" }] })).leadUp, false,
    "another agent is listed, but Core has no node for the lead: still starting");
  assert.equal((await agents(t, { roster: [listed(LEAD, "operator.agent")] })).leadUp, true, "the lead is listed");
  assert.equal((await agents(t, { roster: null, nodes: [{ canonicalSessionName: LEAD, runtime: "claude-code" }] })).leadUp, true, "Core lists the lead's node");
  assert.equal((await agents(t, { roster: null, psOk: false })).leadUp, undefined, "Core unread: nothing said, never a guess");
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
