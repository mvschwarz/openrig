import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { eraseQueue, keptHandoffNote } from "../src/domain/queue-erasure.js";
import { REPLY_LINKED_NOTE_ACTOR, REPLY_LINKED_NOTE_PREFIX } from "../src/domain/queue-transition-log.js";
import { buildQueueTransfer } from "../src/domain/queue-transfer-export.js";
import { parseQueueTransfer } from "../src/domain/queue-transfer-parse.js";
import { QueueTransferSource } from "../src/domain/queue-transfer-relinquish.js";
import { QueueTransferStaging } from "../src/domain/queue-transfer-staging.js";
import { QueueTransferActivation } from "../src/domain/queue-transfer-activation.js";
import { AUTHORIZATION_KIND, parseAuthorization } from "../src/domain/queue-transfer-records.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import { REPLY_TO_CHOICE_ACTOR } from "../src/domain/reply-to-choice.js";

// A reply whose link to a parent that arrived later left a note in its history (the daemon's own, in the state the reply already had).
// A scrub keeps only that note's fixed text. The same must hold for what a transfer carries, or the destination lists the note as a
// second close of the reply.
const LINKED = `${REPLY_LINKED_NOTE_PREFIX} qitem-parent, which arrived after it (the sender's qitem-remote-parent); nothing was sent`;
let source: Database.Database;
let destination: Database.Database;
beforeEach(() => {
  source = new Database(":memory:");
  destination = new Database(":memory:");
  for (const db of [source, destination]) migrate(db, ALL_MIGRATIONS);
  source.exec("INSERT INTO self_host_identity VALUES (1, 'origin', 'minted', 'reconciled')");
  destination.exec("INSERT INTO self_host_identity VALUES (1, 'target', 'minted', 'reconciled')");
  source.exec(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body)
    VALUES ('qitem-reply', '1', '1', 'a@old', 'b@old', 'canceled', 'the reply')`);
});
afterEach(() => { source.close(); destination.close(); });

const transition = (table: string, id: number, actor: string, note: string | null, ts: string) => source.prepare(
  `INSERT INTO ${table} (transition_id, qitem_id, ts, state, transition_note, actor_session${table.endsWith("archive") ? ", archived_at" : ""})
   VALUES (?, 'qitem-reply', ?, 'canceled', ?, ?${table.endsWith("archive") ? ", '2026-12-02T00:00:00Z'" : ""})`).run(id, ts, note, actor);

async function scrub() {
  const report = await eraseQueue(source, { apply: true, nowIso: "2026-12-04T00:00:00Z", scope: { kind: "ids", entries: [{ qitemId: "qitem-reply", action: "scrub" }] } });
  expect(report.error).toBeUndefined();
}

function carry() {
  const archiveText = buildQueueTransfer(source, { kind: "qitems", names: ["qitem-reply"] }).archive;
  const archive = parseQueueTransfer(archiveText);
  const authorization = parseAuthorization({ kind: AUTHORIZATION_KIND, operationId: "transfer-reply-link", archiveDigest: archive.digest, origin: archive.origin,
    destination: { hostId: "target", authorizedAt: "3", seatMapping: [{ from: "b@old", to: "worker@new" }] },
    intervention: { kind: "online-handshake", actor: "operator", recordedAt: "3", limits: "local" } });
  const input = { archiveText, archive, authorization, intervention: "dispatch relinquished", actor: { actorSession: "operator" } };
  const imported = new QueueTransferStaging(destination).import(archiveText);
  const repo = new QueueRepository(destination, new EventBus(destination));
  repo.attachOutbox(new OutboxHandler(destination));
  const relinquished = new QueueTransferSource(new QueueRepository(source, new EventBus(source))).relinquish(input);
  new QueueTransferActivation(repo).activate({ importId: imported.stage!.importId, authorization, receipt: relinquished.receipt, actor: input.actor });
  return JSON.parse(archiveText) as { rows: Array<{ transitions: Array<{ actorSession: string; transitionNote: string | null }> }> };
}

// The activation records its own line in the reply's state, by the operator who ran it: that one is the transfer's, not a close made on the source.
const closes = () => (new ViewProjector(destination, new EventBus(destination)).show("activity", { limit: 50 }).rows as
  Array<{ qitem_id: string; state: string; actor_session: string }>).filter((row) => row.qitem_id === "qitem-reply" && row.state === "canceled").map((row) => row.actor_session).filter((actor) => actor !== "operator");

describe("a scrubbed reply with a reply-link note in its history, carried to another store", () => {
  it.each(["queue_transitions", "queue_transitions_archive"])("a note scrubbed before the export keeps only its fixed text, and the destination shows one close (%s)", async (table) => {
    transition(table, 1, "closer@old", "withdrawn", "2026-12-01T00:00:01Z");
    transition(table, 2, REPLY_LINKED_NOTE_ACTOR, LINKED, "2026-12-01T00:00:02Z");
    await scrub();
    const exported = carry().rows[0]!.transitions;
    expect(exported.map((t) => [t.actorSession, t.transitionNote])).toEqual(expect.arrayContaining([["closer@old", null], [REPLY_LINKED_NOTE_ACTOR, REPLY_LINKED_NOTE_PREFIX]]));
    // The activity view reads live history; archived history arrives in the destination's archive with the same notes.
    if (table === "queue_transitions") expect(closes()).toEqual(["closer@old"]);
    else expect(destination.prepare("SELECT actor_session, transition_note FROM queue_transitions_archive WHERE qitem_id = 'qitem-reply' ORDER BY transition_id").all())
      .toEqual([{ actor_session: "closer@old", transition_note: null }, { actor_session: REPLY_LINKED_NOTE_ACTOR, transition_note: REPLY_LINKED_NOTE_PREFIX }]);
  });

  // A cross-host handoff's delivery record (#4345) is the other note a scrub keeps. Both in one history: each keeps what the scrub leaves of it,
  // the export carries exactly that, and the destination lists neither as a close.
  it.each(["queue_transitions", "queue_transitions_archive"])("a delivery record and a reply-link note in one history each keep what a scrub leaves (%s)", async (table) => {
    const record = keptHandoffNote({ toSession: "worker@vps-b", hostId: "vps-b", successor: "qitem-xh-0123456789abcdef", late: false, receiver: "entry:vps-b" })!;
    transition(table, 1, "closer@old", "withdrawn", "2026-12-01T00:00:01Z");
    transition(table, 2, REPLY_TO_CHOICE_ACTOR, record, "2026-12-01T00:00:02Z");
    transition(table, 3, REPLY_LINKED_NOTE_ACTOR, LINKED, "2026-12-01T00:00:03Z");
    await scrub();
    const kept = [["closer@old", null], [REPLY_TO_CHOICE_ACTOR, record], [REPLY_LINKED_NOTE_ACTOR, REPLY_LINKED_NOTE_PREFIX]];
    expect(source.prepare(`SELECT actor_session, transition_note FROM ${table} WHERE qitem_id = 'qitem-reply' ORDER BY transition_id`).all()
      .map((row) => Object.values(row as object))).toEqual(kept);
    const exported = carry().rows[0]!.transitions;
    expect(exported.map((t) => [t.actorSession, t.transitionNote])).toEqual(expect.arrayContaining(kept));
    if (table === "queue_transitions") {
      // Both notes are stored at the destination (the activation's own line aside), so the view's one close isn't a lost note.
      expect(destination.prepare("SELECT actor_session, transition_note FROM queue_transitions WHERE qitem_id = 'qitem-reply' AND actor_session != 'operator' ORDER BY transition_id").all()
        .map((row) => Object.values(row as object))).toEqual(kept);
      expect(closes()).toEqual(["closer@old"]);
    } else expect(destination.prepare("SELECT actor_session, transition_note FROM queue_transitions_archive WHERE qitem_id = 'qitem-reply' ORDER BY transition_id").all()
      .map((row) => Object.values(row as object))).toEqual(kept);
  });

  it("a note written after the scrub is exported as its fixed text only, with none of its ids", async () => {
    transition("queue_transitions", 1, "closer@old", "withdrawn", "2026-12-01T00:00:01Z");
    await scrub();
    transition("queue_transitions", 3, REPLY_LINKED_NOTE_ACTOR, LINKED, "2026-12-04T00:00:02Z");
    const exported = carry().rows[0]!.transitions;
    expect(exported.map((t) => t.transitionNote)).toEqual(expect.arrayContaining([REPLY_LINKED_NOTE_PREFIX]));
    expect(JSON.stringify(exported)).not.toContain("qitem-parent");
    expect(JSON.stringify(exported)).not.toContain("qitem-remote-parent");
    expect(closes()).toEqual(["closer@old"]);
  });

  it("only the daemon's own note is kept: a seat's note that starts the same way is cleared", async () => {
    transition("queue_transitions", 1, "closer@old", `${REPLY_LINKED_NOTE_PREFIX} by hand`, "2026-12-01T00:00:01Z");
    await scrub();
    transition("queue_transitions", 3, "closer@old", `${REPLY_LINKED_NOTE_PREFIX} by hand`, "2026-12-04T00:00:02Z");
    const exported = carry().rows[0]!.transitions;
    expect(exported.map((t) => t.transitionNote)).toEqual([null, null]);
  });
});
