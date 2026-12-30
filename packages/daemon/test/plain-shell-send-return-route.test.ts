// The whole journey of a goal a person sends with `rig send` from an ordinary terminal: the message carries this machine's
// default person as its default return route, the seat asks its follow-up the way the message's reply line says, the
// question reaches the person's Needs you, and the person's answer comes back to the seat that asked, as a reply to its ask.
// The real queue repository and Mission Control route over a migrated SQLite; the envelope is the one transport delivers.
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { wrapPaneEnvelope } from "../src/lib/pane-envelope.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PERSON = "ada@external", SEAT = "dev-impl@my-team";
const registry = { ok: true as const, entities: [{ entityId: "ada", class: "human" as const, displayName: "Ada", address: PERSON,
  connectorBindings: [], prefs: { deliveryClass: "B" as const } }] };

const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

function fixture() {
  const db = cloneAllMigrationsTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, {
    validateRig: () => true, loadHumanRegistry: () => registry,
    transport: { send: async () => ({ ok: true as const, verified: true as const, sent: true as const }) } });
  const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never);
    c.set("missionControlWriteContract" as never, contract as never);
    await next();
  });
  app.route("/api/mission-control", missionControlRoutes());
  closes.push(() => db.close());
  return { repo, app };
}

describe("a goal sent from a plain shell, and the team's follow-up question", () => {
  it("reaches the default person through the message's own reply line, and their answer comes back to the seat that asked", async () => {
    const f = fixture();
    // 1. The goal, as `rig send dev-impl@my-team "…"` from a plain shell delivers it.
    const delivered = wrapPaneEnvelope(undefined, SEAT, "Build the login page", { stampISO: "2026-12-24T20:30:00Z", defaultReturnRoute: PERSON });
    expect(delivered.split("\n")[0]).toBe("From: <unknown sender>");
    // 2. The seat asks its follow-up exactly as the reply line says.
    const reply = delivered.split("\n").at(-1)!;
    const asked = /rig queue create --destination (\S+) --human-intent (\S+) /.exec(reply);
    expect(asked?.slice(1)).toEqual([PERSON, "decision"]);
    const ask = await f.repo.create({ sourceSession: SEAT, destinationSession: asked![1]!, humanIntent: asked![2] as "decision",
      summary: "Which sign-in should the login page use?", body: "Email link or password? The goal didn't say.", nudge: false });
    // 3. It's in the person's Needs you: addressed to them, waiting on their answer.
    expect(f.repo.getById(ask.qitemId)).toMatchObject({ destinationSession: PERSON, humanIntent: "decision", sourceSession: SEAT });
    // 4. Their answer, as Mission Control's Decide with their words, goes back to the seat that asked, as a reply to its ask.
    const answered = await f.app.request("/api/mission-control/action", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verb: "answer", actorSession: PERSON, authority: "primary-user", qitemId: ask.qitemId, decision: "Email link." }) });
    expect(answered.status).toBe(200);
    const back = f.repo.list({ limit: 100 }).filter((item) => item.replyTo === ask.qitemId);
    expect(back).toHaveLength(1);
    // (Mission Control records the answer's source as its own person seat, human@host, as for any Decide.)
    expect(back[0]).toMatchObject({ destinationSession: SEAT });
    expect(back[0]!.body).toContain("Email link.");
  });
});
