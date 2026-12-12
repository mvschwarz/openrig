// A prompt alert whose seat's rig was deleted or archived can never read clear: the ladder reads only live seats, so it kept
// the alert pending for good ("original episode ended; prompt unknown"). It's now retired with that removal as its reason,
// never as an answer, and an owner's explicit hold is kept, as on a clear. A real queue, rig repository and SQLite store.
import { describe, it, expect, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { PROMPT_ALERT_TAG, retireRemovedSeatPromptAlerts } from "../src/domain/queue-wake-ladder.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = createFullTestDb(); databases.push(db);
  const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  const alert = (seat: string) => repo.create({ sourceSession: OPENRIG_SENDER, destinationSession: `dev-build@${seat.split("@")[1]}`,
    body: "WAITING ON THE PERSON (a permission prompt)", summary: `Waiting on the person: Seat ${seat} is waiting on the person at a permission prompt`,
    tags: [PROMPT_ALERT_TAG, `prompt-destination:${seat}`], nudge: false });
  const retire = (gone: (rigName: string) => "rig deleted" | "rig archived" | null) =>
    retireRemovedSeatPromptAlerts({ db, queueRepo: repo, log: () => {} }, gone);
  const notes = (id: string) => repo.listTransitions(id).map(t => t.transitionNote ?? "");
  return { db, repo, alert, retire, notes };
}

describe("a prompt alert whose seat's rig went away", () => {
  it("is retired with the removal as its reason, never as an answer; another rig's alert is untouched", async () => {
    const f = fixture();
    const gone = await f.alert("dev-review@todo-count3");
    const kept = await f.alert("dev-review@other");
    expect(await f.retire(name => name === "todo-count3" ? "rig deleted" : null)).toBe(1);
    const after = f.repo.getById(gone.qitemId)!;
    expect(after).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    const last = f.notes(gone.qitemId).at(-1)!;
    expect(last).toBe("prompt escalation retired: dev-review@todo-count3's rig was deleted; not an answer to its prompt");
    expect(last).not.toMatch(/answered|read clear/);
    expect(f.repo.getById(kept.qitemId)!.state).toBe("pending");
  });

  it("keeps an owner's explicit hold, noting the removal once", async () => {
    const f = fixture();
    const held = await f.alert("dev-review@todo-count3");
    await f.repo.update({ qitemId: held.qitemId, actorSession: "dev-build@todo-count3", state: "blocked",
      blockedOn: "external:person-answer", transitionNote: "Owner will revisit the prompt" });
    expect(await f.retire(() => "rig archived")).toBe(0);
    expect(await f.retire(() => "rig archived")).toBe(0);
    expect(f.repo.getById(held.qitemId)).toMatchObject({ state: "blocked", blockedOn: "external:person-answer" });
    expect(f.notes(held.qitemId).filter(n => n === "prompt escalation retained: dev-review@todo-count3's rig was archived; owner hold and wake retained"))
      .toHaveLength(1);
  });

  it("while the rig is still there, nothing changes", async () => {
    const f = fixture();
    const row = await f.alert("dev-review@todo-count3");
    expect(await f.retire(() => null)).toBe(0);
    expect(f.repo.getById(row.qitemId)!.state).toBe("pending");
    expect(f.notes(row.qitemId).some(n => n.startsWith("prompt escalation retired"))).toBe(false);
  });

  it("deleting the rig retires its seat's open alert in the same act, through the rig repository's hook", async () => {
    const f = fixture();
    const rigRepo = new RigRepository(f.db), sessions = new SessionRegistry(f.db);
    const rig = rigRepo.createRig("todo-count3");
    const node = rigRepo.addNode(rig.id, "dev.review", { role: "worker", runtime: "claude-code" });
    sessions.registerSession(node.id, "dev-review@todo-count3");
    const row = await f.alert("dev-review@todo-count3");
    let retiring: Promise<number> | null = null;
    // As startup wires it: once the name has no unarchived row left.
    rigRepo.onRigDeleted = (deleted) => {
      retiring = f.retire(name => name === deleted.name && rigRepo.findUnarchivedRigsByName(name).length === 0 ? "rig deleted" : null);
    };
    rigRepo.deleteRig(rig.id);
    expect(await retiring).toBe(1);
    expect(f.repo.getById(row.qitemId)!.state).toBe("done");
  });
});
