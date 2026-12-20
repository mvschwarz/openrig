// A fresh install with no coding agent signed in: Core's team (its kernel) can't start, and Home said only "This machine has no team lead
// set up yet". Core says why on its own status (GET /api/kernel/status kernel_state "auth_blocked"); the host passes exactly that on the
// agents answer (kernelBlocked), never a guess from an empty list. Home then says the reason, the one way to sign in (Sign-ins where it
// works, else the two commands) and Core's restart step: Core checks for a sign-in only when OpenRig starts. Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { todayTpl, TWORDS, kernelProvidersOf } from "../web/places/home/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "advisor-lead@kernel", customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
async function agents(t, { kernel, roster = [], status = 200, selected, reads = 1, configStatus = 200, visibility = "shown" } = {}) {
  const asked = [];
  const fetchImpl = async (u) => {
    const url = new URL(String(u)), p = url.pathname; asked.push(p + url.search);
    if (p === "/api/kernel/status") return new Response(JSON.stringify(kernel ?? {}), { status });
    if (p === "/api/config" && url.search === "?view=browser") return new Response(JSON.stringify(configStatus !== 200 ? { error: "settings_unavailable" }
      : { entries: selected === undefined ? [] : [{ key: "provider.selected", value: visibility === "shown" ? selected : null, visibility, source: "file" }] }), { status: configStatus });
    if (p === "/api/ps" || p === "/api/rigs") return new Response("[]", { status: 200 });
    return new Response("{}", { status: 404 });
  };
  const chat = { handle: async (_req, verb) => (verb === "roster" ? [200, { groups: [{ agents: roster }] }] : [404, {}]) };
  const cfg = { ...CFG };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  let body; for (let i = 0; i < reads; i++) body = await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  return { body, asked };
}

test("the agents answer carries Core's own reason only: auth_blocked -> kernelBlocked 'auth'; any other state, or no read, says nothing", async (t) => {
  assert.equal((await agents(t, { kernel: { kernel_state: "auth_blocked", agents: [], detail: "Error: Kernel rig cannot boot — no AI runtime is authenticated." } })).body.kernelBlocked, "auth");
  for (const k of ["booting", "ready", "skipped", "spec_missing", "bootstrap_failed"]) assert.equal((await agents(t, { kernel: { kernel_state: k } })).body.kernelBlocked, undefined, k);
  assert.equal((await agents(t, { kernel: { error: "kernel_boot_tracker_unavailable" }, status: 503 })).body.kernelBlocked, undefined, "a status Core can't give: nothing said");
  const listed = await agents(t, { kernel: { kernel_state: "auth_blocked" }, roster: [{ key: "k-a", seat: "advisor-lead@kernel", runtime: "claude-code", logicalId: "advisor.lead", available: true, conversation: "c", state: "running" }] });
  assert.equal(listed.body.kernelBlocked, undefined, "a roster with agents: the team runs, nothing to say");
  // Its status is still read, once, for whether the kernel is ready (kernel_state, Home's leadUp), never said as a block.
  assert.equal(listed.asked.filter((p) => p === "/api/kernel/status").length, 1, "Core's status is read once, for readiness");
  assert.equal(listed.body.leadUp, undefined, "auth_blocked is neither ready nor starting");
});

test("the coding agents chosen at setup ride along (Core counts only those); none chosen: none named; every outcome kept 10 s, one call", async (t) => {
  const codex = await agents(t, { kernel: { kernel_state: "auth_blocked" }, selected: "codex" });
  assert.equal(codex.body.kernelBlocked, "auth"); assert.deepEqual(codex.body.kernelProviders, ["codex"]);
  assert.deepEqual((await agents(t, { kernel: { kernel_state: "auth_blocked" }, selected: "claude,codex" })).body.kernelProviders, ["claude", "codex"]);
  assert.equal((await agents(t, { kernel: { kernel_state: "auth_blocked" }, selected: "" })).body.kernelProviders, undefined, "none chosen: the page names both");
  // An older Core with no kernel status: asked once, not on every poll.
  const old = await agents(t, { kernel: { error: "not found" }, status: 404, reads: 3 });
  assert.equal(old.asked.filter((x) => x === "/api/kernel/status").length, 1, "a failed read is kept too");
  const ready = await agents(t, { kernel: { kernel_state: "ready" }, reads: 3 });
  assert.equal(ready.asked.filter((x) => x === "/api/kernel/status").length, 1);
});

const ctx = { href: () => "/x" };
const base = { name: "Bench", lead: "", talk: "", apps: [], done: [], needs: 0, foot: "", ctx };

test("Home, signed out: the reason, Sign-ins where it works, and Core's restart step; never 'no team lead set up yet' or a promise it starts by itself", () => {
  const h = toHtml(todayTpl({ ...base, blocked: true, signinOk: true }));
  // Only the one chosen at setup: named alone, its command alone (the other wouldn't start the team).
  const codexOnly = toHtml(todayTpl({ ...base, blocked: true, signinOk: false, providers: ["codex"] }));
  assert.match(codexOnly, /OpenRig needs Codex signed in on this computer\./);
  assert.match(codexOnly, /Sign in on this computer: run <code class="mono">codex login<\/code>\./); assert.doesNotMatch(codexOnly, /claude auth login|Claude Code/);
  assert.match(h, /Your team hasn&#39;t started: OpenRig needs Claude Code or Codex signed in on this computer\.|Your team hasn't started: OpenRig needs Claude Code or Codex signed in on this computer\./);
  assert.match(h, /href="\/accounts" data-today-signin-go>Go to Sign-ins</);
  assert.match(h, /Then start OpenRig again, and your team starts: <code class="mono">rig daemon stop<\/code>, then <code class="mono">rig daemon start<\/code>\./);
  assert.doesNotMatch(h, /no team lead set up yet|starts once|starts on its own|data-today-ask/);
  // Sign-ins off or not answering here: the two commands instead of a link that goes nowhere.
  const off = toHtml(todayTpl({ ...base, blocked: true, signinOk: false }));
  assert.match(off, /Sign in on this computer: run <code class="mono">claude auth login<\/code> or <code class="mono">codex login<\/code>\./);
  assert.doesNotMatch(off, /href="\/accounts"/);
  // Not blocked: the ordinary states, as before.
  assert.match(toHtml(todayTpl({ ...base })), new RegExp(TWORDS.noLead.replace(/[.']/g, ".")));
  assert.doesNotMatch(toHtml(todayTpl({ ...base, lead: "lead@team", talk: "/t" })), /data-today-signedout/);
});

test("signed in since, before the restart: never 'needs ... signed in' again, only that it can start and Core's restart step", () => {
  const h = toHtml(todayTpl({ ...base, blocked: true, signinOk: true, providers: ["claude"], signedIn: ["claude"] }));
  assert.match(h, /Claude Code is signed in, so your team can start now\./);
  assert.match(h, /Then start OpenRig again, and your team starts: <code class="mono">rig daemon stop<\/code>, then <code class="mono">rig daemon start<\/code>\./);
  assert.doesNotMatch(h, /needs Claude Code signed in|data-today-signin-go/);
  // Signed in to one that wasn't chosen: it doesn't count (Core wouldn't start the team with it).
  assert.match(toHtml(todayTpl({ ...base, blocked: true, signinOk: true, providers: ["codex"], signedIn: ["claude"] })), /OpenRig needs Codex signed in on this computer\./);
  // None chosen, one signed in: that one.
  assert.match(toHtml(todayTpl({ ...base, blocked: true, signinOk: true, providers: [], signedIn: ["codex"] })), /Codex is signed in, so your team can start now\./);
  assert.match(toHtml(todayTpl({ ...base, blocked: true, signinOk: true, providers: [], signedIn: ["claude", "codex"] })), /Claude Code and Codex are signed in, so your team can start now\./);
});

test("a choice that couldn't be read is unread, never 'none chosen': Home names no coding agent as the fix, and keeps Core's reason and restart", async (t) => {
  const blocked = { kernel_state: "auth_blocked" };
  // Unread: the config read failed, provider.selected withheld or unavailable, no entry, or a value naming neither.
  for (const [label, o] of /** @type {[string, any][]} */ ([["503", { configStatus: 503, selected: "codex" }], ["withheld", { selected: "codex", visibility: "withheld" }],
    ["unavailable", { selected: "codex", visibility: "unavailable" }], ["no entry", {}], ["neither", { selected: "pi" }]])) {
    const { body } = await agents(t, { kernel: blocked, ...o });
    assert.equal(body.kernelBlocked, "auth", label); assert.equal(body.kernelProvidersUnread, true, label); assert.equal(body.kernelProviders, undefined, label);
    assert.equal(kernelProvidersOf(body), null, label);
  }
  // Read: none chosen stays none chosen (both offered), and a choice stays that choice; neither is unread.
  const none = (await agents(t, { kernel: blocked, selected: "" })).body;
  assert.equal(none.kernelProvidersUnread, undefined); assert.deepEqual(kernelProvidersOf(none), []);
  const codex = (await agents(t, { kernel: blocked, selected: "codex" })).body;
  assert.equal(codex.kernelProvidersUnread, undefined); assert.deepEqual(kernelProvidersOf(codex), ["codex"]);
  // An unread choice is kept 10 s like every outcome: one status call and one config call for three reads.
  const kept = await agents(t, { kernel: blocked, configStatus: 503, reads: 3 });
  assert.equal(kept.asked.filter((x) => x === "/api/kernel/status").length, 1); assert.equal(kept.asked.filter((x) => x === "/api/config?view=browser").length, 1);

  // Home, from the host's real answer (the 503 case), with Sign-ins not answering: no sign-in command, the way to see the choice, the restart.
  const body = (await agents(t, { kernel: blocked, configStatus: 503, selected: "codex" })).body;
  const h = toHtml(todayTpl({ ...base, blocked: body.kernelBlocked === "auth", signinOk: false, providers: kernelProvidersOf(body) }));
  assert.match(h, /OpenRig needs the coding agent chosen at setup signed in on this computer, and Studio can(&#39;|')t tell which one from here\./);
  assert.match(h, /To see which, run <code class="mono">rig config get provider\.selected<\/code>, then sign that one in\./);
  assert.doesNotMatch(h, /claude auth login|codex login|Claude Code or Codex|href="\/accounts"/);
  assert.match(h, /Then start OpenRig again, and your team starts: <code class="mono">rig daemon stop<\/code>, then <code class="mono">rig daemon start<\/code>\./);
  // With Sign-ins here: its link (it shows both, and names none as the fix).
  assert.match(toHtml(todayTpl({ ...base, blocked: true, signinOk: true, providers: null })), /href="\/accounts" data-today-signin-go>Go to Sign-ins</);
  // One signed in while the choice is unread: never "so your team can start now" (it may not be the one chosen).
  const oneIn = toHtml(todayTpl({ ...base, blocked: true, signinOk: true, providers: null, signedIn: ["claude"] }));
  assert.doesNotMatch(oneIn, /can start now|data-today-signedin/); assert.match(oneIn, /data-today-unread/);
});
