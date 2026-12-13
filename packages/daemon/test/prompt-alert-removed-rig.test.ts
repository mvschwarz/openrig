// A prompt alert whose seat's rig was deleted or archived can never read clear: the ladder reads only live seats, so it kept
// the alert pending for good ("original episode ended; prompt unknown"). The ladder's own tick now retires it with that
// removal as its reason, never as an answer, reading the removal and the alert's custody at the moment it decides: an
// owner's hold is kept with the removal noted, and a rig that's back (re-created, restored, or a removal rolled back) keeps
// the alert. The alert records its seat's rig when raised, so an adopted session name's alert is retired too. A real queue,
// rig and session repositories, and the ladder's tick.
import { describe, it, expect, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { runWakeLadderTick, PROMPT_ALERT_TAG, PROMPT_RIG_TAG } from "../src/domain/queue-wake-ladder.js";
import { relayTaskId, RELAY_TAG, RELAY_FOR_PREFIX, RELAY_KEY_PREFIX } from "../src/domain/return-route.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";

const LEAD = "lead@other-team";
const RETIRED = (seat: string, how: "deleted" | "archived") => `prompt escalation retired: ${seat}'s rig was ${how}; not an answer to its prompt`;
const KEPT = (seat: string, how: "deleted" | "archived") => `prompt escalation retained: ${seat}'s rig was ${how}; owner hold and wake retained`;
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = createFullTestDb(); databases.push(db);
  const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  repo.attachActivityReader(() => ({ activity: "idle", needsInput: { count: 1, reason: "permission_prompt" }, decidedBy: "self-report" }) as never);
  const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
  // The seats at a permission prompt, as the ladder's reader sees them: only a seat that's still there is read.
  const atPrompt = new Set<string>();
  // The prompt episode the reader reports, and something that happens right after the pass reads it (once).
  let episode = "e1";
  let afterRead: (() => void) | undefined;
  const tick = () => runWakeLadderTick({ db, queueRepo: repo, resolveOrchestrator: () => LEAD,
    readPermissionPrompts: only => {
      const read = [...atPrompt].filter(d => !only || d === only).map(destination => ({ destination, episode,
        state: "blocked" as const, observedAt: new Date().toISOString(), evidenceRef: "fixture" }));
      const then = afterRead; afterRead = undefined; then?.();
      return read;
    },
    attemptWake: async () => "failed:inert", retryIntervalSeconds: 300, retryCap: 3, unconfirmedWindowMinutes: 30, swapGraceSeconds: 0, log: () => {} });
  const seat = (rigName: string, adopted?: string) => {
    const rig = rigs.createRig(rigName);
    const node = rigs.addNode(rig.id, "dev.review", { role: "worker", runtime: "claude-code" });
    const name = adopted ?? `dev-review@${rigName}`;
    const session = adopted ? sessions.registerClaimedSession(node.id, adopted) : sessions.registerSession(node.id, name);
    sessions.updateStatus(session.id, "running");
    return { rig, node, name, session };
  };
  const alertFor = (name: string) => repo.list({ limit: 500 }).find(r => r.tags?.includes(PROMPT_ALERT_TAG) && r.tags.includes(`prompt-destination:${name}`));
  // Each seat holds claimed work and stops at a permission prompt; one ladder tick raises their alerts.
  const raise = async (...names: string[]) => {
    for (const name of names) {
      const work = await repo.create({ sourceSession: LEAD, destinationSession: name, body: "review", nudge: false });
      repo.claim({ qitemId: work.qitemId, destinationSession: name });
      const past = new Date(Date.now() - 60 * 60_000).toISOString();
      db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(past, past, work.qitemId);
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(past, work.qitemId);
      atPrompt.add(name);
    }
    await tick();
    return names.map(name => {
      const alert = alertFor(name);
      expect(alert, `an alert for ${name}`).toBeTruthy();
      return alert!;
    });
  };
  const gone = (name: string) => { atPrompt.delete(name); };
  const notes = (id: string) => repo.listTransitions(id).map(t => t.transitionNote ?? "");
  return { db, repo, rigs, sessions, tick, seat, raise, gone, notes, alertFor,
    newEpisode: (id: string) => { episode = id; }, onceAfterRead: (fn: () => void) => { afterRead = fn; } };
}

describe("a prompt alert whose seat's rig went away", () => {
  it("is retired by the ladder's next tick with the removal as its reason, never as an answer; another rig's alert is untouched", async () => {
    const f = fixture();
    const { rig, name } = f.seat("todo-app"), other = f.seat("other-app");
    const [alert, kept] = await f.raise(name, other.name);
    expect(alert.tags).toContain(`${PROMPT_RIG_TAG}${rig.id}`);
    f.gone(name);
    f.rigs.deleteRig(rig.id);
    await f.tick();
    expect(f.repo.getById(alert.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    expect(f.notes(alert.qitemId).at(-1)).toBe(RETIRED(name, "deleted"));
    expect(f.notes(alert.qitemId).some(n => n.includes("read clear"))).toBe(false);
    expect(f.repo.getById(kept.qitemId)!.state).not.toBe("done");
  });

  it("keeps an owner's explicit hold, noting the removal once, even while its carrier is drained", async () => {
    const f = fixture();
    const { rig, name, session } = f.seat("todo-app");
    const [alert] = await f.raise(name);
    f.repo.update({ qitemId: alert.qitemId, actorSession: alert.destinationSession, state: "blocked", blockedOn: "external:owner",
      transitionNote: "Owner holds this alert" });
    f.gone(name);
    // The team is taken down and archived; a seat still running would keep the alert, as it keeps a watchdog.
    f.sessions.updateStatus(session.id, "stopped");
    f.rigs.archiveRig(rig.id);
    f.repo.deliveryDrains.holds = () => true;
    await f.tick();
    await f.tick();
    expect(f.repo.getById(alert.qitemId)).toMatchObject({ state: "blocked", blockedOn: "external:owner" });
    expect(f.notes(alert.qitemId).filter(n => n === KEPT(name, "archived"))).toHaveLength(1);
  });

  it("keeps the alert when a rig of the same name is created again before the tick", async () => {
    const f = fixture();
    const { rig, name } = f.seat("todo-app");
    const [alert] = await f.raise(name);
    f.gone(name);
    f.rigs.deleteRig(rig.id);
    f.rigs.createRig("todo-app");
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.state).not.toBe("done");
    expect(f.notes(alert.qitemId).some(n => n.includes("rig was deleted"))).toBe(false);
  });

  it("keeps the alert when a failed replacement's rollback restores the old rig before the tick", async () => {
    const f = fixture();
    const old = f.rigs.createRig("todo-app");
    f.rigs.archiveRig(old.id);
    const { rig: replacement, name } = f.seat("todo-app");
    const [alert] = await f.raise(name);
    f.gone(name);
    // A failed replacement, in the instantiator's order: the replacement is deleted, then the old rig unarchived.
    f.rigs.deleteRig(replacement.id);
    f.rigs.unarchiveRig(old.id);
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.state).not.toBe("done");
  });

  it("keeps the alert when the archive's transaction rolls back", async () => {
    const f = fixture();
    const { rig, name } = f.seat("todo-app");
    const [alert] = await f.raise(name);
    f.gone(name);
    expect(() => f.db.transaction(() => { f.rigs.archiveRig(rig.id); throw new Error("event insert failed"); })()).toThrow("event insert failed");
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.state).not.toBe("done");
  });

  it("retires an adopted session name's alert by the rig it recorded when raised", async () => {
    const f = fixture();
    const { rig, name } = f.seat("todo-app", "my-terminal");
    const [alert] = await f.raise(name);
    expect(alert.tags).toContain(`${PROMPT_RIG_TAG}${rig.id}`);
    f.gone(name);
    f.rigs.deleteRig(rig.id);
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.state).toBe("done");
    expect(f.notes(alert.qitemId).at(-1)).toBe(RETIRED("my-terminal", "deleted"));
  });

  it("records the rig of routed work's seat addressed member@rig whose adopted session has another name, and retires it", async () => {
    const f = fixture();
    const { rig, node } = f.seat("todo-app", "my-terminal");
    f.sessions.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: "my-terminal", tmuxPane: "%1" });
    const address = "dev-review@todo-app";
    const [alert] = await f.raise(address);
    expect(alert.tags).toContain(`${PROMPT_RIG_TAG}${rig.id}`);
    f.gone(address);
    f.rigs.deleteRig(rig.id);
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.state).toBe("done");
    expect(f.notes(alert.qitemId).at(-1)).toBe(RETIRED(address, "deleted"));
  });

  it("a seat whose rig goes during the pass gets no new alert from a prompt read before it went", async () => {
    const f = fixture();
    const { rig, name } = f.seat("todo-app");
    const [alert] = await f.raise(name);
    // The seat reports a newer prompt, read at the start of the pass; its rig is deleted right after that read. The pass retires
    // the alert, and the prompt it read before the deletion doesn't raise another one for a seat that's gone.
    f.newEpisode("e2");
    f.onceAfterRead(() => { f.gone(name); f.rigs.deleteRig(rig.id); });
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.state).toBe("done");
    expect(f.repo.list({ limit: 500 }).filter(r => r.tags?.includes(PROMPT_ALERT_TAG) && r.tags.includes(`prompt-destination:${name}`))
      .map(r => r.qitemId)).toEqual([alert.qitemId]);
  });

  it("gives a held relay its supersession note even while the relay's destination is drained", async () => {
    const f = fixture();
    const { rig, name } = f.seat("todo-app");
    const [alert] = await f.raise(name);
    const key = "removed-rig-episode";
    const relay = await f.repo.create({ qitemId: relayTaskId(key), sourceSession: OPENRIG_SENDER, destinationSession: LEAD, body: "Carry the prompt answer",
      tags: [RELAY_TAG, `${RELAY_FOR_PREFIX}${alert.qitemId}`, `${RELAY_KEY_PREFIX}${key}`], nudge: false });
    f.repo.update({ qitemId: relay.qitemId, actorSession: LEAD, state: "blocked", blockedOn: "external:owner" });
    f.gone(name);
    f.rigs.deleteRig(rig.id);
    f.repo.deliveryDrains.holds = destination => destination === LEAD;
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.state).toBe("done");
    expect(f.notes(relay.qitemId).some(n => n.includes("superseded:") && n.includes(`${name}'s rig was deleted`))).toBe(true);
  });

  it("records the rig on an alert raised before the record, while its seat is still there, and changes nothing else", async () => {
    const f = fixture();
    const { rig, name } = f.seat("todo-app");
    const [alert] = await f.raise(name);
    f.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?")
      .run(JSON.stringify(alert.tags!.filter(t => !t.startsWith("prompt-rig"))), alert.qitemId);
    await f.tick();
    const after = f.repo.getById(alert.qitemId)!;
    expect(after.tags!.filter(t => t.startsWith("prompt-rig"))).toEqual([`${PROMPT_RIG_TAG}${rig.id}`, "prompt-rig-name:todo-app"]);
    expect(after.state).not.toBe("done");
  });

  it("adds the rig's name to an alert that recorded only its id, once, and only for that rig", async () => {
    const f = fixture();
    const { name } = f.seat("todo-app", "my-terminal");
    const [alert] = await f.raise(name);
    f.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?")
      .run(JSON.stringify(alert.tags!.filter(t => !t.startsWith("prompt-rig-name:"))), alert.qitemId);
    await f.tick();
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.tags!.filter(t => t === "prompt-rig-name:todo-app")).toHaveLength(1);
  });

  it("keeps a running adopted seat's alerts through a forced archive, whichever address they name", async () => {
    const f = fixture();
    const { rig, node } = f.seat("todo-app", "my-terminal");
    f.sessions.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: "my-terminal", tmuxPane: "%1" });
    const [logical, physical] = await f.raise("dev-review@todo-app", "my-terminal");
    f.gone("dev-review@todo-app");
    f.gone("my-terminal");
    // A forced archive leaves the adopted session running: the seat can still clear its prompt.
    f.rigs.archiveRig(rig.id);
    await f.tick();
    for (const alert of [logical, physical]) {
      expect(f.repo.getById(alert.qitemId)!.state).not.toBe("done");
      expect(f.notes(alert.qitemId).some(n => n.includes("rig was"))).toBe(false);
    }
  });

  it("keeps an adopted session name's alert when a rig of the same name is created again before the tick", async () => {
    const f = fixture();
    const { rig, name } = f.seat("todo-app", "my-terminal");
    const [alert] = await f.raise(name);
    f.gone(name);
    f.rigs.deleteRig(rig.id);
    f.rigs.createRig("todo-app");
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.state).not.toBe("done");
    expect(f.notes(alert.qitemId).some(n => n.includes("rig was deleted"))).toBe(false);
    expect(alert.tags).toContain("prompt-rig-name:todo-app");
  });

  it("an adopted alert with no recorded name, whose rig went before the record, is retired as before: no name is invented", async () => {
    const f = fixture();
    const { rig, name } = f.seat("todo-app", "my-terminal");
    const [alert] = await f.raise(name);
    f.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?")
      .run(JSON.stringify(alert.tags!.filter(t => !t.startsWith("prompt-rig-name:"))), alert.qitemId);
    f.gone(name);
    f.rigs.deleteRig(rig.id);
    f.rigs.createRig("todo-app");
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.state).toBe("done");
    expect(f.notes(alert.qitemId).at(-1)).toBe(RETIRED("my-terminal", "deleted"));
  });

  it("keeps an alert whose rig this daemon has no record of: unknown isn't deleted", async () => {
    const f = fixture();
    const [alert] = await f.raise("review@unrecorded-team");
    expect(alert.tags!.some(t => t.startsWith(PROMPT_RIG_TAG))).toBe(false);
    f.gone("review@unrecorded-team");
    await f.tick();
    expect(f.repo.getById(alert.qitemId)!.state).not.toBe("done");
    expect(f.notes(alert.qitemId).some(n => n.includes("rig was"))).toBe(false);
  });
});
