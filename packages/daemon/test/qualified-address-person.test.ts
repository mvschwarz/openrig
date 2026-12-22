// An agent's full address (pod-seat@rig@location) names that agent on its machine. When the text before its first "@" matches
// a person registered here, it still isn't that person: a park on it stays a wait on that agent and asks no one here, and it
// never stands in for the person. A person's own address, a two-part alias, and a name qualified by this machine's own id read
// as before.
import { describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createDaemon } from "../src/startup.js";
import { addHumanFragment, loadHumanRegistry, resolveRegisteredHumanAddress } from "../src/domain/gateway/human-registry.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { feedPerspective } from "../src/domain/feed-perspective.js";
import { OPENRIG_HOME } from "../src/openrig-compat.js";

const person = (id: string) => ({ entityId: id, class: "human", displayName: id, address: `${id}@external`,
  connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: `vault://slack/${id}`, role: "primary", handle: `U${id.toUpperCase()}` }],
  prefs: { deliveryClass: "B" } });

async function fixture() {
  const daemon = await createDaemon({ cmuxFactory: async () => { throw Object.assign(new Error("no socket"), { code: "ENOENT" }); }, tmuxExec: async () => "" });
  const { app, deps } = daemon;
  // One bound seat, so an address with no binding classifies as it does on a running daemon.
  daemon.db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-lead', 'lead')").run();
  daemon.db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-lead', 'rig-lead', 'lead', 'claude-code', '/tmp')").run();
  daemon.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-lead', 'node-lead', 'lead@lead', 'running', '2026-12-20 09:00:00')").run();
  daemon.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-lead', 'node-lead', 'tmux', 'lead@lead', '%1')").run();
  expect(addHumanFragment(person("sam"), OPENRIG_HOME)).toMatchObject({ ok: true });
  expect(addHumanFragment(person("alex"), OPENRIG_HOME)).toMatchObject({ ok: true });
  const post = (path: string, body: Record<string, unknown>, sender = "lead@lead") => app.request(path, {
    method: "POST", headers: { "content-type": "application/json", "x-openrig-session": sender }, body: JSON.stringify(body) });
  const registry = () => loadHumanRegistry(OPENRIG_HOME);
  const alertFor = async (qitemId: string) => (await makeQueuePorts(deps.queueRepo, { loadHumanRegistry: registry }).listHumanAlerts({}))
    .find((alert) => (alert as { qitemId: string }).qitemId === qitemId) as { destinationSession: string | null } | undefined;
  const lastNotice = (qitemId: string) => {
    const transition = deps.queueRepo.transitionLog.listForQitem(qitemId).at(-1)!;
    return { kind: transition.ownerNotificationKind ?? null, level: transition.ownerNotificationLevel ?? null };
  };
  const close = () => {
    vi.restoreAllMocks(); daemon.eventLoopMonitor.stop(); daemon.contextMonitor.stop();
    deps.seatActivityService?.stop(); daemon.db.close();
    rmSync(join(OPENRIG_HOME, "gateway"), { recursive: true, force: true });
  };
  return { deps, post, registry, alertFor, lastNotice, close };
}

describe("a full agent address whose first part is a registered person's id", () => {
  it("never resolves to that person; the person's address, a two-part alias and this machine's own qualifier do", async () => {
    const f = await fixture();
    try {
      const loaded = f.registry();
      expect(loaded.ok).toBe(true);
      const entities = loaded.ok ? loaded.entities : [];
      const resolve = (name: string) => resolveRegisteredHumanAddress(name, entities, "host-a");
      // Red before: the two names at host-b resolved to sam@external.
      expect(resolve("sam@team@host-b")).toBeNull();
      expect(resolve("sam@external@host-b")).toBeNull();
      expect(resolve("dev-build@team@host-b")).toBeNull();
      expect(resolve("sam@external")).toBe("sam@external");
      expect(resolve("sam@client3")).toBe("sam@external");
      expect(resolve("sam@client3@host-a")).toBe("sam@external");
      expect(resolve("sam@external@host-a")).toBe("sam@external");
    } finally { f.close(); }
  });

  it("a park on it stays a wait on that agent: no person's ask, alert or Feed item; a park on the person still asks them", async () => {
    const f = await fixture();
    try {
      const make = async () => {
        const res = await f.post("/api/queue/create", { destinationSession: "lead@lead", body: "work", summary: "work", nudge: false });
        expect(res.status).toBe(201);
        return (await res.json() as { qitemId: string }).qitemId;
      };
      const onAgent = await make();
      const onPerson = await make();
      const agentPark = await f.post(`/api/queue/${onAgent}/update`, { state: "blocked", blockedOn: "sam@team@host-b", summary: "waiting on that agent" });
      const personPark = await f.post(`/api/queue/${onPerson}/update`, { state: "blocked", blockedOn: "sam@external", summary: "waiting on Sam" });
      expect(agentPark.status).toBe(200);
      expect(personPark.status).toBe(200);
      const parked = await agentPark.json() as { blockedOn: string; advisories?: Array<{ code: string }> };
      expect(parked.blockedOn).toBe("sam@team@host-b");
      expect(parked.advisories?.map((advisory) => advisory.code)).toContain("blocker_no_local_item");
      const samsFeed = feedPerspective(f.deps.queueRepo, "sam");
      // Red before: a human-required ALERT to sam@external, and the park in Sam's Feed.
      expect(f.lastNotice(onAgent).kind).toBeNull();
      expect(await f.alertFor(onAgent)).toBeUndefined();
      expect(samsFeed.inView("sam@team@host-b")).toBe(false);
      expect(f.deps.queueRepo.isPersonAddress("sam@team@host-b")).toBe(false);
      // The ordinary local person is still asked.
      expect(f.lastNotice(onPerson)).toEqual({ kind: "human-required", level: "ALERT" });
      expect(await f.alertFor(onPerson)).toMatchObject({ destinationSession: "sam@external" });
      expect(samsFeed.inView("sam@external")).toBe(true);
    } finally { f.close(); }
  });

  it("isn't taken for the person by the answer and ask-back helpers", async () => {
    const f = await fixture();
    try {
      const res = await f.post("/api/queue/create", { destinationSession: "alex@external", humanIntent: "decision", body: "Approve?", summary: "an ask", nudge: false });
      expect(res.status).toBe(201);
      const ask = f.deps.queueRepo.getById((await res.json() as { qitemId: string }).qitemId)!;
      // Red before: each of the first three read sam@team@host-b, or sam's address at host-b, as the registered Sam.
      expect(f.deps.queueRepo.answersAsk(ask, "sam@team@host-b")).toBe(false);
      expect(f.deps.queueRepo.answersAsk(ask, "sam@external@host-b")).toBe(false);
      expect(f.deps.queueRepo.askedSomeoneElse("sam@team@host-b", "alex@external")).toBeNull();
      expect(f.deps.queueRepo.reachablePerson("sam@team@host-b")).toBeNull();
      // The registered person and a two-part alias read as before.
      expect(f.deps.queueRepo.answersAsk(ask, "sam@external")).toBe(true);
      expect(f.deps.queueRepo.askedSomeoneElse("sam@external", "alex@external")).toBe("alex@external");
      expect(f.deps.queueRepo.reachablePerson("sam@client3")).toBe("sam@external");
    } finally { f.close(); }
  });
});
