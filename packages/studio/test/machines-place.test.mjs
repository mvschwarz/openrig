// The machines place server (server/places/machines.mjs) through the real host, against a fake daemon that answers as Core
// does: GET /api/hosts (routes/hosts.ts: { ownName, selected, hosts: [{ id, transport, url, bearer_file?, selected, status }] }) and the
// read-through (?host=<id> on /api/ps and /api/rigs/<rigId>/nodes). Invented machines and seats only.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { createMachines, agentOf, serviceOf, stepText, sshOf, nodeState, pageOf, nameOf, WORDS, AGENTS_MS, KEEP_MS } from "../server/places/machines.mjs";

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
    if (u.pathname === "/api/ps" && host) {
      if (state.down.has(host)) return ok({ error: "remote_read_failed", hostId: host, failureClass: "unreachable" }, 502);
      return ok(state.rigs[host] ?? []);
    }
    const nm = /^\/api\/rigs\/([^/]+)\/nodes$/.exec(u.pathname);
    if (nm && host) {
      const rig = decodeURIComponent(nm[1]);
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
  assert.deepEqual(r.body, { machines: [{ id: "laptop", name: "Unnamed machine", unnamed: true, reach: "reachable" }, { id: "hosted-2", name: "Unnamed machine", unnamed: true, reach: "unreachable" }] });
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
  assert.deepEqual(r.body.machine, { id: "laptop", name: "laptop" }, "no name from Core and two rigs: the id it was paired under, as the Agents tree names it");
  assert.deepEqual(r.body.agents.map((a) => [a.id, a.name, a.rig, a.app, a.state]), [
    ["m:laptop:builder@team", "builder", "team", "claude-code", "running"],
    ["m:laptop:checker@team", "checker", "team", "codex", "detached"],
    ["m:laptop:scout@lab", "scout", "lab", "claude-code", "stopped"]]);
  // An infrastructure node (a terminal or service seat) is never an agent: it comes back apart, as a service, for the tree alone.
  assert.deepEqual(r.body.services.map((x) => [x.id, x.name, x.rig, x.state]), [["m:laptop:daemon@team", "daemon", "team", "unknown"]]);
  assert.ok(!r.body.agents.some((a) => a.seat === "daemon@team"));
  assert.ok(seen.some((x) => x.path === "/api/ps?host=laptop"));
  assert.ok(seen.some((x) => x.path === "/api/rigs/r%202%2Fx/nodes?host=laptop"), "a rig id is encoded, never a path of its own");
  assert.ok(seen.filter((x) => x.path.includes("host=")).every((x) => !/\/(queue|files|transport|sessions)\//.test(x.path)), "reads only the read-through's agent paths");
  const remote = () => seen.filter((x) => x.path.includes("host=")).length;
  const n = remote(); await get("/api/places/machines/laptop/agents"); assert.equal(remote(), n, "reused within 5 s");
});

test("an unreachable machine: its last good agents for 10 minutes, marked; then it says so; a rig that fails is named", async (t) => {
  const s = state(), { get } = await serve(t, s);
  await get("/api/places/machines/laptop/agents");
  s.down.add("laptop"); s.t += AGENTS_MS + 1;
  const a = await get("/api/places/machines/laptop/agents");
  assert.equal(a.body.agents.length, 3); assert.equal(a.body.why, WORDS.lastSeen("laptop"), "the tree's name for it, never 'That machine'"); assert.match(a.body.readAt, /^\d{4}-\d\d-\d\dT/);
  s.t += KEEP_MS;
  const b = await get("/api/places/machines/laptop/agents");
  assert.deepEqual(b.body.agents, []); assert.equal(b.body.why, WORDS.unreachable("laptop"));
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

test("a machine's own page: an https origin from the entry's notes, and nothing else ever leaves", async (t) => {
  assert.equal(pageOf("added machine (order job); page https://added.example.test"), "https://added.example.test");
  assert.equal(pageOf("page https://added.example.test:8443"), "https://added.example.test:8443");
  for (const bad of ["page http://added.example.test", "page https://added.example.test/evil", "page javascript:alert(1)", "page https://Added.Example.test",
    "a page https://x.example.test", "no page here", "", null]) assert.equal(pageOf(bad), null, String(bad));
  const s = state(); HOSTS.push({ id: "added-1", transport: "http", url: "https://d-added.example.test", notes: "added machine (order job); page https://added.example.test", status: "reachable" });
  t.after(() => HOSTS.pop());
  const { get } = await serve(t, s);
  const r = await get("/api/places/machines/");
  assert.deepEqual(r.body.machines.find((m) => m.id === "added-1"), { id: "added-1", name: "Unnamed machine", unnamed: true, reach: "reachable", page: "https://added.example.test" });
  assert.equal(r.body.machines.find((m) => m.id === "hosted-2").page, undefined, "a note without a page is never shown");
  assert.doesNotMatch(JSON.stringify(r.body), /private note|order job|d-added/);
  const a = await get("/api/places/machines/added-1/agents");
  assert.deepEqual(a.body.machine, { id: "added-1", name: "added-1", page: "https://added.example.test" });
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
  assert.deepEqual([byId("m-core-null").name, byId("m-core-null").unnamed], ["Unnamed machine", true], "null: as before (the pages use the tree's fallback)");
});

test("a machine reads by the name the order job noted, else 'Unnamed machine' (never its id); plain text only", async (t) => {
  assert.equal(nameOf("added machine (order job); page https://added.example.test; name Northwind machine"), "Northwind machine");
  assert.equal(nameOf("added machine (order job); name Workshop's machine; page https://added.example.test"), "Workshop's machine");
  for (const bad of ["no name here", "a name Northwind", "name ", "name    ", `name ${"x".repeat(61)}`, "name bad\u0007bell", "", null]) assert.equal(nameOf(bad), null, String(bad));
  assert.equal(nameOf("name <img src=x onerror=alert(1)>"), "<img src=x onerror=alert(1)>", "kept as text; the page draws it as text");
  const s = state(); HOSTS.push({ id: "m-6gkyk43njzhy2vuw", transport: "http", url: "https://d-added.example.test", notes: "added machine (order job); page https://added.example.test; name Workshop machine", status: "reachable" });
  t.after(() => HOSTS.pop());
  const { get } = await serve(t, s);
  const r = await get("/api/places/machines/");
  assert.deepEqual(r.body.machines.find((m) => m.id === "m-6gkyk43njzhy2vuw"), { id: "m-6gkyk43njzhy2vuw", name: "Workshop machine", reach: "reachable", page: "https://added.example.test" });
  assert.equal(r.body.machines.find((m) => m.id === "hosted-2").name, "Unnamed machine", "no name note: Unnamed machine, never the id");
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
  assert.equal((await read(null)).machines[0].name, "Unnamed machine", "nothing known yet: nothing kept");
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
test("Needs you says the name the card says: an id-equal Core name is named there too; a dial-in machine and a nameless one are as before", async () => {
  const m = createMachines({ now: () => 1_000_000 });
  const daemon = async () => ({ status: 200, body: { hosts: [
    { id: "lab", transport: "http", url: "http://lab:7433", name: "lab", status: "reachable" },
    { id: "office-box", transport: "reverse", status: "reachable", link: { state: "connected" } },
    { id: "bare", transport: "http", url: "http://bare:7433", status: "reachable" }] } });
  const r = await m.machines(daemon);
  assert.deepEqual(r.machines.map((x) => [x.id, x.name, x.unnamed ?? false]), [["lab", "lab", false], ["office-box", "office-box", false], ["bare", "Unnamed machine", true]],
    "the card: the id-equal Core name shows, a dial-in machine is named, a nameless one isn't");
  assert.deepEqual([...m.names(daemon)], [["lab", "lab"], ["office-box", "office-box"]],
    "Needs you: the card's name for the id-equal one; the dial-in machine kept; neither a name nor one rig left out, as before");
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

// Any Studio shows the whole team: the network's machines this Core has no route to yet are listed apart (unrouted), one per machine, so
// only Agents shows them (with what the network knows) and no reader asks for their agents through an id that can't route.
test("unrouted: the network's machines with no route from here, apart from the machines, named and kinded, once each; never an address", async (t) => {
  const s = state();
  s.hosts = [...HOSTS.map((h) => (h.id === "laptop" ? { ...h, machineId: "host-laptop1" } : h)),
    { id: "directory:host-aa25b3a4", machineId: "host-aa25b3a4", name: "Hosted machine 1", transport: null, status: "unrouted", terminal: false,
      directory: [{ networkId: "net1", kind: "hosted", displayName: "Hosted machine 1", self: false }] },
    { id: "directory:vps-1", machineId: "vps-1", name: "Rosa's VPS", transport: null, status: "unrouted", directory: [{ networkId: "net1", kind: "own", displayName: "Rosa's VPS" }] },
    { id: "directory:vps-1", machineId: "vps-1", name: "Rosa's VPS", transport: null, status: "unrouted", directory: [{ networkId: "net1", kind: "own" }] },
    { id: "directory:host-laptop1", machineId: "host-laptop1", name: "laptop", transport: null, status: "unrouted", directory: [] },
    { id: "directory:me", machineId: "me", name: "This one", transport: null, status: "unrouted", self: true },
    { id: "directory:bad id", machineId: "bad id", name: "x", transport: null, status: "unrouted" },
    { id: "directory:host-n0name", machineId: "host-n0name", name: "", transport: null, status: "unrouted" }];
  const { get, seen } = await serve(t, s);
  const r = await get("/api/places/machines/");
  assert.deepEqual(r.body.unrouted, [
    { id: "host-aa25b3a4", machineId: "host-aa25b3a4", name: "Hosted machine 1", kind: "hosted" },
    { id: "vps-1", machineId: "vps-1", name: "Rosa's VPS", kind: "own" },
    { id: "host-n0name", machineId: "host-n0name", name: "Unnamed machine", unnamed: true, kind: "own" }]);
  assert.equal(r.body.machines.some((m) => m.machineId === "host-aa25b3a4" || m.id === "vps-1"), false, "not among the machines whose agents are read");
  assert.equal(JSON.stringify(r.body.unrouted).includes("http"), false, "never an address");
  assert.equal(seen.some((x) => x.path.includes("host-aa25b3a4") || x.path.includes("vps-1")), false, "nothing read through them");
});
test("unrouted: absent when every network machine has a route (or there's no directory)", async (t) => {
  const { get } = await serve(t, state());
  assert.equal("unrouted" in (await get("/api/places/machines/")).body, false);
});

// The unrouted list follows the same network rule as the Hosted names: with directories for several networks, only the machines of the
// network this Studio shows (a machine in that network and another is listed); one network, or the shown one unknown: all, as before.
test("unrouted: only the shown network's machines when Core holds directories for several; otherwise all", async () => {
  const { createMachines: make } = await import("../server/places/machines.mjs");
  const hosts = [{ id: "directory:h1", machineId: "h1", name: "Hosted machine 1", transport: null, status: "unrouted", directory: [{ networkId: "neta", kind: "hosted", displayName: "Hosted machine 1" }] },
    { id: "directory:m2", machineId: "m2", name: "June's mac", transport: null, status: "unrouted", directory: [{ networkId: "netb", kind: "own", displayName: "June's mac" }] },
    { id: "directory:both", machineId: "both", name: "Shared box", transport: null, status: "unrouted", directory: [{ networkId: "netb", kind: "own" }] },
    { id: "directory:both", machineId: "both", name: "Shared box", transport: null, status: "unrouted", directory: [{ networkId: "neta", kind: "own" }] },
    { id: "directory:loose", machineId: "loose", name: "No network said", transport: null, status: "unrouted", directory: [] }];
  const handle = make({ now: () => 1 });
  const call = async (deskNetwork) => { let out; await handle({ method: "GET" }, null, { path: "/", cfg: {}, daemon: async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts } } : { status: 404, body: null }), deskNetwork, json: (s, b) => { out = JSON.parse(JSON.stringify(b)); } }); return out; };
  const ids = (/** @type {any} */ v) => (v.unrouted ?? []).map((/** @type {any} */ m) => m.id);
  assert.deepEqual(ids(await call(async () => "neta")), ["h1", "both"], "network A's machines only: never B's, nor one no network claims");
  assert.deepEqual(ids(await call(async () => "netb")), ["m2", "both"]);
  // The shown network not established (its lookup failed, timed out or isn't offered) or not among Core's: none, never every network's.
  assert.deepEqual(ids(await call(async () => null)), [], "unknown: withheld");
  assert.deepEqual(ids(await call(async () => { throw new Error("hub down"); })), [], "a failed lookup: withheld");
  assert.deepEqual(ids(await call(async () => "other")), [], "an id not among them: withheld");
  assert.deepEqual(ids(await call(undefined)), []);
  // The Hosted names keep their fallback (names only, as before).
  assert.deepEqual((await call(async () => null)).hostedInNetwork, ["Hosted machine 1"]);
});

// A network that holds only this machine is one of Core's networks too: its records are Core's self, and every network is in its
// top-level networks. Showing that network lists none of another network's machines.
test("unrouted: a network that holds only this machine counts, so its Studio lists no other network's machines", async () => {
  const { createMachines: make } = await import("../server/places/machines.mjs");
  const hosts = [{ id: "directory:m2", machineId: "m2", name: "June's mac", transport: null, status: "unrouted", directory: [{ networkId: "netb", kind: "own" }] }];
  for (const body of [{ hosts, networks: [{ id: "neta" }, { id: "netb" }] }, { hosts, self: { id: "me", machineId: "me", directory: [{ networkId: "neta", kind: "own", self: true }] } }]) {
    const handle = make({ now: () => 1 });
    const call = async (desk) => { let out; await handle({ method: "GET" }, null, { path: "/", cfg: {}, daemon: async (p) => (p === "/api/hosts" ? { status: 200, body } : { status: 404, body: null }), deskNetwork: async () => desk, json: (s, b) => { out = JSON.parse(JSON.stringify(b)); } }); return out; };
    assert.equal("unrouted" in (await call("neta")), false, "network A shows none of B's machines");
    assert.deepEqual((await call("netb")).unrouted.map((/** @type {any} */ m) => m.id), ["m2"]);
  }
});

// The network directory's machine ids run to 128 characters (Core's directory contract); the listed id is the directory's, not a route alias.
test("unrouted: a directory id up to 128 characters is listed; longer, or not an id, is not", async () => {
  const { createMachines: make } = await import("../server/places/machines.mjs");
  const long = "a".repeat(128), over = "b".repeat(129);
  const hosts = [long, over].map((id) => ({ id: `directory:${id}`, machineId: id, name: "Avery's box", transport: null, status: "unrouted", directory: [{ networkId: "neta", kind: "own" }] }));
  let out; await make({ now: () => 1 })({ method: "GET" }, null, { path: "/", cfg: {}, daemon: async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts } } : { status: 404, body: null }), json: (s, b) => { out = JSON.parse(JSON.stringify(b)); } });
  assert.deepEqual(out.unrouted.map((/** @type {any} */ m) => m.id), [long]);
});

// A good read served again from the server's short cache says when it was read (readTime), so a later failure's "Showing what it had at"
// names that read, not the moment it was served.
test("a machine's agents say when they were read, also when served again from the cache", async (t) => {
  const s = state();
  const { get } = await serve(t, s);
  const first = await get("/api/places/machines/laptop/agents");
  assert.equal(first.body.readTime, new Date(s.t).toISOString());
  const at = s.t; s.t += 5_000;
  const again = await get("/api/places/machines/laptop/agents");
  assert.equal(again.body.readTime, new Date(at).toISOString(), "the first read's time");
  assert.equal("readAt" in again.body, false, "a good read is no kept one");
});

// Past the list's 20 machines, a listed machine's later directory entries still count: one listed first for network B, whose entry for
// network A comes after 20 others, is listed for A too.
test("unrouted: a listed machine's networks come from all of its entries, even past the 20 listed", async () => {
  const { createMachines: make } = await import("../server/places/machines.mjs");
  const many = Array.from({ length: 21 }, (_, n) => ({ id: `directory:b${n}`, machineId: `b${n}`, name: `Box ${n}`, transport: null, status: "unrouted", directory: [{ networkId: "netb", kind: "own" }] }));
  const hosts = [many[0], ...many.slice(1), { id: "directory:b0", machineId: "b0", name: "Box 0", transport: null, status: "unrouted", directory: [{ networkId: "neta", kind: "own" }] }];
  const handle = make({ now: () => 1 });
  let out; await handle({ method: "GET" }, null, { path: "/", cfg: {}, daemon: async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts } } : { status: 404, body: null }), deskNetwork: async () => "neta", json: (s, b) => { out = JSON.parse(JSON.stringify(b)); } });
  assert.deepEqual((out.unrouted ?? []).map((/** @type {any} */ m) => m.id), ["b0"]);
});

// The 20 listed are the shown network's 20: other networks' machines earlier in Core's list never use up its slots.
test("unrouted: the 20-machine limit applies after the shown network is chosen", async () => {
  const { createMachines: make } = await import("../server/places/machines.mjs");
  const box = (/** @type {string} */ id, /** @type {string} */ net) => ({ id: `directory:${id}`, machineId: id, name: `Box ${id}`, transport: null, status: "unrouted", directory: [{ networkId: net, kind: "own" }] });
  const hosts = [...Array.from({ length: 21 }, (_, n) => box(`b${n}`, "netb")), box("a0", "neta"), box("a1", "neta")];
  const call = async (/** @type {any} */ desk, list = hosts) => { const handle = make({ now: () => 1 }); let out;
    await handle({ method: "GET" }, null, { path: "/", cfg: {}, daemon: async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts: list } } : { status: 404, body: null }), deskNetwork: desk, json: (s, b) => { out = JSON.parse(JSON.stringify(b)); } });
    return out; };
  assert.deepEqual((await call(async () => "neta")).unrouted.map((/** @type {any} */ m) => m.id), ["a0", "a1"], "network A's machines, though B's 21 came first");
  assert.equal((await call(async () => "netb")).unrouted.length, 20, "still at most 20");
  assert.equal((await call(undefined, hosts.slice(0, 21))).unrouted.length, 20, "one network: at most 20");
});

// A name the shown network gives two machines is said to be shared, even when the limit leaves one of them out: the client then never
// places an agent under the one it got by that name.
test("unrouted: a name two of the shown network's machines share is marked, even when the limit leaves one out", async () => {
  const { createMachines: make } = await import("../server/places/machines.mjs");
  const box = (/** @type {string} */ id, /** @type {string} */ net, name = `Box ${id}`) => ({ id: `directory:${id}`, machineId: id, name, transport: null, status: "unrouted", directory: [{ networkId: net, kind: "own" }] });
  const call = async (/** @type {any[]} */ list, /** @type {any} */ desk) => { const handle = make({ now: () => 1 }); let out;
    await handle({ method: "GET" }, null, { path: "/", cfg: {}, daemon: async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts: list } } : { status: 404, body: null }), deskNetwork: desk, json: (s, b) => { out = JSON.parse(JSON.stringify(b)); } });
    return out; };
  const one = [box("t0", "neta", "Twin"), ...Array.from({ length: 19 }, (_, n) => box(`a${n}`, "neta")), box("t1", "neta", "twin")];
  const got = (await call(one, undefined)).unrouted;
  assert.equal(got.length, 20); assert.equal(got.some((/** @type {any} */ m) => m.id === "t1"), false, "the second Twin is past the limit");
  assert.equal(got.find((/** @type {any} */ m) => m.id === "t0").sharedName, true, "the first Twin's name is marked shared");
  assert.equal(got.filter((/** @type {any} */ m) => m.sharedName).length, 1, "no other machine is marked");
  const two = [...one, box("b0", "netb", "Twin")];
  const shown = (await call(two, async () => "neta")).unrouted;
  assert.equal(shown.find((/** @type {any} */ m) => m.id === "t0").sharedName, true, "with several networks: the shown network's names");
  const alone = (await call([box("t0", "neta", "Twin"), box("b0", "netb", "Twin")], async () => "neta")).unrouted;
  assert.equal(alone[0].sharedName, undefined, "another network's Twin doesn't make it shared");
});

// The kind (Hosted or own) is the shown network's: a machine Hosted only in another network reads as own here.
test("unrouted: a machine's kind comes from the shown network's records", async () => {
  const { createMachines: make } = await import("../server/places/machines.mjs");
  const hosts = [{ id: "directory:m1", machineId: "m1", name: "Box", transport: null, status: "unrouted", directory: [{ networkId: "neta", kind: "own" }, { networkId: "netb", kind: "hosted" }] }];
  const call = async (/** @type {any} */ desk) => { const handle = make({ now: () => 1 }); let out;
    await handle({ method: "GET" }, null, { path: "/", cfg: {}, daemon: async (p) => (p === "/api/hosts" ? { status: 200, body: { hosts } } : { status: 404, body: null }), deskNetwork: desk, json: (s, b) => { out = JSON.parse(JSON.stringify(b)); } });
    return out; };
  assert.equal((await call(async () => "neta")).unrouted[0].kind, "own", "own in the shown network");
  assert.equal((await call(async () => "netb")).unrouted[0].kind, "hosted");
});
