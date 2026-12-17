// Sign-ins on the fleet's other machines (server/places/signins.mjs): each paired machine's agents waiting for Claude or Codex, where that
// machine's own sign-in is (its page, its ssh step), and honest states: fresh, kept (as of its last read), unreadable. Only names, seat ids,
// the attach command and the app leave; nothing signs in across machines.
import test from "node:test";
import assert from "node:assert/strict";
import { createSignins, needsOf } from "../server/places/signins.mjs";

const agent = (name, extra = {}) => ({ id: `m:x:${name}@r`, seat: `${name}@r`, name, signinNeeded: null, model: "secret-model-field", ...extra });
function call(machines) {
  const h = createSignins({ machines });
  return async () => { let out; await h({ method: "GET" }, null, { path: "/", daemon: { get: async () => null }, json: (s, b) => { out = b; } }); return out; };
}

test("each machine's waiting agents by app, its page and ssh; kept and unreadable said, never 'all signed in' for an unread machine", async () => {
  const machines = {
    machines: async () => ({ machines: [{ id: "box-02", name: "BOX-02" }, { id: "station-a", name: "Station A" }, { id: "hv", name: "HV" }, { id: "../x", name: "bad" }] }),
    agents: async (_get, id) => id === "box-02" ? { status: 200, body: { machine: { id, name: "BOX-02", page: "https://box-02.example.test", ssh: "ssh ops@box-02" }, agents: [
        agent("lead", { signinNeeded: "claude", attach: "tmux attach -t lead@r" }), agent("qa", { signinNeeded: "claude" }), agent("impl", { signinNeeded: "codex" }), agent("ok")] } }
      : id === "station-a" ? { status: 200, body: { machine: { id, name: "Station A" }, agents: [agent("a")], readAt: "2026-12-09T04:00:00Z", why: "Station A couldn't be reached just now." } }
      : null,
  };
  const b = await call(machines)();
  assert.equal(b.ok, true);
  assert.deepEqual(b.machines.map((m) => [m.id, m.state]), [["box-02", "fresh"], ["station-a", "kept"], ["hv", "unreadable"]], "an id outside the host-id shape is never read");
  const o = b.machines[0];
  assert.deepEqual([o.page, o.ssh], ["https://box-02.example.test", "ssh ops@box-02"]);
  assert.deepEqual(o.needs, [{ app: "claude", agents: [{ name: "lead", seat: "lead@r", attach: "tmux attach -t lead@r" }, { name: "qa", seat: "qa@r" }] }, { app: "codex", agents: [{ name: "impl", seat: "impl@r" }] }]);
  assert.equal(b.machines[1].readAt, "2026-12-09T04:00:00Z");
  assert.deepEqual(b.machines[2].needs, []);
  assert.doesNotMatch(JSON.stringify(b), /secret-model-field/, "only the listed fields leave");
});

test("no machine list: says so; needsOf ignores anything but Claude and Codex", async () => {
  const b = await call({ machines: async () => ({ machines: [], why: "list" }), agents: async () => null })();
  assert.equal(b.ok, false);
  assert.deepEqual(needsOf([{ seat: "a@r", name: "a", signinNeeded: "gemini" }, null]), []);
});

test("with machines.mjs's own answers: a machine it can't reach (nothing kept) is unreadable, one rig unread is partial; never 'All signed in'", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  const real = createMachines({ now: () => 1_000_000 });
  const node = (seat, extra = {}) => ({ nodeId: `n-${seat}`, canonicalSessionName: seat, nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", logicalId: `dev.${seat.split("@")[0]}`, ...extra });
  const daemon = async (p) => {
    const u = new URL(p, "http://x"), host = u.searchParams.get("host");
    if (u.pathname === "/api/hosts") return { status: 200, body: { hosts: [{ id: "down", transport: "http", url: "http://down:7433", name: "Down box", status: "unreachable" }, { id: "half", transport: "http", url: "http://half:7433", name: "Half box", status: "reachable" }] } };
    if (host === "down") return { status: 502, body: { error: "remote_read_failed", failureClass: "unreachable" } };
    if (u.pathname === "/api/ps") return { status: 200, body: [{ rigId: "r1", name: "shop", rigName: "shop" }, { rigId: "r2", name: "lab", rigName: "lab" }] };
    if (u.pathname === "/api/rigs/r1/nodes") return { status: 200, body: [node("lead@shop")] };
    return { status: 502, body: { error: "remote_read_failed" } };
  };
  const h = createSignins({ machines: real });
  let out; await h({ method: "GET" }, null, { path: "/", daemon: { get: daemon }, json: (s, b) => { out = b; } });
  const by = Object.fromEntries(out.machines.map((m) => [m.id, m]));
  assert.equal(by.down.state, "unreadable", JSON.stringify(by.down));
  assert.deepEqual([by.half.state, by.half.unread], ["partial", ["lab"]]);
});

test("a seat that isn't running keeps Core's last sign-in state, but nothing waits on it: not counted", async () => {
  const { needsOf } = await import("../server/places/signins.mjs");
  const row = (seat, state) => ({ seat, name: seat.split("@")[0], state, activity: "needs-input", needsInput: "sign_in", signinNeeded: "claude", ...(state === "running" ? { attach: `tmux -L core attach -t ${seat}` } : {}) });
  // As Core reports a rig taken down after its seat waited at Claude's login: state stopped, signinNeeded still claude.
  for (const st of ["stopped", "exited", "detached"]) assert.deepEqual(needsOf([row("build-a@shop", st)]), [], st);
  assert.deepEqual(needsOf([row("build-a@shop", "stopped"), row("check-a@shop", "running")]).map((n) => [n.app, n.agents.map((a) => a.seat)]), [["claude", ["check-a@shop"]]]);
  assert.deepEqual(needsOf([row("lead@k", "starting")]).map((n) => n.agents.length), [1], "a seat starting up still waits");
});
