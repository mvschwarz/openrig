// A row addressed to a person with no intent chosen has always meant a decision: every reader of a missing intent treats
// it so, and `rig queue create --help` says decision is the default. But the field was stored empty, so a reader that
// asks for `decision` (or counts the field) saw no intent at all. The queue now stores `decision` on such a row, from
// create, handoff and handoff-and-complete alike. An update stays an update, a row for an agent carries no intent, and
// a reply into a person's thread still has to be an update.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, defaultHumanIntent } from "../src/domain/queue-repository.js";

const PERSON = "human@kernel";
const LEAD = "lead@team";
const WORKER = "worker@team";

describe("a row addressed to a person carries its intent", () => {
  let db: Database.Database;
  let repo: QueueRepository;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  });
  afterEach(() => db.close());

  const ask = (over: Record<string, unknown> = {}) => repo.create({ sourceSession: LEAD, destinationSession: PERSON, body: "Which name should the file use?",
    summary: "the file's name", evidenceRef: "note:file-name", nudge: false, ...over });
  const intentOf = (qitemId: string) => repo.getById(qitemId)!.humanIntent ?? null;
  /** A claimed row the worker holds, ready to be handed on. */
  async function held(): Promise<string> {
    const work = await repo.create({ sourceSession: LEAD, destinationSession: WORKER, body: "work", nudge: false });
    repo.claim({ qitemId: work.qitemId, destinationSession: WORKER });
    return work.qitemId;
  }

  it("an ask with no intent chosen carries decision", async () => {
    expect(intentOf((await ask()).qitemId)).toBe("decision");
  });

  it("an ask the creator marked decision, or update, keeps it", async () => {
    expect(intentOf((await ask({ humanIntent: "decision" })).qitemId)).toBe("decision");
    expect(intentOf((await ask({ humanIntent: "update" })).qitemId)).toBe("update");
  });

  it("a row for an agent carries no intent", async () => {
    const row = await repo.create({ sourceSession: LEAD, destinationSession: WORKER, body: "work", nudge: false });
    expect(intentOf(row.qitemId)).toBeNull();
    expect(defaultHumanIntent(WORKER)).toBeNull();
  });

  it("a handoff to a person is a new ask and carries decision; one to an agent carries none", async () => {
    const toPerson = await repo.handoff({ qitemId: await held(), fromSession: WORKER, toSession: PERSON, summary: "please decide",
      evidenceRef: "note:decide", nudge: false });
    expect(intentOf(toPerson.created.qitemId)).toBe("decision");
    const toAgent = await repo.handoff({ qitemId: await held(), fromSession: WORKER, toSession: LEAD, nudge: false });
    expect(intentOf(toAgent.created.qitemId)).toBeNull();
  });

  it("handoff-and-complete to a person carries decision too", async () => {
    const { created } = await repo.handoffAndComplete({ qitemId: await held(), fromSession: WORKER, toSession: PERSON, summary: "please decide",
      evidenceRef: "note:decide", resolution: "built; your call next", nudge: false });
    expect(intentOf(created.qitemId)).toBe("decision");
  });

  it("a reply into a person's thread still has to be an update", async () => {
    const first = await ask();
    await expect(ask({ replyTo: first.qitemId })).rejects.toThrow(/replyTo is accepted only with humanIntent update/);
    expect(intentOf((await ask({ humanIntent: "update", replyTo: first.qitemId })).qitemId)).toBe("update");
  });
});
