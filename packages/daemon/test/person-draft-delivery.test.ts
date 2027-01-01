import Database from "better-sqlite3";
import { Hono } from "hono";
import stringWidth from "string-width";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ComposerSnapshot } from "../src/domain/composer-prompts.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport, type SendOpts } from "../src/domain/session-transport.js";
import { seatRoutes } from "../src/routes/seat.js";
import { transportRoutes } from "../src/routes/transport.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

// Incoming delivery and a person's half-typed draft, at a seat whose typing protection is off (the default) under
// transport.draft_delivery deliver (the default). A draft OpenRig can tell is a person's (text in the box, and a person's
// input at the seat after OpenRig last typed into or read that input) keeps incoming work out of it: nothing is typed, the
// work is held and the sender told, and it's typed once the draft has ended. Authorship OpenRig can't establish delivers
// as before and says so. The seat is a real TmuxAdapter and SeatDeliveryGuard over a scripted tmux: its input box is
// `seat.body`, a paste lands after whatever the box holds (as a real composer appends at the cursor), Enter submits the
// whole box, and `tmux list-clients` answers with the writable client's last activity the test sets.

const SEAT = "worker@test";
const DRAFT = "please also check the migration before you";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function frame(body: string): ComposerSnapshot {
  const rows = body.split("\n");
  return { screen: ["Ready", "────────────────────", `❯ ${rows[0]}`, ...rows.slice(1).map(row => `  ${row}`), "────────────────────", "? for shortcuts", ""].join("\n"),
    cursor: { x: 2 + stringWidth(rows.at(-1)!), y: 1 + rows.length, width: 240, height: 60 }, inMode: false };
}

/** `saved`: a daemon started again on this database (in memory, nothing carried over) with the seat's screen as it was. */
function fixture(opts: { draftDelivery?: "deliver" | "refuse"; freshIdleHook?: boolean; saved?: { db: Buffer; body: string; history: string } } = {}) {
  const db = opts.saved ? new Database(opts.saved.db) : cloneAllMigrationsTestDb();
  if (!opts.saved) db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('a','rig','worker','claude-code');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh');`);
  let at = Date.now();
  // `clients`: tmux list-clients' rows; `capture`: told after each screen read (styled = the input-box reader's read);
  // `sleep`: the transport's own waits (none is real time).
  const hooks: { clients?: () => string; capture?: (styled: boolean) => void; sleep?: (ms: number) => void | Promise<void> } = {};
  const guard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name), async () => {});
  guard.recoverActivation();
  const seat = { body: opts.saved?.body ?? "", history: opts.saved?.history ?? "" };
  const writes: string[] = [], submissions: string[] = [];
  let staged = "";
  const tmux = new TmuxAdapter(async command => {
    if (command.includes("list-clients")) return hooks.clients?.() ?? "";
    if (command.includes("paste-buffer")) { writes.push(`paste:${staged}`); seat.body += staged; }
    if (command.includes("send-keys")) {
      writes.push(`keys:${command}`);
      if (command.includes("Enter")) {
        submissions.push(seat.body);
        seat.history += `${seat.body.split("\n").map((row, i) => (i ? "  " : "❯ ") + row).join("\n")}\n`;
        seat.body = "";
      }
    }
    return "";
  }, { writeFile: async (_path, text) => { staged = text; }, unlink: async () => {}, tmpName: () => "/fixture/person-draft", bufferName: () => "person-draft" });
  tmux.deliveryGuard = guard;
  vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "present" });
  vi.spyOn(tmux, "listPanes").mockImplementation(async () => [{ id: "%1" } as never]);
  vi.spyOn(tmux, "getPaneCommand").mockResolvedValue("node");
  vi.spyOn(tmux, "captureComposerSnapshot").mockImplementation(async () => frame(seat.body));
  vi.spyOn(tmux, "capturePaneContent").mockImplementation(async (_name: string, _lines?: number, o?: { escapeSequences?: boolean }) => {
    const screen = seat.history + frame(seat.body).screen;
    hooks.capture?.(o?.escapeSequences === true);
    return screen;
  });
  // The cursor sits where the composer draws it: after the box's text, below the transcript rows.
  vi.spyOn(tmux, "getPaneCursorPosition").mockImplementation(async () => {
    const cursor = frame(seat.body).cursor;
    return { ...cursor, y: cursor.y + seat.history.split("\n").length - 1 };
  });
  const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), outbox = new OutboxHandler(db);
  const transport = new SessionTransport({ db, tmuxAdapter: tmux, rigRepo, sessionRegistry, now: () => new Date(at), sleep: async ms => { await hooks.sleep?.(ms); },
    eventBus: new EventBus(db), deliverOverDraft: () => (opts.draftDelivery ?? "deliver") === "deliver",
    agentActivityStore: { resolveSession: () => ({ rigId: "rig", nodeId: "a", sessionName: SEAT }),
      // The seat's last hook reports idle: recent enough to decide readiness (`freshIdleHook`), or older, when the screen
      // is read too.
      getLatestForNode: () => ({ state: "idle", reason: "fixture idle hook", evidenceSource: "runtime_hook", sampledAt: new Date(at).toISOString(), evidence: null,
        ...(opts.freshIdleHook ? { eventAt: new Date(at).toISOString() } : {}) }) } as never });
  const repo = new QueueRepository(db, new EventBus(db), { transport, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
  repo.attachOutbox(outbox);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("tmuxAdapter" as never, tmux); c.set("rigRepo" as never, rigRepo);
    c.set("sessionTransport" as never, transport); c.set("outboxHandler" as never, outbox); await next();
  });
  app.route("/api/seat", seatRoutes); app.route("/api/transport", transportRoutes());
  // As at daemon start, before anything can take a claim.
  if (opts.saved) transport.guardedDelivery?.recover();
  cleanup.push(async () => { await transport.guardedDelivery?.stop(); db.close(); });
  const f = {
    db, guard, tmux, transport, repo, outbox, app, seat, writes, submissions, hooks,
    now: () => at,
    advance: (ms = 4000) => { at += ms; },
    /** A writable terminal client attached to the seat, its last activity at `ms` (tmux reports whole seconds); null: none. */
    clientActiveAt: (ms: number | null) => { hooks.clients = () => ms === null ? "" : `0|${Math.floor(ms / 1000)}\n`; },
    /** An agent's plain message, as `rig send` gives it to the transport. */
    send: (text: string, from = "sender@test", o: SendOpts = {}) => transport.send(SEAT, text, { actorSession: from, ...o }),
    post: (path: string, body: unknown, actor = "sender@test") => app.request(path, { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": actor }, body: JSON.stringify(body) }),
    pasted: () => writes.filter(write => write.startsWith("paste:")),
    held: () => db.prepare("SELECT outbox_id AS id, body, tags, delivery_state AS state FROM outbox_entries WHERE delivery_state='retained' ORDER BY rowid").all() as Array<{ id: string; body: string; tags: string | null; state: string }>,
    /** OpenRig's ordinary delivery into the empty box, with nobody at the terminal: OpenRig's last touch of its input. */
    async delivered(text = "earlier work note") {
      f.clientActiveAt(at - 60_000);
      const result = await f.send(text);
      expect(result).toMatchObject({ ok: true });
      expect(submissions.at(-1)).toBe(text);
      return result;
    },
    /** A person at the seat's terminal types `text` into its box after OpenRig's last touch. */
    personTypes(text: string) { f.advance(); seat.body += text; f.clientActiveAt(at); },
    /** The daemon starts again: a new transport, guard and queue on this database, no in-memory marks, the same screen. */
    restarted: (o: { draftDelivery?: "deliver" | "refuse" } = {}) => fixture({ ...o, saved: { db: db.serialize(), body: seat.body, history: seat.history } }),
  };
  return f;
}

describe("a person's draft at a seat with typing protection off (transport.draft_delivery deliver)", () => {
  // Acceptance 1, empty input box: unchanged. A person attached and active at an empty box doesn't hold anything back.
  it("an empty input box takes the message as before, with a person attached and active", async () => {
    const f = fixture();
    await f.delivered();
    f.advance(); f.clientActiveAt(f.now());
    const result = await f.send("review the queue item");
    expect(result).toMatchObject({ ok: true });
    expect(result.outcome).not.toBe("retained");
    expect(f.submissions).toEqual(["earlier work note", "review the queue item"]);
    expect(f.held()).toEqual([]);
  });

  // Acceptance 2, a person mid-draft. Red before: the message was pasted after the draft and the two were submitted as one.
  it("a person mid-draft keeps the draft and its cursor: nothing is typed, the message is held and the sender told", async () => {
    const f = fixture();
    await f.delivered();
    f.personTypes(DRAFT);
    const cursorBefore = await f.tmux.getPaneCursorPosition("%1");
    const result = await f.send("review the queue item");
    expect(f.submissions).toEqual(["earlier work note"]);
    expect(f.pasted()).toHaveLength(1);
    expect(f.seat.body).toBe(DRAFT);
    expect(await f.tmux.getPaneCursorPosition("%1")).toEqual(cursorBefore);
    expect(result).toMatchObject({ ok: true, outcome: "retained", sent: false, reason: "draft_input_busy",
      personDraft: { via: "terminal_client" }, outboxIds: [expect.any(String)] });
    expect(result.warning).toContain("a person is writing a draft in this seat's input, so nothing was typed into it");
    expect(result.warning).toContain("typed once the input is clear");
    const held = f.held();
    expect(held).toHaveLength(1);
    expect(held[0]!.body).toBe("review the queue item");
    expect(JSON.parse(held[0]!.tags!)).toEqual(expect.arrayContaining(["delivery:draft-eligible", "delivery:person-draft"]));
  });

  // The same, for a person typing through OpenRig's own terminal (the terminal broker's input), with no tmux client attached.
  it("a draft typed through OpenRig's terminal is a person's draft too", async () => {
    const f = fixture();
    await f.delivered();
    f.advance(); f.clientActiveAt(null);
    await f.tmux.humanInput(SEAT, async () => { f.seat.body = DRAFT; });
    const result = await f.send("review the queue item");
    expect(result).toMatchObject({ outcome: "retained", sent: false, personDraft: { via: "openrig_terminal" } });
    expect(f.seat.body).toBe(DRAFT);
    expect(f.submissions).toEqual(["earlier work note"]);
  });

  // Acceptance 3, only OpenRig's own staged text: #14's recovery is unchanged. OpenRig's earlier message left in the box
  // with its Enter lost is submitted first, then this one goes; nothing is held.
  it("only OpenRig's own staged text: it's submitted first, then the message, as before", async () => {
    const f = fixture();
    await f.delivered();
    f.advance();
    // OpenRig's earlier message whose Enter was lost (#14 records it), nobody at the terminal since.
    f.seat.body = "the staged earlier message";
    f.transport.noteStartupInput("a", "the staged earlier message", f.now() - 1_000, true);
    f.clientActiveAt(f.now() - 60_000);
    const result = await f.send("review the queue item");
    expect(result).toMatchObject({ ok: true });
    expect(f.submissions).toEqual(["earlier work note", "the staged earlier message", "review the queue item"]);
    expect(f.held()).toEqual([]);
  });

  // Acceptance 3, a second shape: the box shows exactly OpenRig's own earlier paste, but someone was active at the terminal
  // since (a scroll, say), so #14 can't prove it's OpenRig's. That isn't proof of a person's draft either: it's delivered as
  // before, and the result says authorship is unknown. Red before: no such statement.
  it("OpenRig's own earlier paste with terminal activity since is unknown authorship: delivered as before, and said", async () => {
    const f = fixture();
    // OpenRig's last paste is back in the box, unsubmitted, with no record of it left; someone scrolled at the terminal since.
    const leftover = "OpenRig's earlier message";
    await f.delivered(leftover);
    f.seat.body = leftover;
    f.advance(); f.clientActiveAt(f.now()); f.advance();
    const result = await f.send("review the queue item");
    expect(result).toMatchObject({ ok: true });
    expect(result.outcome).not.toBe("retained");
    expect(result.warning).toContain("OpenRig couldn't tell whether a person wrote that draft (its input box shows what may be OpenRig's own earlier message");
    expect(f.submissions.at(-1)).toBe(`${leftover}review the queue item`);
    expect(f.held()).toEqual([]);
  });

  // Acceptance 4, a person editing after OpenRig staged text: the box holds OpenRig's paste and the person's words beside it.
  // That's their draft now. Red before: the new message was added and the whole box submitted.
  it("a person editing after OpenRig staged text keeps the box as it is, and holds the message", async () => {
    const f = fixture();
    await f.delivered();
    f.advance();
    const staged = "the staged earlier message";
    f.seat.body = staged;
    f.transport.noteStartupInput("a", staged, f.now() - 1_000, true);
    f.clientActiveAt(f.now() - 60_000);
    f.personTypes(" and my own note about it");
    const result = await f.send("review the queue item");
    expect(result).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy", personDraft: { via: "terminal_client" } });
    expect(f.seat.body).toBe(`${staged} and my own note about it`);
    expect(f.submissions).toEqual(["earlier work note"]);
  });

  // Acceptance 5, several incoming wakes: plain messages from two senders and a queue row while the person drafts. Nothing
  // is typed into the draft; once it has ended, each goes once, in its sender's order, and a later pass types nothing more.
  // Red before: each was pasted into the draft and submitted with it.
  it("several messages and a queue wake during a draft are held, then each delivered once, in order", async () => {
    const f = fixture();
    await f.delivered();
    f.personTypes(DRAFT);
    const first = await f.send("first from alpha", "alpha@test");
    const second = await f.send("one from beta", "beta@test");
    const third = await f.send("second from alpha", "alpha@test");
    const item = await f.repo.create({ sourceSession: "alpha@test", destinationSession: SEAT, body: "queued work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "alpha@test", SEAT, null, true);
    await f.repo.drainPendingWakeIntents();
    for (const result of [first, second, third]) expect(result).toMatchObject({ outcome: "retained", sent: false });
    expect(third.reason).toBe("draft_held_behind_earlier");
    expect(third.warning).toContain("an earlier message of yours is held for a person's draft at this seat");
    expect(f.repo.getById(item.qitemId)).toMatchObject({ state: "pending", lastNudgeResult: "retained:draft_aware" });
    expect(f.seat.body).toBe(DRAFT);
    expect(f.submissions).toEqual(["earlier work note"]);
    // While the draft is still there, the passes type nothing.
    expect(await f.repo.deliverDraftHeldMessagesOnIdle(SEAT, "idle")).toBe("draft");
    expect(await f.repo.retryDraftHeldWakesOnIdle(SEAT, "idle")).toBe("draft");
    expect(f.seat.body).toBe(DRAFT);
    expect(f.submissions).toEqual(["earlier work note"]);
    // The person sends their draft; the seat is idle again.
    f.submissions.push(f.seat.body); f.seat.body = ""; f.advance();
    expect(await f.repo.deliverDraftHeldMessagesOnIdle(SEAT, "idle")).toBe("done");
    expect(await f.repo.retryDraftHeldWakesOnIdle(SEAT, "idle")).toBe("done");
    expect(f.submissions.slice(2, 5)).toEqual(["first from alpha", "one from beta", "second from alpha"]);
    expect(f.submissions).toHaveLength(6);
    expect(f.submissions[5]).toContain(item.qitemId);
    // Nothing is typed twice.
    await f.repo.deliverDraftHeldMessagesOnIdle(SEAT, "idle");
    await f.repo.retryDraftHeldWakesOnIdle(SEAT, "idle");
    expect(f.submissions).toHaveLength(6);
    expect(f.held()).toEqual([]);
  });

  // Acceptance 6, the input changing between the read and the paste: the box reads empty, then the person starts typing
  // before the paste. Red before: the message was pasted after their first words and both were submitted.
  it("a draft begun between the box read and the paste keeps the message out of it", async () => {
    const f = fixture();
    await f.delivered();
    f.advance(); f.clientActiveAt(f.now() - 60_000);
    let reads = 0;
    f.hooks.capture = styled => { if (styled && ++reads === 1) { f.seat.body = "hey, before"; f.clientActiveAt(f.now()); } };
    const result = await f.send("review the queue item");
    expect(result).toMatchObject({ outcome: "retained", sent: false, personDraft: { via: "terminal_client" } });
    expect(f.seat.body).toBe("hey, before");
    expect(f.pasted()).toHaveLength(1);
    expect(f.submissions).toEqual(["earlier work note"]);
  });

  // Acceptance 6, between the paste and the Enter: the person types right after the paste. The Enter is held back, so
  // nothing of theirs is submitted; both stay in the box, and the result says so. Red before: the Enter submitted them.
  it("a person typing between the paste and the Enter holds the Enter back", async () => {
    const f = fixture();
    await f.delivered();
    f.advance(); f.clientActiveAt(f.now() - 60_000);
    f.hooks.sleep = ms => { if (ms === 200) { f.hooks.sleep = undefined; f.seat.body += " wait"; f.clientActiveAt(f.now()); } };
    const result = await f.send("review the queue item");
    expect(result).toMatchObject({ ok: false, sent: true, inputPhase: "written", reason: "draft_input_changed", personDraft: { via: "terminal_client" } });
    expect(result.error).toContain("Enter was not sent");
    expect(f.seat.body).toBe("review the queue item wait");
    expect(f.submissions).toEqual(["earlier work note"]);
  });

  // Acceptance 7, retained delivery, its release, and a truthful receipt, over the sender's own route (rig send): held is
  // reported as held, not sent; the held-message surface lists it; once the draft ends it's delivered once. Red before:
  // the route answered as sent.
  it("the sender's receipt says held, the seat lists it, and it's released once the draft ends", async () => {
    const f = fixture();
    await f.delivered();
    f.personTypes(DRAFT);
    const response = await f.post("/api/transport/send", { session: SEAT, text: "http message" });
    expect(response.status).toBe(200);
    const receipt = await response.json() as Record<string, unknown>;
    expect(receipt).toMatchObject({ ok: true, outcome: "retained", sent: false, reason: "draft_input_busy", personDraft: { via: "terminal_client" } });
    expect(String(receipt.warning)).toContain("a person is writing a draft in this seat's input");
    const id = (receipt.outboxIds as string[])[0]!;
    const page = await (await f.app.request(`/api/seat/held-messages/${SEAT}`)).json() as { items: Array<Record<string, unknown>> };
    expect(page.items).toEqual([expect.objectContaining({ outboxId: id, senderSession: "sender@test", body: "http message",
      delivery: expect.objectContaining({ state: "held", reason: "draft_input_busy" }) })]);
    expect(f.seat.body).toBe(DRAFT);
    f.submissions.push(f.seat.body); f.seat.body = ""; f.advance();
    expect(await f.repo.deliverDraftHeldMessagesOnIdle(SEAT, "idle")).toBe("done");
    expect(f.submissions.at(-1)).toBe("http message");
    expect(f.outbox.getById(id)!.deliveryState).toBe("delivered");
    await f.repo.deliverDraftHeldMessagesOnIdle(SEAT, "idle");
    expect(f.submissions.filter(text => text === "http message")).toHaveLength(1);
  });

  // Acceptance 8, the queue-notice wake path: "send a queue row instead" protects the draft only if the row's wake doesn't
  // type into it. Red before: the wake was pasted into the draft and submitted with it.
  it("a queue row's wake doesn't type into the draft; it's tried again once the draft ends, and goes once", async () => {
    const f = fixture();
    await f.delivered();
    f.personTypes(DRAFT);
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: SEAT, body: "queued work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", SEAT, null, true);
    await f.repo.drainPendingWakeIntents();
    expect(f.seat.body).toBe(DRAFT);
    expect(f.submissions).toEqual(["earlier work note"]);
    expect(f.repo.getById(item.qitemId)).toMatchObject({ state: "pending", lastNudgeResult: "retained:draft_aware" });
    expect(f.outbox.getById(`wake-intent-${item.qitemId}`)).toMatchObject({ deliveryState: "retained" });
    expect(f.repo.draftHeldIdleRetryOwns(SEAT)).toBe(true);
    f.submissions.push(f.seat.body); f.seat.body = ""; f.advance();
    expect(await f.repo.retryDraftHeldWakesOnIdle(SEAT, "idle")).toBe("done");
    expect(f.submissions).toHaveLength(3);
    expect(f.submissions[2]).toContain(item.qitemId);
    expect(f.outbox.getById(`wake-intent-${item.qitemId}`)!.deliveryState).toBe("delivered");
    await f.repo.retryDraftHeldWakesOnIdle(SEAT, "idle");
    expect(f.submissions).toHaveLength(3);
  });

  // Past the window, the wake ladder tells the row's owner and its sender the wake is still held. At this seat there's no
  // draft-aware guard to name: what holds the wake is a person's draft. Red before: the texts named the seat's "draft-aware
  // guard", which this seat doesn't have.
  it("past the window, the owner's escalation and the sender's notice name the person's draft, not a guard", async () => {
    const f = fixture();
    await f.delivered();
    f.personTypes(DRAFT);
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: SEAT, body: "queued work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", SEAT, null, true);
    await f.repo.drainPendingWakeIntents();
    expect(f.repo.getById(item.qitemId)).toMatchObject({ state: "pending", lastNudgeResult: "retained:draft_aware" });
    f.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(Date.now() - 45 * 60_000).toISOString(), item.qitemId);
    const { runWakeLadderTick } = await import("../src/domain/queue-wake-ladder.js");
    const tick = () => runWakeLadderTick({ db: f.db, queueRepo: f.repo, retryCap: 3, retryIntervalSeconds: 0, unconfirmedWindowMinutes: 30,
      resolveOrchestrator: () => "orch@test", attemptWake: async () => "verified" });
    await tick(); await tick();
    const escalation = f.repo.listTransitions(item.qitemId).map(t => t.transitionNote ?? "").filter(n => n.startsWith("escalation-rung:"));
    expect(escalation[0]).toContain("held for a person's draft in worker@test's input for 45 min (0 retries): each try stopped before typing anything into it");
    expect(escalation.join("\n")).not.toContain("draft-aware guard");
    const notice = f.db.prepare("SELECT body FROM outbox_entries WHERE outbox_id LIKE 'held-sender-notice-%'").all() as Array<{ body: string }>;
    expect(notice).toHaveLength(1);
    expect(notice[0]!.body).toContain(`Your queue row ${item.qitemId} to worker@test is still held after 45 min (0 retries): a person is writing a draft in worker@test's input`);
    expect(notice[0]!.body).not.toContain("draft-aware guard");
    expect(f.seat.body).toBe(DRAFT);
  });

  // Review F1: a message already held for a person's draft stays held while that draft is there, even once OpenRig can no
  // longer see the person: their terminal detached, or the daemon started again and lost its in-memory marks. Each retry
  // types nothing into the unchanged draft; once the box reads empty, the message goes, once. Red before: the retry read
  // the draft as unknown authorship and joined and submitted it.
  it.each(["detach", "restart"] as const)("a held message stays held through a %s while the draft is there, then goes once", async lost => {
    const first = fixture();
    await first.delivered();
    first.personTypes(DRAFT);
    const held = await first.send("review the queue item");
    expect(held).toMatchObject({ outcome: "retained", sent: false, personDraft: { via: "terminal_client" } });
    if (lost === "detach") first.clientActiveAt(null);
    const f = lost === "restart" ? first.restarted() : first;
    // After a restart the person's terminal is still attached and was just active: OpenRig only lost its own marks.
    if (lost === "restart") f.clientActiveAt(f.now());
    for (let i = 0; i < 2; i++) {
      expect(await f.repo.deliverDraftHeldMessagesOnIdle(SEAT, "idle")).toBe("draft");
      expect(f.seat.body).toBe(DRAFT);
      expect(f.pasted().filter(p => p.includes("review the queue item"))).toEqual([]);
    }
    expect(f.held().map(h => h.body)).toEqual(["review the queue item"]);
    // The person sends (or clears) their draft; the box reads empty.
    f.seat.body = ""; f.advance();
    expect(await f.repo.deliverDraftHeldMessagesOnIdle(SEAT, "idle")).toBe("done");
    await f.repo.deliverDraftHeldMessagesOnIdle(SEAT, "idle");
    expect(f.submissions.filter(text => text.includes("review the queue item"))).toEqual(["review the queue item"]);
    expect(f.held()).toEqual([]);
  });

  it.each(["detach", "restart"] as const)("a held queue wake stays held through a %s while the draft is there, then goes once", async lost => {
    const first = fixture();
    await first.delivered();
    first.personTypes(DRAFT);
    const item = await first.repo.create({ sourceSession: "sender@test", destinationSession: SEAT, body: "queued work", nudge: false });
    first.repo.stageWakeIntent(item.qitemId, "sender@test", SEAT, null, true);
    await first.repo.drainPendingWakeIntents();
    expect(first.repo.getById(item.qitemId)).toMatchObject({ state: "pending", lastNudgeResult: "retained:draft_aware" });
    if (lost === "detach") first.clientActiveAt(null);
    const f = lost === "restart" ? first.restarted() : first;
    // After a restart the person's terminal is still attached and was just active: OpenRig only lost its own marks.
    if (lost === "restart") f.clientActiveAt(f.now());
    expect(await f.repo.retryDraftHeldWakesOnIdle(SEAT, "idle")).toBe("draft");
    expect(f.seat.body).toBe(DRAFT);
    expect(f.submissions.filter(text => text.includes(item.qitemId))).toEqual([]);
    expect(f.repo.getById(item.qitemId)).toMatchObject({ state: "pending", lastNudgeResult: "retained:draft_aware" });
    f.seat.body = ""; f.advance(5_000);
    expect(await f.repo.retryDraftHeldWakesOnIdle(SEAT, "idle")).toBe("done");
    await f.repo.retryDraftHeldWakesOnIdle(SEAT, "idle");
    expect(f.submissions.filter(text => text.includes(item.qitemId))).toHaveLength(1);
    expect(f.outbox.getById(`wake-intent-${item.qitemId}`)!.deliveryState).toBe("delivered");
  });

  // Review F2: the person-input check before the Enter runs in the Enter's own last step, after the adapter's awaited pane
  // lookup. A person who types (here through OpenRig's own terminal) while that lookup is pending gets no Enter; both
  // texts stay in the box. Red before: the check ran before the lookup, and the Enter submitted both.
  it("a person typing during the Enter's pane lookup gets no Enter: both texts stay", async () => {
    const f = fixture();
    await f.delivered();
    f.clientActiveAt(f.now() - 60_000);
    const listPanes = vi.mocked(f.tmux.listPanes);
    const real = listPanes.getMockImplementation()!;
    const pastes = f.pasted().length;
    let typed = false;
    listPanes.mockImplementation(async (...args) => {
      if (!typed && f.pasted().length > pastes) { typed = true; await f.tmux.humanInput(SEAT, async () => { f.seat.body += " and also"; }); }
      return real(...args);
    });
    const result = await f.send("review the queue item");
    expect(typed).toBe(true);
    expect(result).toMatchObject({ ok: false, sent: true, inputPhase: "written", reason: "draft_input_changed", personDraft: { via: "openrig_terminal" } });
    expect(result.error).toContain("Enter was not sent");
    expect(f.seat.body).toBe("review the queue item and also");
    expect(f.submissions).toEqual(["earlier work note"]);
  });

  // Review R1-F1: the check for a person's typing reads the box in the Enter's last step. A Claude seat whose native
  // conversation changes while that read is pending (an in-place /clear, say: the same pane and occupant, a new resume
  // token) takes no Enter, whatever the read then shows, and the result says the recipient changed. Red before: the move
  // of that check into the Enter's last step dropped this recheck, and the Enter went to the new conversation.
  const enterCheckRead = (f: ReturnType<typeof fixture>, onRead: (screen: string | null) => string | null) => {
    const capture = vi.mocked(f.tmux.capturePaneContent);
    const real = capture.getMockImplementation()!;
    const pastes = f.pasted().length;
    let read = false;
    capture.mockImplementation(async (name: string, lines?: number, o?: { escapeSequences?: boolean }) => {
      const screen = await real(name, lines, o);
      // The Enter check's own read: the first plain 30-line read after this send's paste.
      if (read || f.pasted().length === pastes || o?.escapeSequences || lines !== 30) return screen;
      read = true;
      return onRead(screen);
    });
    return () => read;
  };
  it.each(["own", "empty", "unreadable"] as const)("a Claude conversation change during the Enter's box read takes no Enter (the read shows %s)", async shows => {
    const f = fixture();
    await f.delivered();
    // A person's terminal attached and active, so the check before the Enter reads the box.
    f.clientActiveAt(f.now());
    const readDone = enterCheckRead(f, screen => {
      f.db.prepare("UPDATE sessions SET resume_token = ? WHERE id = 'sa'").run("conversation-after-clear");
      return shows === "own" ? screen : shows === "empty" ? f.seat.history + frame("").screen : null;
    });
    const result = await f.send("review the queue item");
    expect(readDone()).toBe(true);
    expect(result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
    expect(result.error).toContain("Enter was not sent");
    expect(f.seat.body).toBe("review the queue item");
    expect(f.submissions).toEqual(["earlier work note"]);
  });

  it("with the Claude conversation unchanged during that read, the message goes as before", async () => {
    const f = fixture();
    await f.delivered();
    f.clientActiveAt(f.now());
    const readDone = enterCheckRead(f, screen => screen);
    const result = await f.send("review the queue item");
    expect(readDone()).toBe(true);
    expect(result).toMatchObject({ ok: true });
    expect(f.submissions).toEqual(["earlier work note", "review the queue item"]);
  });

  // The same, on the common path where no person's input is seen: the check's own await (reading the terminal's activity)
  // comes after the adapter's other awaits, and the key's identity checks compare pane and occupant only. A Claude
  // conversation change during that await takes no Enter. Red before: the recheck ran only after a box read, so this
  // path sent the Enter to the new conversation.
  it.each([true, false])("with no person input, a Claude conversation change during the Enter check's await takes no Enter (changed: %s)", async changed => {
    const f = fixture();
    await f.delivered();
    const original = f.guard.personInputSince.bind(f.guard);
    const pastes = f.pasted().length;
    let paused = false;
    vi.spyOn(f.guard, "personInputSince").mockImplementation(async (name, since, o) => {
      if (!paused && f.pasted().length > pastes) {
        paused = true;
        if (changed) f.db.prepare("UPDATE sessions SET resume_token = ? WHERE id = 'sa'").run("conversation-after-clear");
      }
      return original(name, since, o);
    });
    const result = await f.send("review the queue item");
    expect(paused).toBe(true);
    if (changed) {
      expect(result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
      expect(result.error).toContain("Enter was not sent");
      expect(f.seat.body).toBe("review the queue item");
      expect(f.submissions).toEqual(["earlier work note"]);
    } else {
      expect(result).toMatchObject({ ok: true });
      expect(f.submissions).toEqual(["earlier work note", "review the queue item"]);
    }
  });

  // `rig send --wait-for-idle`: on a seat whose last hook reports idle, the wait ends at once whatever the box holds, so it
  // never protected a draft by itself. Red before: the message joined the draft. Now the draft is kept, as for a plain send.
  it("--wait-for-idle on the named draft case: the wait ends at once on an idle seat, and the draft is kept", async () => {
    const f = fixture({ freshIdleHook: true });
    await f.delivered();
    f.personTypes(DRAFT);
    const result = await f.send("review the queue item", "sender@test", { waitForIdleMs: 5_000 });
    expect(result).toMatchObject({ outcome: "retained", sent: false, personDraft: { via: "terminal_client" } });
    expect(f.seat.body).toBe(DRAFT);
    expect(f.submissions).toEqual(["earlier work note"]);
  });
});

describe("authorship OpenRig can't establish delivers as before and says so (fail open)", () => {
  // Red before: no statement about authorship.
  it("with no terminal a person can type in attached, a draft is joined as before, and the result says why", async () => {
    const f = fixture();
    await f.delivered();
    f.advance(); f.seat.body = DRAFT; f.clientActiveAt(null);
    const result = await f.send("review the queue item");
    expect(result).toMatchObject({ ok: true });
    expect(f.submissions.at(-1)).toBe(`${DRAFT}review the queue item`);
    expect(result.warning).toContain("transport.draft_delivery is deliver");
    expect(result.warning).toContain("OpenRig couldn't tell whether a person wrote that draft (no terminal a person can type in is attached to it)");
  });

  it("with nobody at the terminal since OpenRig last touched the input, a draft is joined as before, and said", async () => {
    const f = fixture();
    await f.delivered();
    f.advance(); f.seat.body = DRAFT; f.clientActiveAt(f.now() - 60_000);
    const result = await f.send("review the queue item");
    expect(f.submissions.at(-1)).toBe(`${DRAFT}review the queue item`);
    expect(result.warning).toContain("nobody typed at its terminal since OpenRig last typed into its input or read it clear");
  });

  // After a restart OpenRig has no record of touching the seat's input, so it can't tell when the text arrived.
  it("before OpenRig has touched the seat's input, a draft is joined as before, and said", async () => {
    const f = fixture();
    f.seat.body = DRAFT; f.clientActiveAt(f.now() - 5_000);
    const result = await f.send("review the queue item");
    expect(f.submissions).toEqual([`${DRAFT}review the queue item`]);
    expect(result.warning).toContain("since the daemon started");
  });
});

describe("unchanged around it", () => {
  it("transport.draft_delivery refuse still refuses a draft, a person's included, and holds nothing", async () => {
    const f = fixture({ draftDelivery: "refuse" });
    await f.delivered();
    f.personTypes(DRAFT);
    const result = await f.send("review the queue item");
    expect(result).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
    expect(result.personDraft).toBeUndefined();
    expect(f.seat.body).toBe(DRAFT);
    expect(f.held()).toEqual([]);
  });

  it("managed compaction's own input keeps its draft rule", async () => {
    const f = fixture();
    await f.delivered();
    f.personTypes(DRAFT);
    const result = await f.send("/compact", "daemon@system", { openrigNotice: true, allowDraftWhileIdle: true });
    expect(result.personDraft).toBeUndefined();
    expect(f.submissions.at(-1)).toBe(`${DRAFT}/compact`);
  });

  it("a draft-aware seat keeps its own guard's hold, with no person-draft mark", async () => {
    const f = fixture();
    await f.guard.set("a", { mode: "draft-aware" }, "human@test", "keep drafts");
    await f.delivered();
    f.personTypes(DRAFT);
    const result = await f.send("review the queue item");
    expect(result).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(result.personDraft).toBeUndefined();
    expect(JSON.parse(f.held()[0]!.tags!)).toEqual(["delivery:draft-eligible"]);
    expect(f.seat.body).toBe(DRAFT);
  });
});
