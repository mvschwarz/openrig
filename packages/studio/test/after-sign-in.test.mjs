// After a sign-in on Accounts (on a hosted machine): agents waiting at that runtime's login don't come up on their
// own, so the host gives each one Core's fresh seat launch (preview first), only for seats of that runtime that never finished starting,
// and only once Accounts says the runtime is signed in. Invented daemon and agents.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { readFileSync } from "node:fs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "Hosted", lead: "workshop-lead@hosted", customer: "maya@team", owner: { name: "Maya" },
  writes: true, appsRoot: null, roots: {}, signedInRuntimes: ["claude-code"], tokenWaitMs: 60, tokenPollMs: 10 };
let rosterReads = 0;   // box-chat roster reads: the host's re-read after the settle is what lets the next page show Conversation
// A seat the roster doesn't list is unreadable, never fresh-launched. So the roster lists every node's seat, as box-chat
// does, with no conversation recorded (never started, no resume token: positively nothing to keep).
const chat = { handle: async (req, verb) => verb === "roster" ? (rosterReads++, [200, { groups: [{ agents: Object.values(NODES).flat().map((n, i) => ({ key: `k${i}`, seat: n.canonicalSessionName,
  runtime: n.runtime, logicalId: n.logicalId ?? null, available: true, conversation: null, state: n.sessionStatus === "running" ? "running" : "stopped" })) }] }]) : [200, { messages: [] }] };
const node = (seat, runtime, startupStatus, startupCompletedAt = null) => ({ canonicalSessionName: seat, runtime, startupStatus, startupCompletedAt, nodeKind: "agent", sessionStatus: "running" });
const NODES = {
  "rig-r": [node("research-lead@research", "claude-code", "attention_required"), node("research-scout@research", "claude-code", "attention_required"),
    node("research-tester@research", "codex", "attention_required"), node("research-old@research", "claude-code", "attention_required", "2026-11-23T10:00:00Z")],
  "rig-h": [node("workshop-lead@hosted", "claude-code", "attention_required"), node("helper@hosted", "claude-code", "ready", "2026-11-23T10:00:00Z")],
};

function core({ notLaunchable = [], unknownLaunch = [], blockerMessage = "", tokenAfter = {}, nodesDelayMs = 0, snapDelayMs = 0, recapCore = false } = {}) {
  // tokenAfter: seat -> how many reads of its rig's nodes AFTER its launch until Core's record has its resume token (Infinity: never;
  // a snapshot fills it). Absent: the record never says (the older tests).
  const writes = [], reads = {}, launchedAt = {}, snapshotted = new Set(), snaps = [];
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, ""), method = init.method ?? "GET";
    if (method !== "GET") writes.push({ method, p, auth: init.headers?.authorization ?? null, body: init.body ? JSON.parse(init.body) : null });
    if (p === "/api/ps") return new Response(JSON.stringify([{ rigId: "rig-r", name: "research" }, { rigId: "rig-h", name: "hosted" }, ...(NODES["rig-c"] ? [{ rigId: "rig-c", name: "codexed" }] : []), ...(NODES["rig-x"] ? [{ rigId: "rig-x", name: "mixed" }] : [])]), { status: 200 });
    const m = p.match(/^\/api\/rigs\/([^/]+)\/nodes$/);
    if (m && method === "GET") {
      if (nodesDelayMs) await new Promise((r) => setTimeout(r, nodesDelayMs));
      reads[m[1]] = (reads[m[1]] ?? 0) + 1;
      const nodes = (NODES[m[1]] ?? []).map((n) => {
        const after = tokenAfter[n.canonicalSessionName], at = launchedAt[n.canonicalSessionName];
        const has = after !== undefined && at !== undefined && (reads[m[1]] - at >= after || snapshotted.has(m[1]));
        return has ? { ...n, resumeType: "codex_id", resumeToken: "invented-thread" } : n;
      });
      return new Response(JSON.stringify(nodes), { status: 200 });
    }
    const snap = p.match(/^\/api\/rigs\/([^/]+)\/snapshots$/);
    if (snap && method === "POST") {
      const at = { rig: snap[1], start: Date.now(), end: 0 }; snaps.push(at);
      if (snapDelayMs) await new Promise((r) => setTimeout(r, snapDelayMs));
      at.end = Date.now(); snapshotted.add(snap[1]); return new Response(JSON.stringify({ id: "snap-1" }), { status: 201 });
    }
    const plan = p.match(/^\/api\/seat\/launch-plan\/(.+)$/);
    if (plan) return new Response(JSON.stringify({ ok: true, launchable: unknownLaunch.includes(decodeURIComponent(plan[1])) ? null : !notLaunchable.includes(decodeURIComponent(plan[1])), blockers: blockerMessage ? [{ message: blockerMessage }] : [],
      ...(unknownLaunch.includes(decodeURIComponent(plan[1])) ? { warnings: ['Required startup file "/dev/null" could not be verified; its availability is unknown.'] } : {}), ...(recapCore === "unavailable" ? { recap: { available: false, reason: "no predecessor record" } } : recapCore ? { recap: { available: true, runtime: "claude-code" } } : {}) }), { status: 200 });
    if (p.startsWith("/api/seat/launch/")) {
      const seat = decodeURIComponent(p.slice("/api/seat/launch/".length)), rig = Object.keys(NODES).find((r) => NODES[r].some((n) => n.canonicalSessionName === seat));
      launchedAt[seat] = reads[rig] ?? 0;
      return new Response(JSON.stringify({ ok: true, outcome: "ready" }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  return { writes, fetchImpl, snaps };
}
async function serve(t, d, cfg0 = CFG) {
  const cfg = { origins: [], dataDir: null, ...cfg0 };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, fetchImpl: d.fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  return async (body) => { const r = await fetch(`${origin}/api/studio/agents/after-sign-in`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
}

test("after a Claude sign-in: every Claude seat waiting at startup that never finished starting gets Core's fresh launch, preview first", async (t) => {
  const d = core(), post = await serve(t, d);
  const r = await post({ provider: "claude" });
  assert.equal(r.status, 200); assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.deepEqual(r.body.relaunched.map((x) => [x.seat, x.launched]), [["research-lead@research", true], ["research-scout@research", true], ["workshop-lead@hosted", true]],
    "not the Codex seat, not one that once finished starting, not one that's ready");
  // At most once per seat per Studio run (Core still says attention_required here: a trust prompt would look the same).
  const again = await post({ provider: "claude" });
  assert.deepEqual(again.body.relaunched, [], "a second ask relaunches nothing");
  const launches = d.writes.filter((w) => w.p.startsWith("/api/seat/launch/"));
  assert.deepEqual(launches.map((w) => w.p), ["/api/seat/launch/research-lead%40research", "/api/seat/launch/research-scout%40research", "/api/seat/launch/workshop-lead%40hosted"]);
  assert.ok(launches.every((w) => w.body.fresh === true && w.body.stop === true && /Signed in on Accounts/.test(w.body.reason) && w.auth === "Bearer op-token"));
  assert.equal(d.writes.filter((w) => w.p.startsWith("/api/seat/launch-plan/")).length, 3, "each one previewed first");
  assert.ok(launches.every((w) => !("recap" in w.body)), "an older Core (its plan names no recap) never sees the field");
});

test("conversation continuity: where Core's plan knows about recaps, the sign-in relaunch asks for the predecessor's recap", async (t) => {
  const d = core({ recapCore: true }), post = await serve(t, d);
  assert.equal((await post({ provider: "claude" })).status, 200);
  const launches = d.writes.filter((w) => w.p.startsWith("/api/seat/launch/"));
  assert.ok(launches.length && launches.every((w) => w.body.recap === true && w.body.fresh === true));
  assert.ok(d.writes.filter((w) => w.p.startsWith("/api/seat/launch-plan/")).every((w) => !("recap" in w.body)), "the plan itself is asked as before");
});

test("a recap Core's plan says isn't available for the seat is never asked for", async (t) => {
  const d = core({ recapCore: "unavailable" }), post = await serve(t, d);
  assert.equal((await post({ provider: "claude" })).status, 200);
  assert.ok(d.writes.filter((w) => w.p.startsWith("/api/seat/launch/")).every((w) => !("recap" in w.body)));
});

test("a seat whose preview reads unknown (launchable null) starts anyway, as the CLI does, with Core's warnings on its result (#5247's unknown)", async (t) => {
  const d = core({ unknownLaunch: ["research-scout@research"] }), post = await serve(t, d);
  const r = await post({ provider: "claude" });
  const x = r.body.relaunched.find((y) => y.seat === "research-scout@research");
  assert.equal(x?.launched, true, JSON.stringify(r.body.relaunched));
  assert.deepEqual(x.warnings, ['Required startup file "/dev/null" could not be verified; its availability is unknown.']);
  assert.equal(d.writes.filter((w) => w.p === "/api/seat/launch/research-scout%40research").length, 1, "launched once");
});

test("a seat whose preview isn't launchable is left alone and said; Codex only after its own sign-in; nothing before Accounts says signed in", async (t) => {
  const d = core({ notLaunchable: ["research-scout@research"], blockerMessage: "Restore agent.md before starting." }), post = await serve(t, d);
  const r = await post({ provider: "claude" });
  assert.deepEqual(r.body.relaunched.filter((x) => !x.launched).map((x) => x.seat), ["research-scout@research"]);
  assert.equal(r.body.relaunched.find((x) => x.seat === "research-scout@research").why,
    "Restore agent.md before starting.", "Accounts keeps Core's blocker reason");
  assert.equal(d.writes.filter((w) => w.p === "/api/seat/launch/research-scout%40research").length, 0);
  // Deterministic (a full parallel run once read 7 !== 5): the Claude relaunch's settle runs BEHIND its answer (host.mjs settleTokens),
  // waits tokenWaitMs for resume tokens, then snapshots each relaunched rig: two more writes that can land while the Codex ask is in flight.
  // What the Codex ask must not do is preview or launch anything, so count those writes, and check any snapshot is the Claude settle's own.
  const seatWrites = () => d.writes.filter((w) => w.p.startsWith("/api/seat/"));
  const n = seatWrites().length;
  const codex = await post({ provider: "codex" });
  assert.deepEqual([codex.body.ok, codex.body.relaunched], [true, []], "Codex isn't signed in here: nothing");
  assert.equal(seatWrites().length, n, "nothing reached Core: no preview or launch for Codex");
  assert.ok(d.writes.filter((w) => !w.p.startsWith("/api/seat/")).every((w) => /^\/api\/rigs\/rig-[rh]\/snapshots$/.test(w.p)), "any other write is the Claude settle's snapshot");
});

test("a hosted lead: STARTED at 'Not logged in' reads ready in Core, and is relaunched by its own latest line; a working seat isn't", async (t) => {
  const roster = [{ key: "k1", seat: "workshop-lead@hosted", runtime: "claude-code", logicalId: "workshop.lead", available: true, conversation: "c1", state: "running" },
    { key: "k2", seat: "helper@hosted", runtime: "claude-code", logicalId: "workshop.helper", available: true, conversation: "c2", state: "running" },
    { key: "k3", seat: "tester@hosted", runtime: "claude-code", logicalId: "workshop.tester", available: true, conversation: "c3", state: "running" },
    { key: "k4", seat: "scout@hosted", runtime: "claude-code", logicalId: "workshop.scout", available: true, conversation: "c4", state: "running" }];
  // Only Claude Code's banner as the whole message, and only for a seat that never said anything else.
  const said = { "workshop-lead@hosted": ["Not logged in · Please run /login", "Not logged in · Please run /login"], "helper@hosted": ["Done: the brief is in missions/x/BRIEF.md."],
    "tester@hosted": ["The e2e fails because the user is not logged in and is redirected to /login."],
    "scout@hosted": ["Here are three sources for the brief.", "Not logged in · Please run /login"] };
  const sends = [];
  const chat2 = { handle: async (req, verb, body) => {
    if (verb === "roster") return [200, { groups: [{ agents: roster }] }];
    if (req?.method === "POST") { sends.push({ verb, body, by: req.viewer?.owner ?? null }); return [200, { delivery: "delivered" }]; }
    // A real conversation read takes more than a millisecond (with the deadline on the wrong clock, the read gave up
    // after 1 ms and the lead was never relaunched). With Date.now() + 5000 this read would lose its race.
    await new Promise((ok) => setTimeout(ok, 20));
    const seat = roster.find((a) => String(req?.url ?? "").includes(a.conversation) || JSON.stringify(req ?? "").includes(a.conversation))?.seat;
    return [200, { messages: [...(seat === "workshop-lead@hosted" ? [] : [{ from: "user", text: "hello", at: "t0" }]), ...(said[seat] ?? []).map((text, i) => ({ from: "agent", text, at: `t${i + 1}` }))] }];
  } };
  const d = core();
  NODES["rig-h"] = [{ canonicalSessionName: "workshop-lead@hosted", runtime: "claude-code", startupStatus: "ready", startupCompletedAt: null, nodeKind: "agent", sessionStatus: "running" },
    { canonicalSessionName: "helper@hosted", runtime: "claude-code", startupStatus: "ready", startupCompletedAt: "2026-11-24T03:45:00Z", nodeKind: "agent", sessionStatus: "running" },
    { canonicalSessionName: "tester@hosted", runtime: "claude-code", startupStatus: "ready", startupCompletedAt: null, nodeKind: "agent", sessionStatus: "running" },
    { canonicalSessionName: "scout@hosted", runtime: "claude-code", startupStatus: "ready", startupCompletedAt: null, nodeKind: "agent", sessionStatus: "running" }];
  t.after(() => { NODES["rig-h"] = [node("workshop-lead@hosted", "claude-code", "attention_required"), node("helper@hosted", "claude-code", "ready", "2026-11-23T10:00:00Z")]; });
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chat2, accessGate: null, fetchImpl: d.fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  await (await fetch(`${origin}/api/studio/agents`)).json();
  const r = await (await fetch(`${origin}/api/studio/agents/after-sign-in`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ provider: "claude" }) })).json();
  assert.ok(Array.isArray(r.relaunched), JSON.stringify(r));
  const relaunched = r.relaunched.filter((x) => x.seat.endsWith("@hosted")).map((x) => [x.seat, x.launched]);
  assert.deepEqual(relaunched, [["workshop-lead@hosted", true]], JSON.stringify(r));
  // The seat that worked and then showed the banner (scout) gets exactly ONE message, through the
  // ordinary send path; the relaunched lead, the working helper and the tester (whose reply only mentions /login) get none.
  assert.deepEqual(r.woke, [{ seat: "scout@hosted", sent: true }], JSON.stringify(r));
  assert.equal(sends.length, 1, JSON.stringify(sends));
  assert.equal(sends[0].verb, "k4"); assert.equal(sends[0].body.text, "Claude is signed in now (on Accounts). Please carry on.");
  assert.equal(sends[0].body.conversation, "c4"); assert.match(sends[0].body.request_id, /^[0-9a-f]{32}$/);
  // A second Accounts visit sends nothing more (once per seat per Studio run), and relaunches nothing more.
  const again = await (await fetch(`${origin}/api/studio/agents/after-sign-in`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ provider: "claude" }) })).json();
  assert.deepEqual([again.woke, again.relaunched.filter((x) => x.seat.endsWith("@hosted"))], [[], []], JSON.stringify(again));
  assert.equal(sends.length, 1, "still one message");
});

test("never where this Studio makes no changes; an unknown provider is refused", async (t) => {
  const ro = core(), postRo = await serve(t, ro, { ...CFG, writes: false });
  assert.equal((await postRo({ provider: "claude" })).status, 403); assert.equal(ro.writes.length, 0);
  const d = core(), post = await serve(t, d);
  assert.equal((await post({ provider: "gemini" })).status, 400); assert.equal(d.writes.length, 0);
});

// Core records a relaunched Codex seat's resume token only once Codex has its conversation, within ~5 s, else at its next
// 300 s snapshot; box-chat shows Conversation only with the token. Behind the answer, the host reads the relaunched seat's record until it
// has one (bounded), and only if it still has none asks Core for that rig's snapshot (which fills missing tokens), then reads the roster.
const settled = async (d, ms = 400) => { const end = Date.now() + ms; while (Date.now() < end) { await new Promise((r) => setTimeout(r, 10)); } return d.writes; };
const codexCfg = { ...CFG, signedInRuntimes: ["codex"] };
const CODEX_NODES = { "rig-c": [node("workshop-lead@codexed", "codex", "attention_required")] };

test("a relaunched seat whose record gets its token while the host reads it needs no snapshot", async (t) => {
  Object.assign(NODES, CODEX_NODES); t.after(() => { delete NODES["rig-c"]; });
  const d = core({ tokenAfter: { "workshop-lead@codexed": 2 } }), post = await serve(t, d, codexCfg);
  const r = await post({ provider: "codex" });
  assert.deepEqual(r.body.relaunched.map((x) => [x.seat, x.launched]), [["research-tester@research", true], ["workshop-lead@codexed", true]]);
  const w = await settled(d);
  assert.equal(w.filter((x) => /\/snapshots$/.test(x.p)).length, 1, "only the rig whose seat never got one (research-tester's record never says)");
  assert.ok(!w.some((x) => x.p === "/api/rigs/rig-c/snapshots"), "the Codex lead got its token: no snapshot of its rig");
});

test("a relaunched seat still without a token after the wait gets ONE snapshot of its rig (Core's own fill), then the roster is read", async (t) => {
  Object.assign(NODES, CODEX_NODES); t.after(() => { delete NODES["rig-c"]; });
  const d = core({ tokenAfter: { "workshop-lead@codexed": Infinity, "research-tester@research": 0 } }), post = await serve(t, d, codexCfg);
  await post({ provider: "codex" });
  const before = rosterReads;
  const w = await settled(d);
  assert.ok(rosterReads > before, "the roster is read again after the settle, so the next page has the token's Conversation");
  const snaps = w.filter((x) => /\/snapshots$/.test(x.p));
  assert.deepEqual(snaps.map((x) => [x.method, x.p, x.auth]), [["POST", "/api/rigs/rig-c/snapshots", "Bearer op-token"]], "one snapshot, of the lead's rig, with the operator bearer");
  assert.ok(w.indexOf(snaps[0]) > w.findIndex((x) => x.p === "/api/seat/launch/workshop-lead%40codexed"), "after the launch");
});

test("the wait never delays Accounts' answer", async (t) => {
  Object.assign(NODES, CODEX_NODES); t.after(() => { delete NODES["rig-c"]; });
  const d = core({ tokenAfter: { "workshop-lead@codexed": Infinity } }), post = await serve(t, d, { ...codexCfg, tokenWaitMs: 1500, tokenPollMs: 50 });
  const t0 = Date.now(), r = await post({ provider: "codex" }), took = Date.now() - t0;
  assert.equal(r.body.ok, true);
  assert.ok(took < 1000, `answered in ${took} ms, before the 1.5 s wait ends`);
  assert.ok(!d.writes.some((x) => /\/snapshots$/.test(x.p)), "no snapshot yet when Accounts has its answer");
  await settled(d, 1800);
  assert.ok(d.writes.some((x) => x.p === "/api/rigs/rig-c/snapshots"), "the snapshot comes after the wait");
});

test("the host may ask Core for a rig's snapshot, and nothing else new", () => {
  const src = readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(src, /\["POST", \/\^\\\/api\\\/rigs\\\/\[\^\/\?\]\+\\\/snapshots\$\/\]/);
});

test("on a slow Core the whole settle, re-read included, ends inside its budget", async (t) => {
  Object.assign(NODES, CODEX_NODES); t.after(() => { delete NODES["rig-c"]; });
  // Each record read takes 400 ms of a 600 ms budget: no time is left for a snapshot (it would take 300 ms more, then another read).
  const d = core({ tokenAfter: { "workshop-lead@codexed": Infinity, "research-tester@research": Infinity }, nodesDelayMs: 400, snapDelayMs: 300 });
  const post = await serve(t, d, { ...codexCfg, tokenWaitMs: 200, tokenPollMs: 20, settleMs: 600 });
  await post({ provider: "codex" });
  const r0 = rosterReads, t0 = Date.now();   // the settle starts behind the answer, so it's timed from there
  let doneAt = 0; while (Date.now() - t0 < 3000) { await new Promise((r) => setTimeout(r, 20)); if (rosterReads > r0) { doneAt = Date.now() - t0; break; } }
  assert.ok(doneAt > 0, "the roster was read again after the settle");
  assert.ok(doneAt < 1100, `ended ${doneAt} ms after the answer: the 600 ms budget plus the roster re-read (unbudgeted: a read, the snapshot, a read and the re-read, ~1.5 s)`);
  assert.ok(!d.writes.some((x) => /\/snapshots$/.test(x.p)), "no snapshot started with too little time left");
});

test("overlapping Claude and Codex asks settle one rig one after another, never two snapshots at once", async (t) => {
  NODES["rig-x"] = [node("both-claude@mixed", "claude-code", "attention_required"), node("both-codex@mixed", "codex", "attention_required")];
  t.after(() => { delete NODES["rig-x"]; });
  const d = core({ tokenAfter: { "both-claude@mixed": Infinity, "both-codex@mixed": Infinity }, snapDelayMs: 80 });
  const post = await serve(t, d, { ...CFG, signedInRuntimes: ["claude-code", "codex"] });
  await Promise.all([post({ provider: "claude" }), post({ provider: "codex" })]);
  await settled(d, 800);
  const x = d.snaps.filter((s) => s.rig === "rig-x").sort((a, b) => a.start - b.start);
  assert.ok(x.length >= 1, "the rig was snapshotted");
  for (let i = 1; i < x.length; i++) assert.ok(x[i].start >= x[i - 1].end, "never two at once");
});

test("a short remaining settle budget is never rounded up into another 250ms Core read", async (t) => {
  Object.assign(NODES, CODEX_NODES); t.after(() => { delete NODES["rig-c"]; });
  const d = core(), base = d.fetchImpl, pending = [];
  d.fetchImpl = (u, init) => {
    // Only the settle's own reads (tokenless): the roster's shared refresh reads the same nodes with its own timeout by design (rereadAgents
    // bounds its caller's wait, not the shared read; host.mjs). Counting those made this flaky on a loaded machine.
    if (String(u).endsWith("/api/rigs/rig-c/nodes") && d.writes.some(w => w.p === "/api/seat/launch/workshop-lead%40codexed") && /tokenless/.test(String(new Error().stack))) {
      const entry = { done: false }; pending.push(entry);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { entry.done = true; resolve(new Response("[]")); }, 500);
        const abort = () => { clearTimeout(timer); entry.done = true; reject(new Error("deadline")); };
        if (init.signal.aborted) abort(); else init.signal.addEventListener("abort", abort, { once: true });
      });
    }
    return base(u, init);
  };
  const post = await serve(t, d, { ...codexCfg, settleMs: 80, tokenWaitMs: 10 });
  await post({ provider: "codex" }); await new Promise(r => setTimeout(r, 150));
  assert.ok(pending.length > 0); assert.ok(pending.every(x => x.done), "all Core waits must have ended inside the80ms budget");
});

// relaunchedOnce per seat AND sign-in attempt. The host reads the attempt itself
// from the Sign in app (GET /api/signin, current.<provider>.since: the verifiedAt of the attempt behind the current login).
function withSignin(d, answer) {
  const base = d.fetchImpl, reads = { n: 0 };
  d.fetchImpl = async (u, init) => {
    if (String(u) === "http://127.0.0.1:9/api/signin") { reads.n++; const a = answer(); return a === null ? new Response("{}", { status: 503 }) : new Response(JSON.stringify(a), { status: 200 }); }
    return base(u, init);
  };
  return reads;
}
const launchesOf = (d) => d.writes.filter((w) => w.p.startsWith("/api/seat/launch/")).length;
test("follow-ups: a new sign-in attempt relaunches a waiting seat once more; rereads of one attempt never do", async (t) => {
  let since = "2026-11-30T10:00:00Z";
  const d = core(), reads = withSignin(d, () => ({ current: { claude: { signedIn: true, account: "maya@team", since } } }));
  const post = await serve(t, d, { ...CFG, sdkRuntime: "http://127.0.0.1:9" });
  assert.equal((await post({ provider: "claude" })).body.relaunched.length, 3);
  assert.deepEqual((await post({ provider: "claude" })).body.relaunched, [], "the same attempt: nothing more");
  assert.equal(launchesOf(d), 3);
  // A sign-out, the seats relaunched unsigned (Core still says attention_required), then a NEW sign-in: one more relaunch each, once.
  since = "2026-11-30T11:30:00Z";
  assert.deepEqual((await post({ provider: "claude" })).body.relaunched.map((x) => x.launched), [true, true, true], "the new attempt");
  assert.deepEqual((await post({ provider: "claude" })).body.relaunched, [], "and again only once");
  assert.equal(launchesOf(d), 6); assert.ok(reads.n >= 4, "the host read the attempt itself, each time");
});
test("follow-ups: where the attempt isn't known (a token sign-in, a failed or old read), it's once per seat per Studio run, as before", async (t) => {
  for (const answer of [() => ({ current: { claude: { signedIn: true, via: "token", since: null } } }), () => null, () => ({ current: { claude: { signedIn: true } } }),
    () => ({ current: { claude: { signedIn: true, since: "not a time" } } })]) {
    const d = core(); withSignin(d, answer);
    const post = await serve(t, d, { ...CFG, sdkRuntime: "http://127.0.0.1:9" });
    assert.equal((await post({ provider: "claude" })).body.relaunched.length, 3);
    assert.deepEqual((await post({ provider: "claude" })).body.relaunched, [], String(answer));
  }
});
test("follow-ups: the page can't name the attempt: a body 'since' is ignored", async (t) => {
  const d = core(); withSignin(d, () => ({ current: { claude: { signedIn: true, since: "2026-11-30T10:00:00Z" } } }));
  const post = await serve(t, d, { ...CFG, sdkRuntime: "http://127.0.0.1:9" });
  await post({ provider: "claude" });
  assert.deepEqual((await post({ provider: "claude", since: "2099-01-01T00:00:00Z", attempt: "x" })).body.relaunched, []);
});

// Team recovery: a seat that HAD a session and was then held by this sign-in (Codex refused its
// token; Core keeps the earlier startupCompletedAt and its resume token) is resumed with Restart's own stop-then-launch, so its native
// conversation continues; a fresh launch would start a new one. One that never finished starting still gets the fresh launch.
test("team recovery: a seat held by a refused sign-in after it had a session is resumed (stop, then its node's launch), never started fresh", async (t) => {
  NODES["rig-c"] = [{ canonicalSessionName: "coder@codexed", runtime: "codex", nodeKind: "agent", sessionStatus: "running", startupStatus: "attention_required",
    startupCompletedAt: "2026-12-06T10:00:00Z", latestError: "Startup requires attention: Codex could not refresh the stored access token; an operator must sign in again before the session can resume.",
    resumeType: "codex_id", resumeToken: "thread-1", logicalId: "dev.coder" }];
  t.after(() => { delete NODES["rig-c"]; });
  const d = core(), inner = d.fetchImpl;
  d.fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, "");
    if ((init.method ?? "GET") !== "GET" && (p.startsWith("/api/seat/stop/") || /^\/api\/rigs\/[^/]+\/nodes\/[^/]+\/launch$/.test(p))) {
      d.writes.push({ method: init.method, p, body: init.body ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify({ ok: true, launched: [{ logicalId: "dev.coder", status: "resumed" }] }), { status: 200 });
    }
    return inner(u, init);
  };
  const post = await serve(t, d, { ...CFG, signedInRuntimes: ["codex"] });
  const r = await post({ provider: "codex" });
  assert.deepEqual(r.body.relaunched.filter((x) => x.seat === "coder@codexed").map((x) => [x.launched, x.resumed]), [[true, true]], JSON.stringify(r.body));
  const mine = d.writes.filter((w) => /coder|dev\.coder/.test(w.p)).map((w) => w.p);
  assert.deepEqual(mine, ["/api/seat/stop/coder%40codexed", "/api/rigs/rig-c/nodes/dev.coder/launch"], "stop, then its own node's launch: no fresh seat launch, no preview");
  assert.deepEqual((await post({ provider: "codex" })).body.relaunched.filter((x) => x.seat === "coder@codexed"), [], "once per seat per sign-in attempt");
});
