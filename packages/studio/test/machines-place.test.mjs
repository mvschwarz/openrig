// The machines place server (server/places/machines.mjs) through the real host, against a fake daemon that answers as Core
// does: GET /api/hosts (routes/hosts.ts: { ownName, selected, hosts: [{ id, transport, url, bearer_file?, selected, status }] }) and the
// read-through (?host=<id> on /api/ps and /api/rigs/<rigId>/nodes). Invented machines and seats only.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { createMachines, agentOf, serviceOf, stepText, sshOf, nodeState, seatState, pageOf, nameOf, WORDS, AGENTS_MS, KEEP_MS } from "../server/places/machines.mjs";
// A slow machine's first wait and the longest (machines.mjs SLOW_FIRST_MS, SLOW_MAX_MS).
const SLOW_FIRST_MS = 30_000, SLOW_MAX_MS = 5 * 60_000;

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "operator-test-token", workspace: "Northwind", lead: "lead@team", customer: null, owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
const HOSTS = [
  { id: "laptop", transport: "http", url: "http://laptop.example.ts.net:7433", selected: false, status: "reachable" },
  { id: "hosted-2", transport: "http", url: "https://d-abcdefgh.openrig.ai", bearer_file: "/home/hosted/.openrig/hosts/hosted-2.token", notes: "a private note", selected: false, status: "unreachable" },
  { id: "old-box", transport: "ssh", target: "old-box.example", selected: false },
  { id: "local", transport: "http", url: "http://127.0.0.1:7433", status: "reachable" },
  { id: "-bad", transport: "http", url: "http://x", status: "reachable" },
];
const node = (seat, extra = {}) => ({ nodeId: `n-${seat}`, rigId: "r1", rigName: seat.split("@")[1], logicalId: `dev.${seat.split("@")[0]}`, podNamespace: "dev", role: "worker", canonicalSessionName: seat, nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", model: "opus", ...extra });

function fakeDaemon(state) {
  const seen = [];
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(String(input)); seen.push({ path: u.pathname + u.search, auth: init.headers?.authorization ?? null });
    const ok = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (u.pathname === "/api/hosts") return state.hostsDown ? ok({ error: "invalid_registry" }, 500) : ok({ ownName: "home", selected: "local", hosts: state.hosts ?? HOSTS });
    const host = u.searchParams.get("host");
    // A body that stalls until this Studio's wait runs out: the status arrives, then reading the body fails with the timeout.
    if (host && state.bodyStall?.has(host) && u.pathname !== "/api/ps/resources") return { status: 200, json: async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); } };
    if (u.pathname === "/api/ps/resources" && host) {
      // A loaded machine's load read can time out too (Core's 5 s read-through on a real loaded machine).
      if (state.resourcesSlow) return ok({ error: "remote_read_failed", hostId: host, failureClass: "unreachable", detail: "remote read timed out after 5000ms" }, 502);
      return state.resources?.[host] ? ok(state.resources[host]) : ok({}, 404);
    }
    // Core's one-trip read of every rig's nodes (GET /api/rigs/nodes): answered only when the state offers it (else 404, an older Core).
    if (u.pathname === "/api/rigs/nodes" && host) {
      // holdBatch: this read waits until the test lets it go (a read still in flight when something else changes).
      if (state.holdBatch) { const hold = state.holdBatch; state.holdBatch = null; await hold; }
      if (state.slow?.get(host) === "core") return ok({ error: "remote_read_failed", hostId: host, failureClass: "unreachable", detail: "remote read timed out after 10000ms" }, 502);
      if (state.slow?.get(host) === "studio") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      if (state.slow?.get(host) === "refused") throw new TypeError("fetch failed");
      if (state.batch === "fails") return ok({ error: "remote_read_failed", hostId: host, failureClass: "remote-error" }, 502);
      // The whole machine's nodes in one answer take longer than Core's read-through waits (a loaded machine with many rigs), while
      // each rig's own read still answers in time.
      if (state.batch === "slow") return ok({ error: "remote_read_failed", hostId: host, failureClass: "unreachable", detail: "remote read timed out after 5000ms" }, 502);
      if (!state.batch) return ok({}, 404);
      const rigs = {}; for (const r of state.rigs[host] ?? []) rigs[r.rigId] = state.nodes[`${host}/${r.rigId}`] ?? [];
      return ok({ rigs });
    }
    if (u.pathname === "/api/ps" && host) {
      if (state.down.has(host)) return ok({ error: "remote_read_failed", hostId: host, failureClass: "unreachable" }, 502);
      // Slow: Core's read of the machine timed out (its read-through files that under "unreachable", saying it timed out), or this
      // Studio's own wait ran out (the fetch fails; the host's daemon() answers 503 with no body).
      if (state.slow?.get(host) === "core") return ok({ error: "remote_read_failed", hostId: host, failureClass: "unreachable", detail: "remote read timed out after 10000ms" }, 502);
      if (state.slow?.get(host) === "studio") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      if (state.slow?.get(host) === "refused") throw new TypeError("fetch failed");
      return ok(state.rigs[host] ?? []);
    }
    const nm = /^\/api\/rigs\/([^/]+)\/nodes$/.exec(u.pathname);
    if (nm && host) {
      const rig = decodeURIComponent(nm[1]);
      // Each rig's own read timing out in this Studio's wait (a loaded machine, an older Core with no batch).
      if (state.rigSlow) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      if (state.badRig === rig) return ok({ error: "remote_read_failed" }, 502);
      return ok(state.nodes[`${host}/${rig}`] ?? []);
    }
    return ok({}, 404);
  };
  return { fetchImpl, seen };
}

async function serve(t, state) {
  const cfg = { ...CFG };
  const d = fakeDaemon(state);
  const places = { machines: createMachines({ now: () => state.t }) };
  const h = await createHost(cfg, { places, boxChat: { handle: async () => [200, { groups: [{ agents: [] }] }] }, fetchImpl: d.fetchImpl });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  const base = `http://127.0.0.1:${cfg.port}`;
  const get = async (p, init) => { const r = await fetch(base + p, init); return { status: r.status, body: await r.json().catch(() => null) }; };
  return { get, seen: d.seen };
}

const state = () => ({ t: 1_000_000, down: new Set(), badRig: null, hostsDown: false,
  rigs: { laptop: [{ rigId: "r1", name: "team", rigName: "team" }, { rigId: "r 2/x", name: "lab", rigName: "lab" }] },
  nodes: { "laptop/r1": [node("builder@team"), node("checker@team", { runtime: "codex", sessionStatus: "detached" }), { nodeId: "x", nodeKind: "infrastructure", canonicalSessionName: "daemon@team" }],
    "laptop/r 2/x": [node("scout@lab", { intentionallyStopped: true })] } });

test("the list: home's http machines only, with an id, a name and whether Core reaches them; never an address, bearer pointer or note", async (t) => {
  const s = state(), { get, seen } = await serve(t, s);
  const r = await get("/api/places/machines/");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { machines: [{ id: "laptop", name: "Computer 1", unnamed: true, reach: "reachable" }, { id: "hosted-2", name: "Computer 2", unnamed: true, reach: "unreachable" }] });
  assert.doesNotMatch(JSON.stringify(r.body), /tailnet|openrig\.ai|token|private note|old-box/);
  assert.equal(seen.find((x) => x.path === "/api/hosts").auth, "Bearer operator-test-token", "home's Core is read with the host's own bearer");
  await get("/api/places/machines/"); assert.equal(seen.filter((x) => x.path === "/api/hosts").length, 1, "reused within 15 s");
  s.t += 16_000; await get("/api/places/machines/"); assert.equal(seen.filter((x) => x.path === "/api/hosts").length, 2);
});

test("an unreadable list says so and isn't kept; a machine's agents can't be read through an unlisted id", async (t) => {
  const s = state(); s.hostsDown = true; const { get, seen } = await serve(t, s);
  const r = await get("/api/places/machines/"); assert.deepEqual(r.body, { machines: [], why: WORDS.list });
  const a = await get("/api/places/machines/laptop/agents"); assert.equal(a.status, 503); assert.equal(a.body.why, WORDS.list);
  s.hostsDown = false;
  assert.equal((await get("/api/places/machines/")).body.machines.length, 2, "the next read asks again");
  for (const id of ["old-box", "local", "nope", "-bad", "a%2Fb", "laptop%3Fx%3D1", ".."]) {
    const x = await get(`/api/places/machines/${id}/agents`);
    assert.equal(x.status, 404, id);
    if (id !== "..") assert.equal(x.body.why, WORDS.unknown, id);   // '..' is resolved away by the URL itself: another place's path
  }
  assert.ok(!seen.some((x) => /host=(?!laptop|hosted-2)/.test(x.path)), "no read goes to an id home's registry doesn't list");
});

test("a machine's agents through the read-through: each rig's nodes, agents only, in the Agents place's state words", async (t) => {
  const s = state(), { get, seen } = await serve(t, s);
  const r = await get("/api/places/machines/laptop/agents");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.machine, { id: "laptop", name: "Computer 1" }, "no name from Core and two rigs: the list's default, as Locations and Needs you name it, never the bare id");
  assert.deepEqual(r.body.agents.map((a) => [a.id, a.name, a.rig, a.app, a.state]), [
    ["m:laptop:builder@team", "builder", "team", "claude-code", "running"],
    ["m:laptop:checker@team", "checker", "team", "codex", "detached"],
    ["m:laptop:scout@lab", "scout", "lab", "claude-code", "stopped"]]);
  // An infrastructure node (a terminal or service seat) is never an agent: it comes back apart, as a service, for the tree alone.
  assert.deepEqual(r.body.services.map((x) => [x.id, x.name, x.rig, x.state]), [["m:laptop:daemon@team", "daemon", "team", "unknown"]]);
  assert.ok(!r.body.agents.some((a) => a.seat === "daemon@team"));
  assert.ok(seen.some((x) => x.path === "/api/ps?host=laptop"));
  assert.ok(seen.some((x) => x.path === "/api/rigs/r%202%2Fx/nodes?host=laptop&model=false"), "a rig id is encoded, never a path of its own");
  assert.ok(seen.filter((x) => x.path.includes("host=")).every((x) => !/\/(queue|files|transport|sessions)\//.test(x.path)), "reads only the read-through's agent paths");
  const remote = () => seen.filter((x) => x.path.includes("host=")).length;
  const n = remote(); await get("/api/places/machines/laptop/agents"); assert.equal(remote(), n, "reused within 5 s");
});

test("a slow machine reads as slow, never as unreachable: its last good agents however old, read again only after a growing wait, then fresh once it answers", async (t) => {
  const s = state(), { get, seen } = await serve(t, s);
  const remote = () => seen.filter((x) => x.path.startsWith("/api/ps?host=laptop")).length;
  const settle = () => new Promise((r) => setTimeout(r, 50));   // a background read lands
  await get("/api/places/machines/laptop/agents");
  s.slow = new Map([["laptop", "core"]]); s.t += AGENTS_MS + 1;
  const a = await get("/api/places/machines/laptop/agents");
  assert.equal(a.body.agents.length, 3, "its last good agents stay");
  assert.doesNotMatch(String(a.body.why), /couldn't be reached/, "slow, never unreachable"); assert.equal(a.body.why, WORDS.slowLastSeen("Computer 1")); assert.equal(a.body.slow, true);
  assert.match(a.body.readAt, /^\d{4}-\d\d-\d\dT/);
  // Past the 10 minutes an unreachable machine keeps its agents, and with this Studio's own wait running out: still its agents, still slow.
  s.slow.set("laptop", "studio"); s.t += KEEP_MS + SLOW_FIRST_MS;
  const b = await get("/api/places/machines/laptop/agents"); await settle();
  assert.equal(b.body.agents.length, 3, "a slow machine's agents stay past 10 minutes"); assert.equal(b.body.why, WORDS.slowLastSeen("Computer 1"));
  // Backing off: before its (doubled) wait is over, no new read reaches it.
  const n = remote(); s.t += SLOW_FIRST_MS;
  const c = await get("/api/places/machines/laptop/agents"); await settle();
  assert.equal(remote(), n, "no read piles onto a slow machine"); assert.equal(c.body.agents.length, 3);
  // It answers again: once its wait is over, a read in the background finds it, and the next look is fresh.
  s.slow.delete("laptop"); s.t += SLOW_MAX_MS;
  await get("/api/places/machines/laptop/agents"); await settle();
  const d = await get("/api/places/machines/laptop/agents");
  assert.equal(d.body.why, undefined, "fresh again"); assert.equal(d.body.slow, undefined); assert.equal(d.body.agents.length, 3);
});

test("a slow machine says why when Core reports it busy (its load read once, in the background); not when it isn't busy", async (t) => {
  const s = state(); s.batch = true; s.resources = { laptop: { loadPerCpu: [6.53, 4, 2], cpu: { busyPercent: 97.4 } } };
  const { get, seen } = await serve(t, s);
  await get("/api/places/machines/laptop/agents");
  s.slow = new Map([["laptop", "core"]]); s.t += AGENTS_MS + 1;
  await get("/api/places/machines/laptop/agents"); await new Promise((r) => setTimeout(r, 50));
  const a = await get("/api/places/machines/laptop/agents");
  assert.deepEqual(a.body.busy, { load: 6.5, cpu: 97 }); assert.equal(a.body.slow, true);
  assert.equal(seen.filter((x) => x.path.startsWith("/api/ps/resources?host=laptop")).length, 1, "read once per slow spell");
  const q = state(); q.batch = true; q.resources = { laptop: { loadPerCpu: [0.4], cpu: { busyPercent: 12 } } };
  const calm = await serve(t, q);
  await calm.get("/api/places/machines/laptop/agents"); q.slow = new Map([["laptop", "core"]]); q.t += AGENTS_MS + 1;
  await calm.get("/api/places/machines/laptop/agents"); await new Promise((r) => setTimeout(r, 50));
  assert.equal((await calm.get("/api/places/machines/laptop/agents")).body.busy, undefined, "slow, but not busy: no reason claimed");
});

test("a slow machine whose load read timed out too is asked its load again with its next read, never on its own, and not once it's known", async (t) => {
  const s = state(); s.batch = true; s.resourcesSlow = true; s.resources = { laptop: { loadPerCpu: [6.53], cpu: { busyPercent: 97.4 } } };
  const { get, seen } = await serve(t, s);
  const look = () => get("/api/places/machines/laptop/agents"), settle = () => new Promise((r) => setTimeout(r, 50));
  const loads = () => seen.filter((x) => x.path.startsWith("/api/ps/resources?host=laptop")).length;
  await look();
  s.slow = new Map([["laptop", "core"]]); s.t += AGENTS_MS + 1;
  await look(); await settle();
  assert.equal(loads(), 1); assert.equal((await look()).body.busy, undefined, "its load couldn't be read either: no reason claimed yet");
  // Its wait is over: the next read in the background asks its load again, and now it answers.
  s.resourcesSlow = false; s.t += SLOW_FIRST_MS;
  await look(); await settle();
  const a = await look();
  assert.deepEqual(a.body.busy, { load: 6.5, cpu: 97 }, "under real load, why shows once the load read gets through"); assert.equal(a.body.slow, true);
  assert.equal(loads(), 2, "asked again only with its agents read");
  s.t += 2 * SLOW_FIRST_MS; await look(); await settle();
  assert.equal(loads(), 2, "known: not asked again in this slow spell");
});

test("this Studio's own fetch refused (its Core restarting) reads as couldn't be reached, never slow; only its own timeout is slow", async (t) => {
  const s = state(); s.batch = true; s.slow = new Map([["laptop", "refused"]]);
  const { get } = await serve(t, s);
  const a = await get("/api/places/machines/laptop/agents");
  assert.equal(a.body.slow, undefined, "a refused fetch isn't slow"); assert.match(String(a.body.why), /couldn't be reached just now\.$/);
});

test("a slow machine never read before says it's slow, with none; a machine Core itself can't reach still says so", async (t) => {
  const s = state(), { get } = await serve(t, s);
  s.slow = new Map([["laptop", "studio"], ["hosted-2", "core"]]);
  const a = await get("/api/places/machines/laptop/agents");
  assert.deepEqual(a.body.agents, []); assert.doesNotMatch(String(a.body.why), /couldn't be reached/); assert.equal(a.body.why, WORDS.slow("Computer 1")); assert.equal(a.body.slow, true);
  const c = await get("/api/places/machines/hosted-2/agents");
  assert.match(c.body.why, /couldn't be reached just now\.$/); assert.equal(c.body.slow, undefined);
});

test("one trip: a machine's agents come from Core's read of every rig's nodes at once, with no per-rig reads; an older Core gets the per-rig read", async (t) => {
  const s = state(); s.batch = true;
  const { get, seen } = await serve(t, s);
  const a = await get("/api/places/machines/laptop/agents");
  assert.equal(a.body.agents.length, 3); assert.equal(a.body.why, undefined);
  const reads = seen.filter((x) => x.path.includes("host=laptop")).map((x) => x.path.split("?")[0]);
  assert.deepEqual(reads, ["/api/rigs/nodes"], "one trip to the machine");
  // Without each seat's model observation (model=false): the page never uses it, and on a loaded machine it's nearly all of the read's time
  // (a loaded machine: 6.67 s with it, 0.20 s without). The per-rig read below asks the same.
  assert.ok(seen.filter((x) => x.path.startsWith("/api/rigs/nodes?")).every((x) => new URL(x.path, "http://x").searchParams.get("model") === "false"), "model=false on the one trip");
  // An older Core (404): the per-rig read, as before.
  const o = state(); const older = await serve(t, o);
  const b = await older.get("/api/places/machines/laptop/agents");
  assert.equal(b.body.agents.length, 3);
  assert.ok(older.seen.some((x) => x.path.startsWith("/api/ps?host=laptop")), "the per-rig read after a 404");
  const perRig = older.seen.filter((x) => /^\/api\/rigs\/[^/]+\/nodes\?/.test(x.path));
  assert.ok(perRig.length && perRig.every((x) => new URL(x.path, "http://x").searchParams.get("model") === "false"), "model=false on each rig's read");
});

test("one trip that fails whole (one rig can't be read) falls back to the per-rig read, which names that rig; one that's slow does too, and only a machine slow on those reads as well reads slow", async (t) => {
  const s = state(); s.batch = "fails"; s.badRig = "r1";
  const { get } = await serve(t, s);
  const a = await get("/api/places/machines/laptop/agents");
  assert.deepEqual(a.body.unreadRigs, ["team"]);
  // The batch times out (one big answer, past Core's read-through wait) but each rig answers: its agents show, fresh, not slow. A restart
  // with nothing kept must never leave a machine that answers per rig with no agents.
  const y = state(); y.batch = "slow";
  const big = await serve(t, y);
  const c = await big.get("/api/places/machines/laptop/agents");
  assert.equal(c.body.agents?.length, 3, "the per-rig read gives the agents"); assert.equal(c.body.slow, undefined); assert.equal(c.body.why, undefined);
  assert.ok(big.seen.some((x) => /\/api\/rigs\/[^/]+\/nodes\?host=laptop/.test(x.path)), "the per-rig read after a slow batch");
  // Slow on every read: slow, as before (the back-off and one read in flight per machine still bound how often it's asked).
  const z = state(); z.batch = true; z.slow = new Map([["laptop", "core"]]);
  const slow = await serve(t, z);
  const b = await slow.get("/api/places/machines/laptop/agents");
  assert.equal(b.body.slow, true);
});

test("a machine with more agents than the bounds: the answer says how many were left out", async (t) => {
  const s = state(); s.batch = true;
  s.nodes["laptop/r1"] = Array.from({ length: 305 }, (_, i) => node(`a${i}@team`));
  const { get } = await serve(t, s);
  const a = await get("/api/places/machines/laptop/agents");
  assert.equal(a.body.agents.length, 300); assert.deepEqual(a.body.truncated, { rigs: 0, agents: 5 + 1, services: 0 }, JSON.stringify(a.body.truncated));
});

test("an unreachable machine: its last good agents for 10 minutes, marked; then it says so; a rig that fails is named", async (t) => {
  const s = state(), { get } = await serve(t, s);
  await get("/api/places/machines/laptop/agents");
  s.down.add("laptop"); s.t += AGENTS_MS + 1;
  const a = await get("/api/places/machines/laptop/agents");
  assert.equal(a.body.agents.length, 3); assert.equal(a.body.why, WORDS.lastSeen("Computer 1"), "the list's name for it, never 'That machine' or its id"); assert.match(a.body.readAt, /^\d{4}-\d\d-\d\dT/);
  s.t += KEEP_MS;
  const b = await get("/api/places/machines/laptop/agents");
  assert.deepEqual(b.body.agents, []); assert.equal(b.body.why, WORDS.unreachable("Computer 1"));
  s.down.clear(); s.badRig = "r1"; s.t += AGENTS_MS + 1;
  const c = await get("/api/places/machines/laptop/agents");
  assert.deepEqual(c.body.agents.map((x) => x.name), ["scout"]); assert.deepEqual(c.body.unreadRigs, ["team"]);
  const none = await get("/api/places/machines/hosted-2/agents"); assert.deepEqual(none.body.agents, [], "a machine with no rigs has no agents, said plainly");
  assert.equal(none.body.why, undefined);
});

test("reads only: a write is refused, and any other path under it is no route", async (t) => {
  const s = state(), { get } = await serve(t, s);
  const w = await get("/api/places/machines/laptop/agents", { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1" }, body: "{}" });
  assert.notEqual(w.status, 200);
  const other = await get("/api/places/machines/laptop/elsewhere"); assert.equal(other.status, 404);
});

test("a service: only an infrastructure node with a seat name, its pod as Core records it, its session state", () => {
  assert.deepEqual(serviceOf({ nodeKind: "infrastructure", canonicalSessionName: "runner@shop", podNamespace: "ops", sessionStatus: "running" }, "m"),
    { id: "m:m:runner@shop", seat: "runner@shop", name: "runner", rig: "shop", pod: "ops", state: "running" });
  assert.equal(serviceOf({ nodeKind: "agent", canonicalSessionName: "a@b" }, "m"), null);
  assert.equal(serviceOf({ nodeKind: "infrastructure", canonicalSessionName: null }, "m"), null);
  assert.equal(serviceOf({ nodeKind: "infrastructure", canonicalSessionName: "a b@c" }, "m"), null);
});

test("node shapes: infrastructure, a missing or odd session, and unknown states are never guessed", () => {
  assert.equal(agentOf({ nodeKind: "infrastructure", canonicalSessionName: "a@b" }, "m"), null);
  assert.equal(agentOf({ nodeKind: "agent", canonicalSessionName: null }, "m"), null);
  assert.equal(agentOf({ nodeKind: "agent", canonicalSessionName: "no-at" }, "m"), null);
  assert.equal(agentOf({ nodeKind: "agent", canonicalSessionName: "a b@c" }, "m"), null);
  assert.equal(nodeState({ sessionStatus: "resume_if_possible" }), "unknown");
  assert.equal(nodeState({ sessionStatus: "failed" }), "exited");
  assert.equal(nodeState({ sessionStatus: "running", intentionallyStopped: true }), "stopped");
});

test("why a seat isn't running: stopped on purpose, lost, let go, or tmux couldn't be read", () => {
  const lost = { sessionStatus: "detached", attachmentType: "tmux", intentionallyStopped: false };
  assert.equal(nodeState(lost), "detached");
  assert.equal(nodeState({ ...lost, attachmentType: undefined }), "detached", "an older Core sends no attachmentType");
  assert.equal(nodeState({ ...lost, attachmentType: null }), "released", "rig unclaim clears the binding; the session may still run");
  assert.equal(nodeState({ ...lost, stopRequested: true }), "stopped", "gone before Core confirmed the stop a person asked for");
  assert.equal(nodeState({ sessionStatus: "running", stopRequested: true }), "running", "asked to stop, but not gone yet");
  assert.equal(nodeState({ sessionStatus: "exited", standbyStopped: true }), "stopped");
  assert.equal(nodeState({ sessionStatus: "exited", identityVerdict: { verdict: "mismatch", reason: "pane_exited" } }), "detached", "Core reports a pane that ended by itself as exited");
  const unread = { verdict: "tmux_unavailable", reason: "tmux_unavailable" };
  assert.equal(nodeState({ sessionStatus: "running", identityVerdict: unread }), "unreadable");
  assert.equal(nodeState({ sessionStatus: "exited", intentionallyStopped: true, identityVerdict: unread }), "stopped", "a recorded stop needs no tmux read");
  assert.equal(nodeState({ sessionStatus: "running", identityVerdict: { verdict: "confirmed" } }), "running");
});

test("this machine's seat: Core's node explains the chat roster's state, and never contradicts it", () => {
  const stopped = { sessionStatus: "exited", intentionallyStopped: true }, unread = { sessionStatus: "running", identityVerdict: { verdict: "tmux_unavailable" } };
  assert.equal(seatState("exited", stopped), "stopped");
  assert.equal(seatState("detached", { sessionStatus: "detached", attachmentType: null }), "released");
  assert.equal(seatState("exited", { sessionStatus: "exited", identityVerdict: { reason: "pane_exited" } }), "detached");
  assert.equal(seatState("running", unread), "unreadable");
  assert.equal(seatState("running", stopped), "running", "the node was read before the seat started again");
  assert.equal(seatState("starting", stopped), "starting");
  assert.equal(seatState("detached", { sessionStatus: "running" }), "detached", "the node was read before the session went");
  assert.equal(seatState("detached", undefined), "detached", "no node: the roster's word");
  assert.equal(seatState("exited", stopped, false), "exited", "another session's stop doesn't explain this one's end");
  assert.equal(seatState("running", unread, false), "unreadable", "a running seat is checked as before");
});

test("a seat the idle reaper put on standby is carried as such; one a person stopped isn't", () => {
  const seat = { nodeKind: "agent", canonicalSessionName: "a@b", sessionStatus: "exited" };
  const parked = agentOf({ ...seat, intentionallyStopped: false, standbyStopped: true }, "m");
  assert.deepEqual([parked.state, parked.standby], ["stopped", true]);
  for (const stop of [{ intentionallyStopped: true }, { stopRequested: true }]) assert.equal("standby" in agentOf({ ...seat, ...stop }, "m"), false);
});

test("a machine's own page: an https origin from the entry's notes, and nothing else ever leaves", async (t) => {
  assert.equal(pageOf("added machine (order job); page https://added.example.test"), "https://added.example.test");
  assert.equal(pageOf("page https://added.example.test:8443"), "https://added.example.test:8443");
  for (const bad of ["page http://added.example.test", "page https://added.example.test/evil", "page javascript:alert(1)", "page https://Added.Example.test",
    "a page https://x.example.test", "no page here", "", null]) assert.equal(pageOf(bad), null, String(bad));
  const s = state(); HOSTS.push({ id: "added-1", transport: "http", url: "https://d-added.example.test", notes: "added machine (order job); page https://added.example.test", status: "reachable" });
  t.after(() => HOSTS.pop());
  const { get } = await serve(t, s);
  const r = await get("/api/places/machines/");
  assert.deepEqual(r.body.machines.find((m) => m.id === "added-1"), { id: "added-1", name: "Computer 3", unnamed: true, reach: "reachable", page: "https://added.example.test" });
  assert.equal(r.body.machines.find((m) => m.id === "hosted-2").page, undefined, "a note without a page is never shown");
  assert.doesNotMatch(JSON.stringify(r.body), /private note|order job|d-added/);
  const a = await get("/api/places/machines/added-1/agents");
  assert.deepEqual(a.body.machine, { id: "added-1", name: "Computer 3", page: "https://added.example.test" }, "its page names it as the list does");
});

test("Core's own name for a machine (hosts[].name) comes first; then the note; a blank or control-only name counts as none", async (t) => {
  const s = state();
  HOSTS.push({ id: "m-core-named", transport: "http", url: "https://d-core.example.test", name: "  rosa-mini  ", notes: "name Note name", status: "reachable" },
    { id: "m-core-blank", transport: "http", url: "https://d-blank.example.test", name: " \u0007 ", notes: "name From the note", status: "reachable" },
    { id: "m-core-null", transport: "http", url: "https://d-null.example.test", name: null, status: "reachable" });
  t.after(() => { HOSTS.pop(); HOSTS.pop(); HOSTS.pop(); });
  const { get } = await serve(t, s);
  const r = await get("/api/places/machines/");
  const byId = (id) => r.body.machines.find((m) => m.id === id);
  assert.equal(byId("m-core-named").name, "rosa-mini", "Core's name wins over the note, trimmed");
  assert.equal(byId("m-core-blank").name, "From the note", "a blank name falls back to the note");
  assert.deepEqual([byId("m-core-null").name, byId("m-core-null").unnamed], ["Computer 3", true], "null: the list's default, in Core's order (the pages use the tree's fallback)");
});

test("a machine reads by the name the order job noted, else the list's default 'Computer N' (never its id, never 'Unnamed machine'); plain text only", async (t) => {
  assert.equal(nameOf("added machine (order job); page https://added.example.test; name Northwind machine"), "Northwind machine");
  assert.equal(nameOf("added machine (order job); name Workshop's machine; page https://added.example.test"), "Workshop's machine");
  for (const bad of ["no name here", "a name Northwind", "name ", "name    ", `name ${"x".repeat(61)}`, "name bad\u0007bell", "", null]) assert.equal(nameOf(bad), null, String(bad));
  assert.equal(nameOf("name <img src=x onerror=alert(1)>"), "<img src=x onerror=alert(1)>", "kept as text; the page draws it as text");
  const s = state(); HOSTS.push({ id: "m-6gkyk43njzhy2vuw", transport: "http", url: "https://d-added.example.test", notes: "added machine (order job); page https://added.example.test; name Workshop machine", status: "reachable" });
  t.after(() => HOSTS.pop());
  const { get } = await serve(t, s);
  const r = await get("/api/places/machines/");
  assert.deepEqual(r.body.machines.find((m) => m.id === "m-6gkyk43njzhy2vuw"), { id: "m-6gkyk43njzhy2vuw", name: "Workshop machine", reach: "reachable", page: "https://added.example.test" });
  assert.equal(r.body.machines.find((m) => m.id === "hosted-2").name, "Computer 2", "no name note: the default, never the id");
  const a = await get("/api/places/machines/m-6gkyk43njzhy2vuw/agents");
  assert.equal(a.body.machine.name, "Workshop machine");
});

// A lead whose Claude wasn't signed in must not read "Idle". Core's startup state and its reason, in Core's own words
// (startup-orchestrator: 'Startup requires attention: <the readiness reason>'; native-resume-probe's sign-in reasons).
const CLAUDE_SIGNIN = "Startup requires attention: Claude is running but cannot continue until the user logs in.";
const CODEX_SIGNIN = "Startup requires attention: Codex needs you to sign in or configure provider credentials. Open this seat's terminal and complete Codex's sign-in prompt.";
const TRUST = "Startup requires attention: Claude is waiting for workspace trust approval before the session can become interactive.";
test("a fresh hosted lead's provider auth error needs sign-in even after startup became ready", async (t) => {
  // Pre-sign-in reads, as Core gives them.
  const beforeSignIn = { startupStatus: "ready", sessionStatus: "running", needsAttention: true,
    activityState: { display: "idle" }, agentActivity: { state: "unknown", reason: "provider_auth_error" } };
  for (const [runtime, app] of [["claude-code", "claude"], ["codex", "codex"]]) {
    const a = agentOf(node("lead@hosted", { ...beforeSignIn, runtime }), "m2");
    assert.deepEqual([a.activity, a.needsInput, a.signinNeeded], ["needs-input", "sign_in", app]);
  }
  for (const extra of [{ needsAttention: false }, { needsAttention: undefined },
    { agentActivity: { state: "unknown", reason: "stale_runtime_hook" } }, { agentActivity: null }]) {
    const a = agentOf(node("lead@hosted", { ...beforeSignIn, ...extra }), "m2");
    assert.deepEqual([a.activity, a.signinNeeded], ["idle", null], JSON.stringify(extra));
  }
  const s = state(); s.nodes["laptop/r1"] = [node("lead@hosted", beforeSignIn)];
  const { get } = await serve(t, s);
  const r = await get("/api/places/machines/laptop/agents");
  assert.deepEqual([r.body.agents[0].activity, r.body.agents[0].signinNeeded], ["needs-input", "claude"]);
});
test("a seat waiting at its startup is waiting at a prompt, never Idle; a sign-in only in Core's own words for one", async (t) => {
  const idle = { activityState: { display: "idle" } };
  const lead = agentOf(node("lead@hosted", { ...idle, startupStatus: "attention_required", latestError: CLAUDE_SIGNIN }), "m2");
  assert.deepEqual([lead.state, lead.activity, lead.needsInput, lead.signinNeeded], ["running", "needs-input", "sign_in", "claude"]);
  const codex = agentOf(node("tester@hosted", { ...idle, runtime: "codex", startupStatus: "attention_required", latestError: CODEX_SIGNIN }), "m2");
  assert.deepEqual([codex.activity, codex.signinNeeded], ["needs-input", "codex"]);
  // Waiting at another prompt (a trust check), or with no reason recorded: waiting, but not called a sign-in.
  for (const latestError of [TRUST, null, undefined]) {
    const a = agentOf(node("scout@hosted", { ...idle, startupStatus: "attention_required", latestError }), "m2");
    assert.deepEqual([a.activity, a.needsInput, a.signinNeeded], ["needs-input", "startup", null], String(latestError));
  }
  // A seat that started, or one whose reason is only Claude's own banner text, keeps Core's activity.
  for (const extra of [{ startupStatus: "ready", latestError: null }, { startupStatus: "ready", latestError: CLAUDE_SIGNIN }, { startupStatus: "pending" }, {}]) {
    const a = agentOf(node("helper@hosted", { ...idle, ...extra }), "m2");
    assert.deepEqual([a.activity, a.signinNeeded], ["idle", null], JSON.stringify(extra));
  }
  assert.equal(agentOf(node("x@hosted", { ...idle, startupStatus: "attention_required", latestError: "Not logged in · Please run /login" }), "m2").signinNeeded, null, "never Claude's own wording");
  // Through the place server, as the Agents place reads it.
  const s = state(); s.nodes["laptop/r1"] = [node("builder@team", { ...idle, startupStatus: "attention_required", latestError: CLAUDE_SIGNIN })];
  const { get } = await serve(t, s);
  const r = await get("/api/places/machines/laptop/agents");
  const b = r.body.agents.find((a) => a.seat === "builder@team");
  assert.deepEqual([b.activity, b.signinNeeded], ["needs-input", "claude"]);
  assert.equal(JSON.stringify(r.body).includes("logs in"), false, "Core's reason itself never leaves the server");
});

test("a paired machine's one name (names.mjs pairedNameOf): Core's name, else its one rig, else its id; never 'Unnamed machine'", async () => {
  const { pairedNameOf } = await import("../web/places/agents/names.mjs");
  assert.equal(pairedNameOf("Harbor box", "h1", [{ rig: "team" }]), "Harbor box");
  assert.equal(pairedNameOf("Unnamed machine", "h1", [{ rig: "team" }, { rig: "team" }]), "team", "one rig: the last of Core's own fallbacks");
  assert.equal(pairedNameOf(null, "h1", [{ rig: "team" }, { rig: "lab" }]), "h1", "two rigs: the id it was paired under");
  assert.equal(pairedNameOf("", "h1", undefined), "h1");
});

// A machine that dials this home in (transport: reverse) is listed like a paired one, with its channel's state.
test("a machine that dials in is listed, with its link state; an ssh entry still isn't", async () => {
  const m = createMachines();
  const hosts = [
    { id: "office-mini", transport: "reverse", name: "Office mini", status: "unreachable", link: { state: "refused", at: "2026-12-05T15:00:00Z" }, terminal: false },
    { id: "lab", transport: "reverse", status: "reachable", link: { state: "connected", since: "x" }, terminal: true },
    { id: "old", transport: "ssh", target: "old.example" },
  ];
  const r = await m.machines(async () => ({ status: 200, body: { hosts } }));
  assert.deepEqual(r.machines.map((x) => [x.id, x.reach, x.link]), [["office-mini", "unreachable", "refused"], ["lab", "reachable", "connected"]]);
});

test("a machine's own id (Core's machineId) is kept, so the network's entry for it joins this one; a malformed one isn't", async () => {
  const m = createMachines();
  const hosts = [
    { id: "my-vps", transport: "reverse", name: "my-vps", status: "reachable", link: { state: "connected" }, machineId: "vps-5e049ecd" },
    { id: "my-mac", transport: "reverse", name: "my-mac", status: "reachable", link: { state: "connected" }, machineId: "../x y" },
    { id: "lab", transport: "http", url: "http://lab.example:7433", status: "reachable", machineId: null },
  ];
  const r = await m.machines(async () => ({ status: 200, body: { hosts } }));
  assert.deepEqual(r.machines.map((x) => [x.id, x.machineId ?? null]), [["my-vps", "vps-5e049ecd"], ["my-mac", null], ["lab", null]]);
});

// One machine, one name (one machine read its host name, then 'kernel' while down, then
// 'Forget kernel?'). A name the person gave always wins; otherwise today's rule is taken once and kept, across a down link and a restart.
test("one name: a machine linked without Tailscale keeps the name the person gave, in every state", async () => {
  const m = createMachines();
  const hosts = (name, state) => [{ id: "office-box", transport: "reverse", name, status: state === "connected" ? "reachable" : "unreachable", link: { state } }];
  for (const [name, state] of [["box-07", "connected"], [null, "refused"], [null, "down"]]) {
    m.drop();
    const r = await m.machines(async () => ({ status: 200, body: { hosts: hosts(name, state) } }));
    assert.deepEqual([r.machines[0].name, r.machines[0].unnamed], ["office-box", undefined], `${state}: never Core's name or its rig`);
  }
  const named = m.names(async () => ({ status: 200, body: { hosts: hosts(null, "down") } }));
  assert.equal(named.get("office-box"), "office-box", "Needs you says the same name");
});

test("one name: where nobody typed one, the latest name Core gives is kept through a down link, a restart, and until Forget", async () => {
  const { mkdtempSync, readFileSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const keepFile = join(mkdtempSync(join(tmpdir(), "names-")), "machine-names.json");
  let t = 1_000_000; const m = createMachines({ now: () => t, keepFile });
  const read = (name) => m.machines(async () => ({ status: 200, body: { hosts: [{ id: "laptop", transport: "http", url: "http://laptop:7433", name, status: name ? "reachable" : "unreachable" }] } }));
  assert.equal((await read(null)).machines[0].name, "Computer 1", "nothing known yet: the default, nothing kept");
  t += 16_000; assert.equal((await read("rosa-mini")).machines[0].name, "rosa-mini");
  t += 16_000; assert.deepEqual([(await read(null)).machines[0].name, (await read(null)).machines[0].unnamed], ["rosa-mini", undefined], "down: the same name");
  // Renamed on its own Core: the new name shows, and is kept in its place.
  t += 16_000; assert.equal((await read("renamed-later")).machines[0].name, "renamed-later", "a machine renamed on its Core shows its new name");
  t += 16_000; assert.equal((await read(null)).machines[0].name, "renamed-later", "down again: the newest name it gave");
  assert.deepEqual(JSON.parse(readFileSync(keepFile, "utf8")), { names: { laptop: "renamed-later" } });
  assert.equal(statSync(keepFile).mode & 0o777, 0o600);
  const restarted = createMachines({ now: () => t, keepFile });
  assert.equal((await restarted.machines(async () => ({ status: 200, body: { hosts: [{ id: "laptop", transport: "http", url: "http://laptop:7433", status: "unreachable" }] } }))).machines[0].name, "renamed-later", "kept across a restart");
  restarted.drop("laptop");
  assert.deepEqual(JSON.parse(readFileSync(keepFile, "utf8")), { names: {} }, "Forget drops it");
});

// A restart keeps each machine's last good agents (<dataDir>/machine-agents.json, 0600, written only when they change), so a machine that's
// slow or out of reach after it shows its agents as last seen, with when, never none. Forget drops them.
test("a restart: a slow machine's last good agents show as last seen, never none; kept in the data directory; Forget drops them", async () => {
  const { mkdtempSync, readFileSync, statSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agents-")), file = join(dir, "machine-agents.json");
  const hosts = [{ id: "laptop", transport: "http", url: "http://laptop:7433", name: "laptop", status: "reachable" }];
  let slow = false, nodesRead = 0;
  const daemon = async (p) => {
    if (p === "/api/hosts") return { status: 200, body: { hosts } };
    if (slow && p.includes("host=laptop")) return { status: 502, body: { error: "remote_read_failed", hostId: "laptop", failureClass: "unreachable", detail: "remote read timed out after 5000ms" } };
    if (p.startsWith("/api/rigs/nodes")) return { status: 404, body: null };
    if (p.startsWith("/api/ps?")) return { status: 200, body: [{ rigId: "r1", name: "team", rigName: "team" }] };
    if (p.includes("/nodes")) { nodesRead++; return { status: 200, body: [{ nodeId: "n1", canonicalSessionName: "lead@team", nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", logicalId: "x.lead" }] }; }
    return { status: 404, body: null };
  };
  let t = 1_000_000; const m = createMachines({ now: () => t }); m.useDataDir?.(dir);
  const first = await m.agents(daemon, "laptop");
  assert.equal(first.body.agents.length, 1);
  // Restarted; the machine is now too slow to answer. Its agents show as last seen, slow, with when: never none.
  slow = true; t += 60 * 60_000;
  const restarted = createMachines({ now: () => t }); restarted.useDataDir?.(dir);
  const after = await restarted.agents(daemon, "laptop");
  assert.equal(after.body.slow, true);
  assert.deepEqual(after.body.agents.map((a) => a.seat ?? a.session ?? a.name), first.body.agents.map((a) => a.seat ?? a.session ?? a.name), "its last good agents, never none");
  assert.ok(after.body.readAt, "said as of when");
  // Kept privately. The same agents read again keep their agents as they were, with the latest good read's time (written at most every
  // SAVE_AT_MS, so not on every read).
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const valueOf = () => JSON.parse(readFileSync(file, "utf8")).machines.laptop;
  const saved = valueOf(); slow = false;
  t += 60 * 60_000; await m.agents(daemon, "laptop");
  assert.deepEqual(valueOf().value, saved.value, "the same agents read again: the same agents saved"); assert.equal(valueOf().at, t, "dated from the latest read");
  // After a restart too.
  const kept = valueOf(); slow = false; t += 60 * 60_000;
  const reads = nodesRead; await restarted.agents(daemon, "laptop");
  for (let i = 0; i < 50 && nodesRead === reads; i++) await new Promise((r) => setTimeout(r, 10));   // the fresh read runs in the background
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(nodesRead > reads, "a fresh read ran");
  assert.deepEqual(valueOf().value, kept.value, "an unchanged list after a restart: the same agents saved");
  // Forget drops them from the file too.
  restarted.drop("laptop");
  assert.ok(!existsSync(file) || !JSON.parse(readFileSync(file, "utf8")).machines.laptop, "Forget drops them");
});

// A kept fallback (its one rig) gives way to a name Core gives later, so two machines don't share 'kernel' for good.
test("one name: a fallback is kept only until Core names the machine; a name Core gave is kept for good", async () => {
  let t = 1_000_000; const m = createMachines({ now: () => t });
  const hosts = (a, b) => [{ id: "box-a", transport: "http", url: "http://a:7433", name: a, status: "reachable" }, { id: "box-b", transport: "http", url: "http://b:7433", name: b, status: "reachable" }];
  const agentsOf = { "box-a": [{ rigId: "r1", name: "kernel", rigName: "kernel" }], "box-b": [{ rigId: "r1", name: "kernel", rigName: "kernel" }] };
  const daemon = (a, b) => async (p) => {
    if (p === "/api/hosts") return { status: 200, body: { hosts: hosts(a, b) } };
    const host = new URL(p, "http://x").searchParams.get("host");
    if (p.startsWith("/api/ps")) return { status: 200, body: agentsOf[host] };
    if (p.includes("/nodes")) return { status: 200, body: [{ nodeId: "n1", canonicalSessionName: "lead@kernel", nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", logicalId: "x.lead" }] };
    return { status: 404, body: null };
  };
  for (const id of ["box-a", "box-b"]) await m.agents(daemon(null, null), id);
  assert.deepEqual([(await m.agents(daemon(null, null), "box-a")).body.machine.name, (await m.agents(daemon(null, null), "box-b")).body.machine.name], ["kernel", "kernel"], "no name yet: the one-rig fallback");
  t += 16_000; m.drop();
  const named = await m.machines(daemon("box-07-box", "box-08-box"));
  assert.deepEqual(named.machines.map((x) => x.name), ["box-07-box", "box-08-box"], "Core's names replace the fallback");
  t += 16_000; m.drop();
  assert.deepEqual((await m.machines(daemon(null, "renamed"))).machines.map((x) => x.name), ["box-07-box", "renamed"], "a name Core gave stays while it gives none; a rename shows");
});

test("two Cores on one box named alike are told apart by their entries; the same Core added twice is one machine", async () => {
  const m = createMachines({ now: () => 1_000_000 });
  const r = await m.machines(async () => ({ status: 200, body: { hosts: [
    { id: "shop-b", transport: "http", url: "http://127.0.0.1:7501", name: "box-04", status: "reachable" },
    { id: "shop-c", transport: "http", url: "http://127.0.0.1:7502", name: "BOX-04", status: "reachable" },
    { id: "shop-b-again", transport: "http", url: "http://127.0.0.1:7501/", name: "box-04", status: "reachable" },
    { id: "lab", transport: "http", url: "http://lab:7433", name: "lab-box", status: "reachable" }] } }));
  assert.deepEqual(r.machines.map((x) => [x.id, x.name]), [["shop-b", "box-04 (shop-b)"], ["shop-c", "BOX-04 (shop-c)"], ["lab", "lab-box"]]);
});

// A registry entry that names this machine's own daemon (Core marks it self: true) is this machine: listed once, as this machine.
test("an entry Core marks as this machine itself (self: true) isn't listed a second time", async () => {
  const m = createMachines({ now: () => 1_000_000 });
  const r = await m.machines(async () => ({ status: 200, body: { hosts: [
    { id: "home-box", transport: "http", url: "http://100.64.0.1:7433", name: "home-box", status: "reachable", self: true },
    { id: "lab", transport: "http", url: "http://lab:7433", name: "lab-box", status: "reachable" }] } }));
  assert.deepEqual(r.machines.map((x) => x.id), ["lab"]);
});

test("a machine's shell connection reaches its agent page: the per-machine read carries the noted ssh, fresh, kept and unreachable", async (t) => {
  const s = state(); HOSTS.push({ id: "shop-b", transport: "http", url: "http://127.0.0.1:44780", notes: "ssh -o ServerAliveInterval=30 ops@shop-b; a private note", status: "reachable" });
  t.after(() => HOSTS.pop());
  s.rigs["shop-b"] = [{ rigId: "r1", name: "shop", rigName: "shop" }]; s.nodes["shop-b/r1"] = [node("build@shop")];
  const { get } = await serve(t, s);
  const list = await get("/api/places/machines/");
  assert.equal(list.body.machines.find((m) => m.id === "shop-b").ssh, "ssh -o ServerAliveInterval=30 ops@shop-b");
  const fresh = await get("/api/places/machines/shop-b/agents");
  assert.equal(fresh.body.machine.ssh, "ssh -o ServerAliveInterval=30 ops@shop-b", "the agent page's step reads this object");
  assert.doesNotMatch(JSON.stringify(fresh.body), /private note/);
  s.t += AGENTS_MS + 1; s.down.add("shop-b");
  const kept = await get("/api/places/machines/shop-b/agents");
  assert.equal(kept.body.machine.ssh, "ssh -o ServerAliveInterval=30 ops@shop-b", "kept while it's unreachable");
  s.t += KEEP_MS + 1;
  const gone = await get("/api/places/machines/shop-b/agents");
  assert.equal(gone.body.machine.ssh, "ssh -o ServerAliveInterval=30 ops@shop-b", "and when only the outage line is left");
  const plain = await get("/api/places/machines/laptop/agents");
  assert.equal(plain.body.machine.ssh, undefined, "no note, no ssh");
});

test("a step a page prints has no control or invisible format characters, so what shows is what pastes", () => {
  assert.equal(stepText("tmux -L core attach\u200b -t dev\u202e-build@shop\u0007"), "tmux -L core attach -t dev-build@shop");
  assert.equal(agentOf({ nodeKind: "agent", canonicalSessionName: "a@b", tmuxAttachCommand: "tmux\u2066 attach -t a@b" }, "m").attach, "tmux attach -t a@b");
  assert.equal(sshOf("ssh user1@host\u200d; other"), "ssh user1@host");
  assert.equal(stepText("\u200b"), null);
});

test("a Core name equal to the entry's id is a real name: it shows; the entry's note still names it when one is written", async () => {
  // machine-name.js (host.name, hostname, rig, null) never falls back to the id, so an equal name is a
  // real one the card must show (#5104); the note only wins as an explicit display name.
  const m = createMachines({ now: () => 1_000_000 });
  const r = await m.machines(async () => ({ status: 200, body: { hosts: [
    { id: "station-b-host", transport: "http", url: "http://station-b:7433", name: "station-b-host", notes: "Operator-owned; native; name Station B", status: "reachable" },
    { id: "lab", transport: "http", url: "http://lab:7433", name: "lab", status: "reachable" }] } }));
  assert.deepEqual(r.machines.map((x) => [x.id, x.name, x.unnamed ?? false]), [["station-b-host", "Station B", false], ["lab", "lab", false]],
    "the note names the colliding one; no note: the Core name itself shows, never 'Unnamed machine'");
  assert.deepEqual(r.machines.find((x) => x.id === "lab"), { id: "lab", name: "lab", reach: "reachable" },
    "the whole serialized card: named, not unnamed");
});

// Needs you reads these names without waiting (handle.names above, needs.mjs remoteAsks): before the card's rule reached it, an
// id-equal Core name showed on the card while Needs you said "Unnamed machine" - the two disagreed (#5105).
test("Needs you says the name the card says: an id-equal Core name is named there too; a dial-in machine as before, a nameless one by the default", async () => {
  const m = createMachines({ now: () => 1_000_000 });
  const daemon = async () => ({ status: 200, body: { hosts: [
    { id: "lab", transport: "http", url: "http://lab:7433", name: "lab", status: "reachable" },
    { id: "office-box", transport: "reverse", status: "reachable", link: { state: "connected" } },
    { id: "bare", transport: "http", url: "http://bare:7433", status: "reachable" }] } });
  const r = await m.machines(daemon);
  assert.deepEqual(r.machines.map((x) => [x.id, x.name, x.unnamed ?? false]), [["lab", "lab", false], ["office-box", "office-box", false], ["bare", "Computer 1", true]],
    "the card: the id-equal Core name shows, a dial-in machine is named, a nameless one gets the default");
  assert.deepEqual([...m.names(daemon)], [["lab", "lab"], ["office-box", "office-box"], ["bare", "Computer 1"]],
    "Needs you: the card's name for the id-equal one; the dial-in machine kept; neither a name nor one rig: the list's default, as the card says");
});

test("a seat that isn't running keeps Core's last sign-in state, but it isn't reported as waiting", () => {
  // As Core 0.7.30 lists a rig taken down after its Claude seat waited at login: startupStatus attention_required, the login error kept.
  const waited = { startupStatus: "attention_required", latestError: "Startup requires attention: Claude cannot continue until the user logs in." };
  const on = agentOf(node("build@shop", waited), "shop-c");
  assert.equal(on.signinNeeded, "claude", "a running seat at Claude's login waits");
  for (const extra of [{ intentionallyStopped: true }, { sessionStatus: "exited" }, { sessionStatus: "detached" }]) {
    const a = agentOf(node("build@shop", { ...waited, ...extra }), "shop-c");
    assert.equal(a.signinNeeded, null, JSON.stringify(extra)); assert.notEqual(a.needsInput, "sign_in", JSON.stringify(extra));
  }
});

// A self-hosted Studio's add page names the network's Hosted machine (the other route). Core's /api/hosts lists a
// network machine it has no route to as "unrouted", with its directory records (kind "hosted" for a Hosted box); names only, no address.
test("hostedInNetwork: the network's Hosted machines by name, from Core's directory records; none, none said", async (t) => {
  const s = state();
  s.hosts = [...HOSTS, { id: "directory:host-aa25b3a4", machineId: "host-aa25b3a4", name: "Hosted machine 1", transport: null, status: "unrouted", terminal: false,
    directory: [{ networkId: "net1", kind: "hosted", displayName: "Hosted machine 1", self: false }] },
    { id: "directory:vps-1", machineId: "vps-1", name: "my-vps", transport: null, status: "unrouted", directory: [{ networkId: "net1", kind: "own", displayName: "my-vps" }] }];
  const { get } = await serve(t, s);
  const r = await get("/api/places/machines/");
  assert.deepEqual(r.body.hostedInNetwork, ["Hosted machine 1"]);
  assert.equal(r.body.machines.some((m) => String(m.id).startsWith("directory:")), false, "an unrouted directory entry isn't a linked machine");
  assert.equal(JSON.stringify(r.body).includes("http"), false, "never an address");
});
test("hostedInNetwork: absent when the directory lists no Hosted machine", async (t) => {
  const { get } = await serve(t, state());
  assert.equal("hostedInNetwork" in (await get("/api/places/machines/")).body, false);
});

// A Mac in network A (with a Hosted machine) and B (without) named A's Hosted machine on B too. With directories for
// several networks, only the one this Studio shows (its binding's id); one network, or the id unknown or not among them: every name, as before.
test("hostedInNetwork: only the shown network's Hosted machines when Core holds directories for several; otherwise all", async () => {
  const { createMachines: make, hostedNames } = await import("../server/places/machines.mjs");
  const recs = [{ net: "neta", name: "Hosted machine 1" }, { net: "netc", name: "Team box" }];
  assert.deepEqual(hostedNames(recs, new Set(["neta", "netb", "netc"]), "netb"), []);
  assert.deepEqual(hostedNames(recs, new Set(["neta", "netb", "netc"]), "neta"), ["Hosted machine 1"]);
  assert.deepEqual(hostedNames(recs, new Set(["neta", "netb", "netc"]), "other"), ["Hosted machine 1", "Team box"], "an id not among them: all");
  assert.deepEqual(hostedNames(recs, new Set(["neta"]), "netb"), ["Hosted machine 1", "Team box"], "one network: nothing to choose");
  const hosts = [{ id: "directory:h1", machineId: "h1", name: "Hosted machine 1", transport: null, status: "unrouted", directory: [{ networkId: "neta", kind: "hosted", displayName: "Hosted machine 1" }] },
    { id: "directory:m2", machineId: "m2", name: "mac", transport: null, status: "unrouted", directory: [{ networkId: "netb", kind: "own", displayName: "mac" }] }];
  const handle = make({ now: () => 1 });
  const call = async (deskNetwork) => { let out; await handle({ method: "GET" }, null, { path: "/", cfg: {}, daemon: async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts } } : { status: 404, body: null }), deskNetwork, json: (s, b) => { out = b; } }); return out; };
  assert.equal("hostedInNetwork" in (await call(async () => "netb")), false, "shown network B has no Hosted machine: none named");
  assert.deepEqual((await call(async () => "neta")).hostedInNetwork, ["Hosted machine 1"]);
  assert.deepEqual((await call(async () => null)).hostedInNetwork, ["Hosted machine 1"], "unknown: as before");
  assert.deepEqual((await call(async () => { throw new Error("hub down"); })).hostedInNetwork, ["Hosted machine 1"], "a failed read: as before");
  assert.deepEqual((await call(undefined)).hostedInNetwork, ["Hosted machine 1"]);
});

// With no batch (an older Core), /api/ps answering and every rig's own read timing out, the read is slow: the last good agents stay,
// dated, and the back-off holds. It's never saved as an empty machine, nor taken as recovered.
test("slow per-rig reads after a good ps: slow with the last good agents, never an empty snapshot that clears the back-off", async (t) => {
  const s = state(), { get } = await serve(t, s);
  const good = await get("/api/places/machines/laptop/agents");
  assert.equal(good.body.agents.length, 3); assert.equal(good.body.slow, undefined);
  s.t += AGENTS_MS + 1; s.rigSlow = true;
  const r = await get("/api/places/machines/laptop/agents");
  assert.equal(r.body.slow, true, JSON.stringify(r.body));
  assert.equal(r.body.agents.length, 3, "the last good agents, kept");
  assert.equal(typeof r.body.readAt, "string", "dated: as of the last good read");
  assert.equal(r.body.unreadRigs, undefined, "never 'these rigs couldn't be read' over an empty list");
  s.t += 1000; const again = await get("/api/places/machines/laptop/agents");
  assert.equal(again.body.slow, true, "still slow within the back-off"); assert.equal(again.body.agents.length, 3);
});

// A machine already slow, then Core's own check says it's unreachable: the new reach wins over the slow spell, with its dated agents.
test("a fresh unreachable reach wins over an earlier slow spell, still with the last good agents and their date", async (t) => {
  const s = state(), { get } = await serve(t, s);
  assert.equal((await get("/api/places/machines/laptop/agents")).body.agents.length, 3);
  s.t += AGENTS_MS + 1; s.slow = new Map([["laptop", "core"]]);
  assert.equal((await get("/api/places/machines/laptop/agents")).body.slow, true, "slow first");
  s.hosts = HOSTS.map((h) => (h.id === "laptop" ? { ...h, status: "unreachable" } : h)); s.t += 16_000;   // the list is read again
  const r = await get("/api/places/machines/laptop/agents");
  assert.equal(r.body.slow, undefined, `not slow once Core says it can't reach it: ${JSON.stringify(r.body)}`);
  assert.match(r.body.why ?? "", /couldn't be reached/);
  assert.equal(r.body.agents.length, 3); assert.equal(typeof r.body.readAt, "string");
});

// A body that stalls until this Studio's wait runs out is a timeout (slow), never a status with no body (couldn't be reached).
test("a body that times out while it's read is slow, not 'couldn't be reached'", async (t) => {
  const s = state(); s.bodyStall = new Set(["laptop"]); const { get } = await serve(t, s);
  const r = await get("/api/places/machines/laptop/agents");
  assert.equal(r.body.slow, true, JSON.stringify(r.body));
  assert.doesNotMatch(r.body.why ?? "", /couldn't be reached/);
});

// Services past the bound are counted apart from agents, so the page never says more agents were left out than were.
test("the bounds count left-out agents and services apart", async (t) => {
  const s = state(); s.batch = true;
  s.nodes["laptop/r1"] = [node("one@team"), node("two@team"), ...Array.from({ length: 301 }, (_, i) => ({ nodeId: `svc${i}`, nodeKind: "infrastructure", canonicalSessionName: `svc${i}@team`, rigName: "team" }))];
  s.nodes["laptop/r 2/x"] = [];
  const { get } = await serve(t, s);
  const a = await get("/api/places/machines/laptop/agents");
  assert.equal(a.body.agents.length, 2);
  assert.deepEqual(a.body.truncated, { rigs: 0, agents: 0, services: 1 }, JSON.stringify(a.body.truncated));
});

// A read already in flight when Core's check turns the machine unreachable: when that older read ends slow, the fresh reach still decides
// (couldn't be reached, with the dated agents), and the slow spell isn't put back.
test("an older read that ends slow after the machine turned unreachable never puts slow back", async (t) => {
  const s = state(); s.batch = true; const { get } = await serve(t, s);
  assert.equal((await get("/api/places/machines/laptop/agents")).body.agents.length, 3);
  s.t += AGENTS_MS + 1; s.slow = new Map([["laptop", "core"]]);
  let release; s.holdBatch = new Promise((ok) => { release = ok; });
  const first = get("/api/places/machines/laptop/agents");   // its read is held
  await new Promise((ok) => setTimeout(ok, 30));
  s.hosts = HOSTS.map((h) => (h.id === "laptop" ? { ...h, status: "unreachable" } : h)); s.t += 16_000;
  const second = get("/api/places/machines/laptop/agents");   // reads the new reach, joins the held read
  await new Promise((ok) => setTimeout(ok, 30)); release();
  const [, r] = await Promise.all([first, second]);
  assert.equal(r.body.slow, undefined, `the fresh reach decides: ${JSON.stringify(r.body)}`);
  assert.match(r.body.why ?? "", /couldn't be reached/); assert.equal(r.body.agents.length, 3);
  const after = await get("/api/places/machines/laptop/agents");
  assert.equal(after.body.slow, undefined, "the slow spell isn't put back");
});

// A daemon for one machine, answering as each test sets it: per-rig reads only (no batch), so a held read is one place.
function oneMachine() {
  const s = { hosts: [{ id: "laptop", transport: "http", url: "http://laptop:7433", name: "laptop", status: "reachable" }], ps: "ok", nodes: "ok",
    seats: ["lead@team"], hold: null, reads: 0 };
  const timeout = { status: 502, body: { error: "remote_read_failed", hostId: "laptop", failureClass: "unreachable", detail: "remote read timed out after 5000ms" } };
  s.daemon = async (p) => {
    if (p === "/api/hosts") return { status: 200, body: { hosts: s.hosts } };
    if (p.startsWith("/api/rigs/nodes")) return s.batch === "slow" ? timeout : { status: 404, body: null };
    if (p.startsWith("/api/ps/resources")) return { status: 404, body: null };
    if (p.startsWith("/api/ps?")) {
      if (s.ps === "refused") return { status: 503, body: null };   // a refused connection: no body, not this Studio's timeout
      if (s.ps === "slow") return timeout;
      return { status: 200, body: s.seats.length ? [{ rigId: "r1", name: "team", rigName: "team" }] : [] };
    }
    if (p.includes("/nodes")) {
      s.reads++;
      if (s.hold) { const h = s.hold; s.hold = null; await h; }
      if (s.nodes === "slow") return timeout;
      if (s.nodes === "fails") return { status: 502, body: { error: "remote_read_failed", hostId: "laptop", failureClass: "remote-error" } };
      return { status: 200, body: s.seats.map((x) => ({ nodeId: `n-${x}`, canonicalSessionName: x, nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", logicalId: `x.${x}` })) };
    }
    return { status: 404, body: null };
  };
  return s;
}
const tmpDir = async () => { const { mkdtempSync } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path"); return mkdtempSync(join(tmpdir(), "agents-")); };
const savedOf = async (dir) => { const { readFileSync, existsSync } = await import("node:fs"); const f = `${dir}/machine-agents.json`; return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")).machines : {}; };

test("after a restart, the saved agents are never served as a fresh read: the machine is read, and if it can't be, they're dated", async () => {
  const dir = await tmpDir(), s = oneMachine(); let t = 1_000_000;
  const m = createMachines({ now: () => t }); m.useDataDir(dir);
  assert.equal((await m.agents(s.daemon, "laptop")).body.agents.length, 1);
  t += 5_000;   // restarted inside AGENTS_MS of the saved read
  const r = createMachines({ now: () => t }); r.useDataDir(dir);
  const reads = s.reads; s.hosts[0].status = "unreachable"; s.ps = "refused";
  const after = await r.agents(s.daemon, "laptop");
  assert.ok(s.reads > reads || after.body.readAt, `read again, or dated as last seen: ${JSON.stringify(after.body)}`);
  assert.equal(typeof after.body.readAt, "string", "never as if just read");
});

test("the same agents read again keep their saved time current, so a restart dates them from the latest read", async () => {
  const dir = await tmpDir(), s = oneMachine(); let t = 1_000_000;
  const m = createMachines({ now: () => t }); m.useDataDir(dir);
  await m.agents(s.daemon, "laptop");
  t += 20 * 60_000; await m.agents(s.daemon, "laptop");
  assert.equal((await savedOf(dir)).laptop.at, t, "the latest good read's time");
  t += 60_000; await m.agents(s.daemon, "laptop");
  assert.equal((await savedOf(dir)).laptop.at, t - 60_000, "not rewritten on every read: a minute later, the file is left as it was");
});

test("a slow batch then a refused machine list is couldn't be reached, not slow: only the fallback's own timeouts make it slow", async () => {
  const s = oneMachine(); s.batch = "slow"; s.ps = "refused"; let t = 1_000_000;
  const m = createMachines({ now: () => t });
  const r = await m.agents(s.daemon, "laptop");
  assert.equal(r.body.slow, undefined, JSON.stringify(r.body)); assert.match(r.body.why, /couldn't be reached/);
  // Every rig's own read failing, none of them a timeout, after a slow batch: no rig was reached, so couldn't be reached (not slow, and
  // never a good read with no agents).
  const k = oneMachine(); k.batch = "slow"; k.nodes = "fails";
  const rigsRead = await createMachines({ now: () => t }).agents(k.daemon, "laptop");
  assert.equal(rigsRead.body.slow, undefined, JSON.stringify(rigsRead.body)); assert.match(rigsRead.body.why, /couldn't be reached/);
  // CONTROL: the fallback timing out too is slow.
  const c = oneMachine(); c.batch = "slow"; c.ps = "slow";
  assert.equal((await createMachines({ now: () => t }).agents(c.daemon, "laptop")).body.slow, true);
});

test("a list-only read that finds the machine unreachable decides a read already in flight: it isn't put back as slow", async () => {
  const s = oneMachine(); let t = 1_000_000;
  const m = createMachines({ now: () => t });
  await m.agents(s.daemon, "laptop");
  t += AGENTS_MS + 1; s.nodes = "slow";
  let go; s.hold = new Promise((ok) => { go = ok; });
  const first = m.agents(s.daemon, "laptop");
  await new Promise((ok) => setTimeout(ok, 20));
  s.hosts[0].status = "unreachable"; t += 16_000; await m.machines(s.daemon);   // only the list is read again
  go(); const r = await first;
  assert.equal(r.body.slow, undefined, `the list's fresh reach decides: ${JSON.stringify(r.body)}`);
});

test("Forget while a read is in flight: that read never writes the forgotten machine back, in memory or on disk", async () => {
  const dir = await tmpDir(), s = oneMachine(); let t = 1_000_000;
  const m = createMachines({ now: () => t }); m.useDataDir(dir);
  let go; s.hold = new Promise((ok) => { go = ok; });
  const pending = m.agents(s.daemon, "laptop");
  await new Promise((ok) => setTimeout(ok, 20));
  m.drop("laptop"); go(); await pending;
  assert.equal((await savedOf(dir)).laptop, undefined, "not written back to the file");
  const again = oneMachine(); again.seats = ["other@lab"]; const reads = again.reads;
  const r = await m.agents(again.daemon, "laptop");
  assert.ok(again.reads > reads, "read again, never served from the forgotten read"); assert.deepEqual(r.body.agents.map((a) => a.seat), ["other@lab"]);
});

test("a slow machine whose kept list is empty waits for its due read, never answering the empty list at once", async () => {
  const s = oneMachine(); s.seats = []; let t = 1_000_000;
  const m = createMachines({ now: () => t });
  assert.deepEqual((await m.agents(s.daemon, "laptop")).body.agents, []);
  t += AGENTS_MS + 1; s.ps = "slow"; s.seats = ["lead@team"];
  assert.equal((await m.agents(s.daemon, "laptop")).body.slow, true);
  t += SLOW_FIRST_MS + 1; s.ps = "ok";
  const r = await m.agents(s.daemon, "laptop");
  assert.equal(r.body.slow, undefined, JSON.stringify(r.body)); assert.deepEqual(r.body.agents.map((a) => a.seat), ["lead@team"]);
});

test("Forget clears a machine's slow spell, its load and its reach, so a machine linked again under the same id is read at once", async () => {
  const s = oneMachine(); let t = 1_000_000;
  const m = createMachines({ now: () => t });
  s.ps = "slow"; assert.equal((await m.agents(s.daemon, "laptop")).body.slow, true);
  m.drop("laptop"); s.ps = "ok"; t += 1_000;
  const r = await m.agents(s.daemon, "laptop");
  assert.equal(r.body.slow, undefined, JSON.stringify(r.body)); assert.equal(r.body.agents.length, 1);
});

test("a read that reaches no rig at all keeps the last agents, dated, and never overwrites them with none", async () => {
  const dir = await tmpDir(), s = oneMachine(); let t = 1_000_000;
  const m = createMachines({ now: () => t }); m.useDataDir(dir);
  assert.equal((await m.agents(s.daemon, "laptop")).body.agents.length, 1);
  t += AGENTS_MS + 1; s.batch = "slow"; s.nodes = "fails";   // a slow batch, then every rig's own read refused (not a timeout)
  const r = await m.agents(s.daemon, "laptop");
  assert.equal(r.body.agents.length, 1, `the last agents, kept: ${JSON.stringify(r.body)}`); assert.equal(typeof r.body.readAt, "string", "dated");
  assert.equal(r.body.slow, undefined, "not slow: nothing timed out");
  assert.equal((await savedOf(dir)).laptop.value.agents.length, 1, "never overwritten on disk with no agents");
  // CONTROL: one rig reached and one not is a good read that names the other as unread.
  const two = oneMachine(); two.seats = ["lead@team"]; let n = 0;
  const d = async (p) => (/^\/api\/rigs\/(r1|rlab)\/nodes\?/.test(p) && n++ > 0 ? { status: 502, body: { error: "remote_read_failed", hostId: "laptop", failureClass: "remote-error" } }
    : p.startsWith("/api/ps?") ? { status: 200, body: [{ rigId: "r1", name: "team", rigName: "team" }, { rigId: "rlab", name: "lab", rigName: "lab" }] } : two.daemon(p));
  const g = await createMachines({ now: () => t }).agents(d, "laptop");
  assert.equal(g.body.agents.length, 1); assert.deepEqual(g.body.unreadRigs, ["lab"]);
});

test("each machine's saved time keeps its own clock: one machine's save never holds another's newer read back", async () => {
  const dir = await tmpDir(); let t = 1_000_000;
  const hosts = [{ id: "laptop", transport: "http", url: "http://laptop:7433", name: "laptop", status: "reachable" },
    { id: "office", transport: "http", url: "http://office:7433", name: "office", status: "reachable" }];
  const daemon = async (p) => {
    if (p === "/api/hosts") return { status: 200, body: { hosts } };
    if (p.startsWith("/api/rigs/nodes")) return { status: 404, body: null };
    if (p.startsWith("/api/ps?")) return { status: 200, body: [{ rigId: "r1", name: "team", rigName: "team" }] };
    if (p.includes("/nodes")) { const who = p.includes("host=office") ? "office" : "laptop"; return { status: 200, body: [{ nodeId: `n-${who}`, canonicalSessionName: `lead@${who}`, nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", logicalId: "x.lead" }] }; }
    return { status: 404, body: null };
  };
  const m = createMachines({ now: () => t }); m.useDataDir(dir);
  await m.agents(daemon, "laptop"); await m.agents(daemon, "office");
  t += 60 * 60_000; await m.agents(daemon, "office");             // office: read again an hour later, written (its own clock)
  t += 60_000; await m.agents(daemon, "laptop");                // laptop: its first read in an hour, a minute after office's write
  const saved = await savedOf(dir);
  assert.equal(saved.laptop.at, t, "the laptop's newer read is written, whatever another machine's clock says");
  assert.equal(saved.office.at, t - 60_000);
  // A restart in that window: the laptop, now unreachable, still shows its agents, dated from its own latest read (not an hour earlier).
  hosts[0].status = "unreachable"; t += 60_000;
  const r = createMachines({ now: () => t }); r.useDataDir(dir);
  const after = await r.agents(async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts } } : { status: 502, body: { error: "remote_read_failed", hostId: "laptop", failureClass: "unreachable" } }), "laptop");
  assert.equal(after.body.agents.length, 1, JSON.stringify(after.body)); assert.equal(after.body.readAt, new Date(t - 60_000).toISOString());
});

test("CONTROL: a machine whose listing is truly empty is a good empty read, saved as such", async () => {
  const dir = await tmpDir(), s = oneMachine(); let t = 1_000_000;
  const m = createMachines({ now: () => t }); m.useDataDir(dir);
  assert.equal((await m.agents(s.daemon, "laptop")).body.agents.length, 1);
  t += AGENTS_MS + 1; s.seats = [];   // the machine answers with no rigs at all
  const r = await m.agents(s.daemon, "laptop");
  assert.deepEqual(r.body.agents, []); assert.equal(r.body.why, undefined, JSON.stringify(r.body));
  assert.deepEqual((await savedOf(dir)).laptop.value.agents, []);
});
