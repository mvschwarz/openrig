// A handover starts its successor on a reserved occupant generation, which the seat registers only when the handover
// commits. Until then, and for good if the handover fails or is recovered later, the successor's SessionStart must not
// move the seat's resume target: the seat keeps resuming the conversation it had. Claude's hooks were held this way
// (#2341); a Codex successor's are held by the same check. The shipped relay builds each post from a synthetic
// SessionStart stdin; the real activity route and SQLite registry receive it.
import { createRequire } from "node:module";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { activityRoutes } from "../src/routes/activity.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const relay = createRequire(import.meta.url)(path.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs")) as {
  buildSessionIdentityPayload(p: unknown, env: Record<string, string>): Record<string, unknown> | null;
};
type Runtime = "codex" | "claude-code";
const name = "dev-impl@rig-a";
// The conversation the seat has, the successor's, and the one a /clear in the successor starts.
const ids: Record<Runtime, { saved: string; incoming: string; cleared: string; type: string }> = {
  codex: { saved: "019a136b-0000-7000-8000-000000000001", incoming: "01a136b4-b45d-75d0-8986-5c27cb403397",
    cleared: "01a136b4-c000-7000-8000-000000000003", type: "codex_id" },
  "claude-code": { saved: "11111111-1111-4111-8111-111111111111", incoming: "22222222-2222-4222-8222-222222222222",
    cleared: "33333333-3333-4333-8333-333333333333", type: "claude_id" },
};

/** A running seat of `runtime` whose registered occupant has saved conversation `saved`. */
function seat(runtime: Runtime) {
  const db = createAllMigrationsTestDb();
  const rigRepo = new RigRepository(db), registry = new SessionRegistry(db), eventBus = new EventBus(db);
  const rig = rigRepo.createRig("rig-a");
  const node = rigRepo.addNode(rig.id, "dev.impl", { runtime, cwd: "/work/repo" });
  const session = registry.registerSession(node.id, name);
  registry.updateStatus(session.id, "running");
  const generation = registry.currentOccupantTenure(node.id)?.generationUuid ?? "";
  const { saved, type } = ids[runtime];
  registry.updateResumeToken(session.id, type, saved, "hook");
  const app = new Hono();
  app.use("*", async (c, go) => {
    c.set("agentActivityStore" as never, new AgentActivityStore({ db, eventBus }) as never);
    c.set("activityHookToken" as never, "fixture" as never);
    c.set("sessionRegistry" as never, registry as never);
    c.set("eventBus" as never, eventBus as never);
    await go();
  });
  app.route("/api/activity", activityRoutes);
  const env: Record<string, string> = { OPENRIG_SESSION_NAME: name, OPENRIG_NODE_ID: node.id, OPENRIG_RUNTIME: runtime };
  /** One SessionStart naming `sessionId` from a process carrying `generation` (null: none), through the relay and route.
   *  Codex's stdin names its rollout file, as Codex sends it. */
  const sessionStart = async (generation: string | null, sessionId = ids[runtime].incoming, source = "startup") => {
    const envFor = generation === null ? env : { ...env, OPENRIG_OCCUPANT_GENERATION: generation };
    const stdin = { hook_event_name: "SessionStart", session_id: sessionId, source,
      ...(runtime === "codex" ? { transcript_path: `/home/u/.codex/sessions/2026/12/24/rollout-2026-12-24T08-00-00-${sessionId}.jsonl` } : {}) };
    const payload = relay.buildSessionIdentityPayload(stdin, envFor);
    const res = await app.request("/api/activity/hooks", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture" }, body: JSON.stringify(payload) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  /** The conversation a resume of this session row opens. */
  const resumesInto = (id: string) => (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(id) as { resume_token: string | null }).resume_token;
  const identityEvents = () => (db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'agent.session_identity'").get() as { n: number }).n;
  return { db, registry, node, session, generation, sessionStart, resumesInto, identityEvents };
}

describe("a successor whose handover hasn't committed doesn't move the seat's resume target", () => {
  it.each(["codex", "claude-code"] as const)("%s: the seat still resumes the conversation it had, and the answer says why", async (runtime) => {
    const s = seat(runtime);
    const reserved = s.registry.reserveOccupantGeneration()!;
    const events = s.identityEvents();
    const first = await s.sessionStart(reserved);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, tokenPersisted: false, code: "generation_uncommitted" });
    // A failed handover never commits: a later /clear in that successor doesn't move it either.
    expect((await s.sessionStart(reserved, ids[runtime].cleared, "clear")).body).toMatchObject({ code: "generation_uncommitted" });
    expect(s.resumesInto(s.session.id)).toBe(ids[runtime].saved);
    expect(s.identityEvents()).toBe(events);
  });

  it("once the Codex handover commits, the successor's SessionStart moves the new session's resume target, and the old row keeps its own", async () => {
    const s = seat("codex");
    const reserved = s.registry.reserveOccupantGeneration()!;
    await s.sessionStart(reserved);
    const successor = s.registry.registerClaimedSession(s.node.id, name, "handover", reserved);
    expect((await s.sessionStart(reserved)).body).toMatchObject({ ok: true, tokenPersisted: true });
    expect(s.resumesInto(successor.id)).toBe(ids.codex.incoming);
    expect(s.resumesInto(s.session.id)).toBe(ids.codex.saved);
  });
});

describe("hooks from a committed occupant, or with no generation, are written as before", () => {
  it.each(["codex", "claude-code"] as const)("%s: the seat's registered current occupant still moves its resume target", async (runtime) => {
    const s = seat(runtime);
    const events = s.identityEvents();
    expect((await s.sessionStart(s.generation)).body).toMatchObject({ ok: true, tokenPersisted: true });
    expect(s.resumesInto(s.session.id)).toBe(ids[runtime].incoming);
    expect(s.identityEvents()).toBe(events + 1);
  });

  it("a Codex post that carries no generation keeps today's write", async () => {
    const s = seat("codex");
    expect((await s.sessionStart(null)).body).toMatchObject({ ok: true, tokenPersisted: true });
    expect(s.resumesInto(s.session.id)).toBe(ids.codex.incoming);
  });

  // When the seat's newest registration failed to record its generation, the seat's current generation is unknown, and a
  // committed occupant then carries an unregistered generation just as an uncommitted successor does. The route can't
  // tell them apart there, so a Codex hook keeps today's write; Claude keeps the hold it already had there.
  it.each([["codex", "keeps today's write", true], ["claude-code", "keeps its hold", false]] as const)(
    "%s, with the seat's current generation unknown, %s", async (runtime, _label, written) => {
      const s = seat(runtime);
      const reserved = s.registry.reserveOccupantGeneration()!;
      // The handover commits, but its occupant generation isn't recorded.
      s.db.exec("CREATE TRIGGER fail_mint BEFORE INSERT ON occupant_tenures BEGIN SELECT RAISE(ABORT, 'mint refused'); END;");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const successor = s.registry.registerClaimedSession(s.node.id, name, "handover", reserved);
      warn.mockRestore();
      s.registry.updateStatus(successor.id, "running");
      expect(s.registry.currentOccupantTenure(s.node.id)).toBeNull();
      expect(s.registry.isOccupantGenerationRegistered(s.node.id, reserved)).toBe(false);
      const r = await s.sessionStart(reserved);
      expect(r.body).toMatchObject(written ? { ok: true, tokenPersisted: true } : { ok: true, tokenPersisted: false, code: "generation_uncommitted" });
      expect(s.resumesInto(successor.id)).toBe(written ? ids[runtime].incoming : null);
    });
});
