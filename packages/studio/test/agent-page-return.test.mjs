// An agent page opened while the agent is stopped follows it back: after a machine restart the page said "isn't running"
// for minutes after the lead ran again, until a reload. It now re-reads while the page shows it stopped, and draws afresh once Core says it runs.
import test from "node:test";
import assert from "node:assert/strict";
import { followReturn, quitAgents } from "../web/places/agents/agent-page.mjs";

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const visible = { document: { visibilityState: "visible" } };
function ctxWith(states) {
  let i = 0; const reads = [];
  return { reads, api: async (p, o) => { reads.push([p, o?.fresh]); const st = states[Math.min(i++, states.length - 1)]; return { agents: [{ id: "lead@team", state: st }] }; } };
}

test("a stopped agent's page re-reads its roster and draws afresh once Core says it runs again", async () => {
  const ctx = ctxWith(["exited", "exited", "running"]), ac = new AbortController(); let back = 0;
  followReturn({ id: "lead@team", state: "exited" }, ctx, ac.signal, () => back++, { everyMs: 5, win: visible });
  await tick(60); ac.abort();
  assert.equal(back, 1, "drawn afresh once");
  assert.equal(ctx.reads.length, 3, "and it stops reading then");
  assert.deepEqual(ctx.reads[0], ["/api/studio/agents", true], "a fresh read, never a kept answer");
});

test("a running agent's page doesn't follow; a hidden page doesn't read; leaving the page stops it", async () => {
  const run = ctxWith(["running"]);
  followReturn({ id: "lead@team", state: "running" }, run, new AbortController().signal, () => {}, { everyMs: 5, win: visible });
  await tick(30); assert.equal(run.reads.length, 0);
  const hidden = ctxWith(["running"]), ac = new AbortController(); let back = 0;
  followReturn({ id: "lead@team", state: "stopped" }, hidden, ac.signal, () => back++, { everyMs: 5, win: { document: { visibilityState: "hidden" } } });
  await tick(30); ac.abort(); assert.equal(hidden.reads.length, 0); assert.equal(back, 0);
  const gone = ctxWith(["exited"]), ac2 = new AbortController();
  followReturn({ id: "lead@team", state: "exited" }, gone, ac2.signal, () => {}, { everyMs: 5, win: visible });
  await tick(20); ac2.abort(); const n = gone.reads.length; await tick(30);
  assert.equal(gone.reads.length, n, "nothing after the page is left");
});

test("the redraw waits while the person types; an agent gone from three complete rosters stops being asked for", async () => {
  const ctx = ctxWith(["running"]), ac = new AbortController(); let back = 0, typing = true;
  followReturn({ id: "lead@team", state: "exited" }, ctx, ac.signal, () => back++, { everyMs: 5, win: visible, busy: () => typing });
  await tick(30); assert.equal(back, 0, "not under the person's hands");
  const reads = ctx.reads.length; typing = false; await tick(30); ac.abort();
  assert.equal(back, 1, "drawn once they stop");
  assert.equal(ctx.reads.length, reads, "no more reads while waiting: it already knows");
  const gone = { reads: [], api: async (p) => { gone.reads.push(p); return { agents: [{ id: "other@team", state: "running" }] }; } }, ac2 = new AbortController();
  followReturn({ id: "lead@team", state: "exited" }, gone, ac2.signal, () => {}, { everyMs: 5, win: visible });
  await tick(80); ac2.abort();
  assert.equal(gone.reads.length, 3, "three absences, then it stops");
});

test("a failed restart that exposes a Core sign-in requirement redraws to its sign-in action, even if still stopped",async()=>{
 const ac=new AbortController();let redraws=0,typing=true;
 const ctx={api:async()=>({agents:[{id:'lead@team',state:'exited',about:{signinNeeded:'claude'}}]})};
 followReturn({id:'lead@team',state:'exited',about:{signinNeeded:null}},ctx,ac.signal,()=>redraws++,{everyMs:5,win:visible,busy:()=>typing});
 await tick(20);assert.equal(redraws,0);typing=false;await tick(25);ac.abort();assert.equal(redraws,1);
});

// CodeRabbit on #5770: a sign-in-only redraw (the roster now asks for a sign-in while the pane reads unknown) keeps the quit mark, so the
// next draw still knows this page saw it quit and never trusts a stale running roster. Only a confirmed return clears it.
test("a sign-in-only redraw keeps the quit mark; a confirmed return clears it", async () => {
  const ac = new AbortController(); let redraws = 0;
  quitAgents.add("lead@team");
  const ctx = { api: async () => ({ agents: [{ id: "lead@team", state: "exited", about: { signinNeeded: "claude" } }] }) };
  followReturn({ id: "lead@team", state: "exited", about: { signinNeeded: null } }, ctx, ac.signal, () => redraws++, { everyMs: 5, win: visible, busy: () => false });
  await tick(25); ac.abort();
  assert.equal(redraws, 1, "it still redraws to the sign-in action");
  assert.equal(quitAgents.has("lead@team"), true, "the quit mark stays");
  quitAgents.delete("lead@team");
});

// A page that opened shell-blocked (the agent "running" with a shell in front, where this machine offers no shell) comes back only on a
// confirmed reading: running AND Core's enrichment read it (agentGone false). A running row with no enrichment is unknown, never a return,
// so the page keeps Stopped and Restart. A page that opened stopped keeps base's rule: running is back.
test("shell-blocked page: an unenriched running row isn't a return; agentGone false is; a stopped page still takes running as back", async () => {
  const rows = (list) => { let i = 0; const reads = []; return { reads, api: async (p, o) => { reads.push([p, o?.fresh]); return { agents: [list[Math.min(i++, list.length - 1)]] }; } }; };
  const blocked = { id: "lead@team", state: "running", about: { agentGone: true, shellBlocked: true } };
  let back = 0, ac = new AbortController();
  followReturn(blocked, rows([{ id: "lead@team", state: "running" }]), ac.signal, () => back++, { everyMs: 5, win: visible });
  await tick(40); ac.abort();
  assert.equal(back, 0, "no enrichment: unknown, not back");
  back = 0; ac = new AbortController();
  followReturn(blocked, rows([{ id: "lead@team", state: "running", about: { agentGone: false } }]), ac.signal, () => back++, { everyMs: 5, win: visible });
  await tick(40); ac.abort();
  assert.equal(back, 1, "a confirmed reading: back");
  back = 0; ac = new AbortController();
  followReturn({ id: "lead@team", state: "stopped" }, rows([{ id: "lead@team", state: "running" }]), ac.signal, () => back++, { everyMs: 5, win: visible });
  await tick(40); ac.abort();
  assert.equal(back, 1, "opened stopped: running is back, as before");
});

// CodeRabbit on #5770: a Restart confirmed while the row runs but says the agent is gone (agentGone, no shell mark, no quit seen) stopped an
// agent that was back. The confirm now reads the pane for that row too, before restarting.
test("Restart's confirm reads the pane for a running row that says the agent is gone, not only for a shell mark or a seen quit", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../web/places/agents/agent-page.mjs", import.meta.url), "utf8");
  assert.match(src, /const goneButRuns = cur\?\.about\?\.agentGone === true && \["running", "working", "waiting", "idle"\]\.includes\(cur\?\.state\);/);
  assert.match(src, /\(cur\?\.about\?\.shellBlocked === true \|\| \(sawQuit && runsNow\(cur\)\) \|\| goneButRuns\)\s*\n\s*&& \(await ctx\.api\(`\/api\/studio\/agents\/\$\{encodeURIComponent\(a\.id\)\}\/typing\?fresh=1`/);
});
