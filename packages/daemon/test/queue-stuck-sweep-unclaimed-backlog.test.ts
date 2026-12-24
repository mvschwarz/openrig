// #2430: a seat that reads its rows without claiming them (a person's front door) and has no delegation parent or
// escalates_to route got a stuck-sweep finding for every unclaimed row, addressed back to itself, which already holds
// that row. It now gets one standing notice for those rows. A seat with a route keeps a finding per row at that route,
// an address that isn't an agent seat keeps a finding per row, and claimed rows behave as before.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { runStuckSweep, createStuckSweepStatus, STUCK_SWEEP_FINDING_TAG, unclaimedBacklogTag } from "../src/domain/queue-stuck-sweep.js";
import { giveNetworkInstructions, GUIDANCE_RECHECK_MS } from "../src/domain/network/network-instructions.js";
import type { NetworkBinding } from "../src/domain/network/network-bindings.js";
import type { HubSession } from "../src/domain/network/hub-client.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("stuck sweep: unclaimed rows of a seat with no escalation route (#2430)", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let queue: QueueRepository;
  let seq: number;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    rigs = new RigRepository(db);
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    seq = 0;
  });
  afterEach(() => db.close());

  function seat(rigName: string, logicalId: string, session: string) {
    const rig = rigs.listRigs().find((r) => r.name === rigName) ?? rigs.createRig(rigName);
    const node = rigs.addNode(rig.id, logicalId, { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status) VALUES (?,?,?,?)").run(`session-${++seq}`, node.id, session, "running");
    return { rig, node, session };
  }
  /** One pass at the unclaimed threshold `age` (minutes), as of `now`. */
  async function sweep(age = 60, now?: Date) {
    return runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(), unclaimedAgeMinutes: age, now, log: () => {},
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null });
  }
  /** A task for `destination`, actionable since `minutesAgo` (fixture aging of existing facts, as the sweep tests do). */
  async function work(destination: string, minutesAgo = 90): Promise<QueueItem> {
    const row = await queue.create({ sourceSession: "sender@lane", destinationSession: destination, body: "Decide the scope",
      summary: "Scope decision needed", nudge: false });
    const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(at, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at, row.qitemId);
    return row;
  }
  /** Every finding the sweep filed to `session`, open or closed, read whole. */
  const findingsTo = (session: string): QueueItem[] => queue.list({ limit: 500 })
    .filter((item) => item.destinationSession === session && (item.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG))
    .map((item) => queue.getById(item.qitemId)!);
  const isOpen = (item: QueueItem) => ["pending", "in-progress", "blocked"].includes(item.state);
  /** Every standing notice filed for `seat`'s rows, wherever it went, open or closed, read whole. */
  const backlogOf = (seat: string): QueueItem[] => queue.list({ limit: 500 })
    .filter((item) => (item.tags ?? []).includes(unclaimedBacklogTag(seat)))
    .map((item) => queue.getById(item.qitemId)!);
  let guidanceClock = Date.now();
  /** OpenRig's standing instructions for a network, given to `destination` as the connector gives them
   *  (giveNetworkInstructions), actionable since `minutesAgo`. New `guidance` words give new ones in place of the last. */
  async function networkNotice(destination: string, minutesAgo: number, guidance?: string): Promise<string> {
    const binding = { id: "netb-00000000000000000001", nodeId: "node-net", connectionId: "con_01", networkId: "net01",
      hubSeat: "member@net01", installationId: null } as unknown as NetworkBinding;
    const hub = (guidance === undefined ? {} : { offers: async () => true,
      policy: async () => ({ text: guidance, writtenBy: null, updatedAt: null, note: null }) }) as unknown as HubSession;
    // Past the guidance's re-read interval, so a pass with new words reads them.
    guidanceClock += GUIDANCE_RECHECK_MS;
    const given = await giveNetworkInstructions({ db, queueRepo: queue }, binding, hub, destination, { now: () => guidanceClock });
    expect(given).toEqual({ id: expect.stringMatching(/^qitem-network-instructions-[0-9a-f]{16}-[0-9a-f]{8}$/) });
    const id = given.id!;
    const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(at, id);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at, id);
    return id;
  }

  it("gives a seat with no route one standing notice for its unclaimed rows, not a finding per row, and doesn't repeat it", async () => {
    seat("front", "door.root", "root@front");
    const rows = [await work("root@front"), await work("root@front"), await work("root@front")];
    await sweep();
    const filed = findingsTo("root@front");
    expect(filed).toHaveLength(1);
    const notice = filed[0]!;
    expect(notice).toMatchObject({ state: "pending", summary: "Checked on root@front's work: 3 items nobody has picked up" });
    expect(notice.tags).toContain("stuck-sweep:unclaimed-backlog:root@front");
    // What the seat reads: each row, how to list them, and how to send these findings to a seat that watches it.
    for (const row of rows) expect(notice.body).toContain(row.qitemId);
    expect(notice.body).toContain("rig queue list --destination root@front --state pending");
    expect(notice.body).toContain("escalates_to");
    // Later passes keep the same one notice.
    await sweep();
    await sweep();
    expect(findingsTo("root@front")).toHaveLength(1);
    // A new unclaimed row joins it rather than adding a finding.
    const fourth = await work("root@front");
    await sweep();
    const after = findingsTo("root@front");
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ qitemId: notice.qitemId, state: "pending", summary: "Checked on root@front's work: 4 items nobody has picked up" });
    expect(after[0]!.body).toContain(fourth.qitemId);
  });

  it("leaves claimed rows out of the notice and closes it once the seat has claimed them all", async () => {
    seat("front", "door.root", "root@front");
    const claimed = await work("root@front");
    const waiting = await work("root@front");
    queue.claim({ qitemId: claimed.qitemId, destinationSession: "root@front" });
    await sweep();
    const [notice] = findingsTo("root@front");
    expect(notice).toMatchObject({ state: "pending", summary: "Checked on root@front's work: 1 item nobody has picked up" });
    expect(notice!.body).toContain(waiting.qitemId);
    expect(notice!.body).not.toContain(claimed.qitemId);
    queue.claim({ qitemId: waiting.qitemId, destinationSession: "root@front" });
    await sweep();
    expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    expect(findingsTo("root@front")).toHaveLength(1);
  });

  it("doesn't file again for rows whose notice someone closed; a newer unclaimed row files one new notice for all of them", async () => {
    seat("front", "door.root", "root@front");
    const old = await work("root@front", 240);
    await sweep();
    const [first] = findingsTo("root@front");
    queue.update({ qitemId: first!.qitemId, actorSession: "root@front", state: "done", closureReason: "no-follow-on", transitionNote: "read" });
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(new Date(Date.now() - 180 * 60_000).toISOString(), first!.qitemId);
    await sweep();
    expect(findingsTo("root@front").filter(isOpen)).toHaveLength(0);
    const newer = await work("root@front", 120);
    await sweep();
    const reopened = findingsTo("root@front").filter(isOpen);
    expect(reopened).toHaveLength(1);
    expect(reopened[0]!.summary).toBe("Checked on root@front's work: 2 items nobody has picked up");
    expect(reopened[0]!.body).toContain(old.qitemId);
    expect(reopened[0]!.body).toContain(newer.qitemId);
  });

  // OpenRig's standing instructions for a network, the notice a seat gets when it joins one, are information to read, not
  // work, as the roster-ready notice is. Before, the sweep listed them as unclaimed work: a seat that runs only while its
  // person is in it got a standing notice for them, and since a closed notice holds back only the rows it listed, any
  // row that came after a close, newly given instructions too, filed a new one that listed them again.
  it("leaves OpenRig's network instructions out of the seat's notice: alone, beside work, and newly given after a close", async () => {
    seat("front", "door.root", "root@front");
    const first = await networkNotice("root@front", 240);
    await sweep();
    expect(backlogOf("root@front")).toEqual([]);
    const task = await work("root@front", 120);
    await sweep();
    const [standing, ...more] = backlogOf("root@front");
    expect(more).toEqual([]);
    expect(standing).toMatchObject({ state: "pending", summary: "Checked on root@front's work: 1 item nobody has picked up" });
    expect(standing!.body).toContain(task.qitemId);
    expect(standing!.body).not.toContain(first);
    // Someone closes it. Then the network's guidance changes, and OpenRig gives the seat new instructions in place of the
    // first: a new row, newer than the close.
    queue.update({ qitemId: standing!.qitemId, actorSession: "root@front", state: "done", closureReason: "no-follow-on", transitionNote: "read" });
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(new Date(Date.now() - 100 * 60_000).toISOString(), standing!.qitemId);
    const second = await networkNotice("root@front", 90, "Share build logs and test results.");
    expect(second).not.toBe(first);
    expect(queue.getById(first)).toMatchObject({ state: "done", closureReason: "canceled" });
    await sweep();
    expect(backlogOf("root@front").filter(isOpen)).toEqual([]);
    // Work that comes later still files a new notice, which lists the work and not the instructions.
    const later = await work("root@front", 70);
    await sweep();
    const [reopened, ...others] = backlogOf("root@front").filter(isOpen);
    expect(others).toEqual([]);
    expect(reopened).toMatchObject({ summary: "Checked on root@front's work: 2 items nobody has picked up" });
    for (const id of [task.qitemId, later.qitemId]) expect(reopened!.body).toContain(id);
    for (const id of [first, second]) expect(reopened!.body).not.toContain(id);
  });

  it("a seat attached from an outside program gets a notice for its work alone, not for OpenRig's network instructions", async () => {
    const { node } = seat("hub", "outside", "outside@hub");
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type) VALUES ('bind-outside', ?, 'external_cli')").run(node.id);
    queue.attachTransport({ send: async () => ({ ok: true, verified: true, sent: true, inputPhase: "written" }) } as never);
    const notice = await networkNotice("outside@hub", 240);
    const mentions = () => queue.list({ limit: 500 }).filter((item) => (item.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG))
      .map((item) => queue.getById(item.qitemId)!).filter((item) => item.body.includes(notice));
    await sweep();
    expect(mentions()).toEqual([]);
    // Real work there, woken as any create is, still gets the seat's one notice.
    const task = await queue.create({ sourceSession: "sender@lane", destinationSession: "outside@hub", body: "Decide the scope",
      summary: "Scope decision needed" });
    const at = new Date(Date.now() - 120 * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(at, task.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at, task.qitemId);
    await sweep();
    const [standing, ...more] = backlogOf("outside@hub");
    expect(more).toEqual([]);
    expect(standing!.body).toContain("a seat attached from an outside program");
    expect(standing!.body).toContain(task.qitemId);
    expect(mentions()).toEqual([]);
  });

  it("a notice filed before this change lets go of OpenRig's network instructions: it keeps only the work, then closes", async () => {
    seat("front", "door.root", "root@front");
    const notice = await networkNotice("root@front", 240);
    const task = await work("root@front", 120);
    // Before, the sweep listed the instructions as work. Model that state as the roster-ready case does: file the notice
    // while the row's source isn't OpenRig, then give it back OpenRig's source.
    db.prepare("UPDATE queue_items SET source_session = ? WHERE qitem_id = ?").run("sender@lane", notice);
    await sweep();
    const [standing] = backlogOf("root@front");
    expect(standing).toMatchObject({ state: "pending", summary: "Checked on root@front's work: 2 items nobody has picked up" });
    db.prepare("UPDATE queue_items SET source_session = ? WHERE qitem_id = ?").run(OPENRIG_SENDER, notice);
    await sweep();
    const kept = queue.getById(standing!.qitemId)!;
    expect(kept).toMatchObject({ state: "pending", summary: "Checked on root@front's work: 1 item nobody has picked up" });
    expect(kept.body).toContain(task.qitemId);
    expect(kept.body).not.toContain(notice);
    queue.claim({ qitemId: task.qitemId, destinationSession: "root@front" });
    await sweep();
    expect(queue.getById(standing!.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    expect(backlogOf("root@front").filter(isOpen)).toEqual([]);
  });

  it("files no finding for a queue-only seat's cold watchdog reminder: held and readable at the seat, not stuck (#3076)", async () => {
    const door = seat("front", "door.root", "root@front");
    seat("ops", "watch.desk", "desk@ops");
    rigs.addEdge(door.rig.id, door.node.id, "desk@ops", "escalates_to");
    const reminder = async (tags: string[]) => {
      const row = await queue.create({ qitemId: `qitem-watchdog-${tags.length}`, sourceSession: "watchdog@system", destinationSession: "root@front",
        body: "[OpenRig watchdog scheduler · policy: periodic-reminder · job: j]\nCheck the deploy", summary: "Watchdog (periodic-reminder): Check the deploy",
        tags, nudge: false, wakeTrigger: "openrig" });
      const at = new Date(Date.now() - 90 * 60_000).toISOString();
      db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(at, row.qitemId);
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at, row.qitemId);
      return row;
    };
    const cold = await reminder(["watchdog", "queue-only", "watchdog-job:j", "policy:periodic-reminder"]);
    // The same row without the queue-only mark is an ordinary obligation, and still gets its finding.
    const ordinary = await reminder(["watchdog"]);
    await sweep();
    const tags = findingsTo("desk@ops").flatMap((f) => f.tags ?? []);
    expect(tags).not.toContain(`stuck-sweep:unclaimed-obligation:${cold.qitemId}`);
    expect(tags).toContain(`stuck-sweep:unclaimed-obligation:${ordinary.qitemId}`);
    expect(queue.getById(cold.qitemId)).toMatchObject({ state: "pending", claimedAt: null });
  });

  it("keeps the notice open while the wake ladder is still waking its row", async () => {
    seat("front", "door.root", "root@front");
    const row = await work("root@front");
    await sweep();
    const [notice] = findingsTo("root@front");
    queue.update({ qitemId: row.qitemId, actorSession: "wake-ladder@system", transitionNote: "wake-attempt: 1 of 3" });
    await sweep();
    expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "pending" });
  });

  it.each([false, true])("a per-row finding keeps its open or dismissed disposition across a typing hold (dismissed: %s)", async (dismissed) => {
    const door = seat("front", "door.root", "root@front");
    seat("ops", "watch.desk", "desk@ops");
    rigs.addEdge(door.rig.id, door.node.id, "desk@ops", "escalates_to");
    let sends = 0;
    queue.attachTransport({ send: async () => { sends++; return { ok: true, verified: false }; } });
    const row = await work("root@front");
    await sweep();
    const [finding] = findingsTo("desk@ops");
    expect(finding!.tags).toContain(`stuck-sweep:unclaimed-obligation:${row.qitemId}`);
    if (dismissed) await queue.update({ qitemId: finding!.qitemId, actorSession: "desk@ops", state: "done",
      closureReason: "no-follow-on", transitionNote: "seen" });
    const expected = dismissed ? "done" : "pending";
    const before = queue.getById(row.qitemId)!;
    const sent = sends;
    db.prepare("UPDATE queue_items SET last_nudge_result = 'retained:typing_guard' WHERE qitem_id = ?").run(row.qitemId);
    await sweep();
    expect(queue.getById(finding!.qitemId)?.state).toBe(expected);
    db.prepare("UPDATE queue_items SET last_nudge_result = NULL WHERE qitem_id = ?").run(row.qitemId);
    await sweep();
    await sweep();
    expect(findingsTo("desk@ops").map((f) => ({ id: f.qitemId, state: f.state })))
      .toEqual([{ id: finding!.qitemId, state: expected }]);
    expect(sends).toBe(sent);
    expect(queue.getById(row.qitemId)).toMatchObject({ state: "pending", claimedAt: null,
      tsUpdated: before.tsUpdated, lastNudgeAttempt: before.lastNudgeAttempt });
  });

  it("with an escalates_to route, each unclaimed row's finding goes to that seat, never to the seat itself", async () => {
    const door = seat("front", "door.root", "root@front");
    seat("ops", "watch.desk", "desk@ops");
    rigs.addEdge(door.rig.id, door.node.id, "desk@ops", "escalates_to");
    const rows = [await work("root@front"), await work("root@front")];
    await sweep();
    expect(findingsTo("root@front")).toHaveLength(0);
    const routed = findingsTo("desk@ops");
    expect(routed).toHaveLength(2);
    for (const row of rows) expect(routed.some((f) => f.tags?.includes(`stuck-sweep:unclaimed-obligation:${row.qitemId}`))).toBe(true);
  });

  it("with a delegation parent, the unclaimed rows go to the parent in its one notice for this seat (#2988)", async () => {
    const lead = seat("lane", "work.lead", "lead@lane");
    const parent = seat("lane", "coord.owner", "owner@lane");
    rigs.addEdge(lead.rig.id, parent.node.id, lead.node.id, "delegates_to");
    const row = await work("lead@lane");
    await sweep();
    expect(findingsTo("lead@lane")).toHaveLength(0);
    const filed = findingsTo("owner@lane");
    expect(filed.map((f) => f.tags)).toEqual([expect.arrayContaining(["stuck-sweep:unclaimed-backlog:lead@lane=>owner@lane"])]);
    expect(filed[0]!.body).toContain(row.qitemId);
  });

  it("an address that isn't an agent seat here keeps a finding per row", async () => {
    const rows = [await work("someone@elsewhere"), await work("someone@elsewhere")];
    await sweep();
    const filed = findingsTo("someone@elsewhere");
    expect(filed).toHaveLength(2);
    for (const row of rows) expect(filed.some((f) => f.tags?.includes(`stuck-sweep:unclaimed-obligation:${row.qitemId}`))).toBe(true);
  });

  it("a row that crosses the threshold after its seat's notice closed files a new notice", async () => {
    seat("front", "door.root", "root@front");
    const first = await work("root@front");
    await sweep();
    const [notice] = findingsTo("root@front");
    queue.claim({ qitemId: first.qitemId, destinationSession: "root@front" });
    await sweep();
    expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "done" });
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(new Date(Date.now() - 20 * 60_000).toISOString(), notice!.qitemId);
    // Pending since before the close, past the threshold only after it: the closed notice never stood for it.
    const later = await work("root@front", 70);
    await sweep();
    const open = findingsTo("root@front").filter(isOpen);
    expect(open).toHaveLength(1);
    expect(open[0]!.body).toContain(later.qitemId);
  });

  it("a raised threshold doesn't close a notice whose rows are still unclaimed, and restoring it keeps them listed", async () => {
    seat("front", "door.root", "root@front");
    const row = await work("root@front", 90);
    await sweep();
    const [notice] = findingsTo("root@front");
    await sweep(120);
    expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "pending" });
    expect(queue.getById(notice!.qitemId)!.body).toContain(row.qitemId);
    await sweep(60);
    const open = findingsTo("root@front").filter(isOpen);
    expect(open).toHaveLength(1);
    expect(open[0]!.body).toContain(row.qitemId);
  });

  it("closing a notice holds back only the rows it listed: a younger row that becomes eligible later files a new one", async () => {
    seat("front", "door.root", "root@front");
    await work("root@front", 240);
    const younger = await work("root@front", 10);
    await sweep();
    const [first] = findingsTo("root@front");
    expect(first!.body).not.toContain(younger.qitemId);
    queue.update({ qitemId: first!.qitemId, actorSession: "root@front", state: "done", closureReason: "no-follow-on", transitionNote: "read the listed rows" });
    await sweep(60, new Date(Date.now() + 65 * 60_000));
    const open = findingsTo("root@front").filter(isOpen);
    expect(open).toHaveLength(1);
    expect(open[0]!.body).toContain(younger.qitemId);
  });

  it("keeps a row the wake ladder is waking listed in the open notice beside the others", async () => {
    seat("front", "door.root", "root@front");
    const laddered = await work("root@front");
    const other = await work("root@front");
    await sweep();
    const [notice] = findingsTo("root@front");
    queue.update({ qitemId: laddered.qitemId, actorSession: "wake-ladder@system", transitionNote: "wake-attempt: 1 of 3" });
    await sweep();
    const after = queue.getById(notice!.qitemId)!;
    expect(after).toMatchObject({ state: "pending", summary: "Checked on root@front's work: 2 items nobody has picked up" });
    expect(after.body).toContain(laddered.qitemId);
    expect(after.body).toContain(other.qitemId);
  });

  it("once the seat declares the escalates_to edge its notice suggests, each row's finding goes to the watcher and the notice closes", async () => {
    const door = seat("front", "door.root", "root@front");
    const row = await work("root@front");
    await sweep();
    const [notice] = findingsTo("root@front");
    seat("ops", "watch.desk", "desk@ops");
    rigs.addEdge(door.rig.id, door.node.id, "desk@ops", "escalates_to");
    await sweep();
    expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "done" });
    expect(findingsTo("desk@ops").map((f) => f.tags)).toEqual([expect.arrayContaining([`stuck-sweep:unclaimed-obligation:${row.qitemId}`])]);
  });

  it("a seat with a declared delegation parent that has no session keeps a finding per row, not a notice that says it has none", async () => {
    const lead = seat("lane", "work.lead", "lead@lane");
    const parent = rigs.addNode(lead.rig.id, "coord.owner", { runtime: "claude-code" });
    rigs.addEdge(lead.rig.id, parent.id, lead.node.id, "delegates_to");
    const row = await work("lead@lane");
    await sweep();
    const filed = findingsTo("lead@lane");
    expect(filed).toHaveLength(1);
    expect(filed[0]!.tags).toContain(`stuck-sweep:unclaimed-obligation:${row.qitemId}`);
  });

  it("keeps the notice when a row's own finding at its new route couldn't be written", async () => {
    const door = seat("front", "door.root", "root@front");
    const row = await work("root@front");
    await sweep();
    const [notice] = findingsTo("root@front");
    seat("ops", "watch.desk", "desk@ops");
    rigs.addEdge(door.rig.id, door.node.id, "desk@ops", "escalates_to");
    db.exec("CREATE TRIGGER fail_watcher_finding BEFORE INSERT ON queue_items WHEN NEW.destination_session = 'desk@ops' BEGIN SELECT RAISE(ABORT, 'finding write failed'); END");
    const result = await sweep();
    expect(result).toMatchObject({ outcome: "failed", error: expect.stringContaining("finding write failed") });
    expect(findingsTo("desk@ops")).toHaveLength(0);
    // Detecting the route isn't a finding there: the row stays in the notice until one is written.
    expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "pending" });
    expect(queue.getById(notice!.qitemId)!.body).toContain(row.qitemId);
  });

  /** The notice's body without its list of rows, or with that list cut short, as an unreadable stored body would be. */
  function breakRowList(qitemId: string, how: "missing" | "malformed") {
    const prefix = "Every row this notice stands for: ";
    const body = queue.getById(qitemId)!.body.split("\n").filter((line) => !line.startsWith(prefix)).join("\n");
    db.prepare("UPDATE queue_items SET body = ? WHERE qitem_id = ?").run(how === "malformed" ? `${body}\n${prefix}[` : body, qitemId);
  }

  it.each(["missing", "malformed"] as const)("never closes a notice whose list of rows is %s", async (how) => {
    seat("front", "door.root", "root@front");
    await work("root@front", 90);
    await sweep();
    const [notice] = findingsTo("root@front");
    breakRowList(notice!.qitemId, how);
    await sweep(120);
    expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "pending" });
  });

  it("a closed notice whose list of rows is unreadable doesn't file again for the same rows", async () => {
    seat("front", "door.root", "root@front");
    await work("root@front", 90);
    await sweep();
    const [notice] = findingsTo("root@front");
    queue.update({ qitemId: notice!.qitemId, actorSession: "root@front", state: "done", closureReason: "no-follow-on", transitionNote: "read" });
    breakRowList(notice!.qitemId, "missing");
    await sweep();
    expect(findingsTo("root@front").filter(isOpen)).toHaveLength(0);
  });

  it("stands for every row past the 20 it lists: a row only counted keeps the notice open", async () => {
    seat("front", "door.root", "root@front");
    const rows: QueueItem[] = [];
    for (let i = 0; i < 25; i++) rows.push(await work("root@front", 90));
    await sweep();
    const [notice] = findingsTo("root@front");
    expect(notice!.body.split("\n").filter((line) => line.startsWith("- qitem-"))).toHaveLength(20);
    const counted = rows.find((r) => !notice!.body.includes(`- ${r.qitemId}`))!;
    for (const r of rows) if (r.qitemId !== counted.qitemId) queue.claim({ qitemId: r.qitemId, destinationSession: "root@front" });
    await sweep(120);
    const after = queue.getById(notice!.qitemId)!;
    expect(after).toMatchObject({ state: "pending", summary: "Checked on root@front's work: 1 item nobody has picked up" });
    expect(after.body).toContain(`- ${counted.qitemId}`);
  });

  // Routing isn't resolution. A notice its owner parked with a live wake isn't closed because the rows it stood for went
  // elsewhere for now (a typing hold, a finding of their own, a delegation parent's notice): it stays parked with its wake
  // and keeps listing them, so a row that comes back rejoins it, and it closes as before once every row is resolved. With
  // no live wake, the notice closes on routing as it always has.
  describe("a notice its owner parked with a live wake, when its rows are routed elsewhere", () => {
    const prefix = "Every row this notice stands for: ";
    const jobState = (jobId: string) => (db.prepare("SELECT state FROM watchdog_jobs WHERE job_id = ?").get(jobId) as { state: string }).state;
    /** The rows a notice's own list says it stands for, sorted. */
    const listedBy = (qitemId: string): string[] => {
      const line = queue.getById(qitemId)!.body.split("\n").reverse().find((l) => l.startsWith(prefix));
      return line ? (JSON.parse(line.slice(prefix.length)) as string[]).sort() : [];
    };
    /** The seat's typing guard holds the row's wake, or lets it go, recorded as the typing-hold test above records it. */
    const typingHold = (qitemId: string, held: boolean) =>
      db.prepare("UPDATE queue_items SET last_nudge_result = ? WHERE qitem_id = ?").run(held ? "retained:typing_guard" : null, qitemId);
    /** The notice's owner parks it to decide later, with a timed wake unless `wakeAfterSeconds` is null; the wake's job. */
    function park(qitemId: string, owner = "root@front", wakeAfterSeconds: number | null = 3600): string | undefined {
      queue.update({ qitemId, actorSession: owner, state: "blocked", blockedOn: "external:decision",
        transitionNote: "deciding this at 12:24", ...(wakeAfterSeconds === null ? {} : { wakeAfterSeconds }) });
      return queue.getParkWakeStatus(qitemId)?.ref;
    }
    /** Still parked on its blocker, with this timer as its current wake, armed, and its job running. */
    function expectStillParked(qitemId: string, jobId: string, owner = "root@front") {
      expect(queue.getById(qitemId)).toMatchObject({ state: "blocked", blockedOn: "external:decision", destinationSession: owner });
      expect(queue.getParkWakeStatus(qitemId)).toMatchObject({ kind: "timer", ref: jobId, phase: "armed", live: true });
      expect(jobState(jobId)).toBe("active");
    }
    /** A seat with no route, one unclaimed row, its notice, and the seat's park of that notice with a live timer. */
    async function parkedNotice() {
      const door = seat("front", "door.root", "root@front");
      const row = await work("root@front");
      await sweep();
      const [notice] = findingsTo("root@front");
      const jobId = park(notice!.qitemId)!;
      return { door, row, notice: queue.getById(notice!.qitemId)!, jobId };
    }

    it("stays parked with its wake while its only row is under a typing hold, and the row rejoins it when the hold clears", async () => {
      const { row, notice, jobId } = await parkedNotice();
      typingHold(row.qitemId, true);
      await sweep();
      await sweep();
      expectStillParked(notice.qitemId, jobId);
      expect(queue.getById(notice.qitemId)!.body).toBe(notice.body);
      typingHold(row.qitemId, false);
      await sweep();
      await sweep();
      expectStillParked(notice.qitemId, jobId);
      expect(listedBy(notice.qitemId)).toEqual([row.qitemId]);
      // The row came back to the notice it was on: no new notice, and no new wake for anyone.
      expect(findingsTo("root@front").map((f) => f.qitemId)).toEqual([notice.qitemId]);
    });

    it("stays parked with its wake while its row has a finding of its own, and closes as before once the row is claimed", async () => {
      const { door, row, notice, jobId } = await parkedNotice();
      seat("ops", "watch.desk", "desk@ops");
      rigs.addEdge(door.rig.id, door.node.id, "desk@ops", "escalates_to");
      await sweep();
      await sweep();
      expect(findingsTo("desk@ops").map((f) => f.tags)).toEqual([expect.arrayContaining([`stuck-sweep:unclaimed-obligation:${row.qitemId}`])]);
      expectStillParked(notice.qitemId, jobId);
      expect(listedBy(notice.qitemId)).toEqual([row.qitemId]);
      queue.claim({ qitemId: row.qitemId, destinationSession: "root@front" });
      await sweep();
      expect(queue.getById(notice.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
      expect(jobState(jobId)).toBe("terminal");
    });

    it("stays parked with its wake when its row moves into the notice of the seat's new delegation parent", async () => {
      const lead = seat("lane", "work.lead", "lead@lane");
      const row = await work("lead@lane");
      await sweep();
      const [notice] = findingsTo("lead@lane");
      expect(notice!.tags).toContain("stuck-sweep:unclaimed-backlog:lead@lane");
      const jobId = park(notice!.qitemId, "lead@lane")!;
      const parent = seat("lane", "coord.owner", "owner@lane");
      rigs.addEdge(lead.rig.id, parent.node.id, lead.node.id, "delegates_to");
      await sweep();
      await sweep();
      // The parent's one notice for this seat has the row, and woke the parent.
      const toParent = findingsTo("owner@lane");
      expect(toParent.map((f) => f.tags)).toEqual([expect.arrayContaining(["stuck-sweep:unclaimed-backlog:lead@lane=>owner@lane"])]);
      expect(toParent[0]!.body).toContain(row.qitemId);
      // The seat's own parked notice keeps its park, its wake and its list.
      expectStillParked(notice!.qitemId, jobId, "lead@lane");
      expect(listedBy(notice!.qitemId)).toEqual([row.qitemId]);
      expect(findingsTo("lead@lane")).toHaveLength(1);
    });

    it("a mixed list keeps the park and wake, and the resolved row stays on the list a closed notice holds back", async () => {
      seat("front", "door.root", "root@front");
      const resolved = await work("root@front");
      const routed = await work("root@front");
      await sweep();
      const [notice] = findingsTo("root@front");
      const jobId = park(notice!.qitemId)!;
      queue.claim({ qitemId: resolved.qitemId, destinationSession: "root@front" });
      typingHold(routed.qitemId, true);
      await sweep();
      await sweep();
      expectStillParked(notice!.qitemId, jobId);
      expect(listedBy(notice!.qitemId)).toEqual([resolved.qitemId, routed.qitemId].sort());
      expect(findingsTo("root@front").map((f) => f.qitemId)).toEqual([notice!.qitemId]);
      // The held row is claimed too: every row is resolved now, so the notice closes as before and its timer stops. Its list
      // still names both rows, which is what holds them back from a new notice.
      typingHold(routed.qitemId, false);
      queue.claim({ qitemId: routed.qitemId, destinationSession: "root@front" });
      await sweep();
      expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
      expect(jobState(jobId)).toBe("terminal");
      expect(listedBy(notice!.qitemId)).toEqual([resolved.qitemId, routed.qitemId].sort());
      await sweep();
      expect(findingsTo("root@front").filter(isOpen)).toHaveLength(0);
    });

    it("a park on another queue item, a blocker rather than a timer, is kept too, and that item's close still brings it back", async () => {
      seat("front", "door.root", "root@front");
      seat("ops", "watch.desk", "desk@ops");
      const row = await work("root@front");
      await sweep();
      const [notice] = findingsTo("root@front");
      const blocker = await queue.create({ sourceSession: "root@front", destinationSession: "desk@ops", body: "Check the vendor's answer",
        summary: "Vendor check", nudge: false });
      queue.update({ qitemId: notice!.qitemId, actorSession: "root@front", state: "blocked", blockedOn: blocker.qitemId,
        transitionNote: "deciding this after the vendor check" });
      expect(queue.getParkWakeStatus(notice!.qitemId)).toMatchObject({ kind: "blocker", ref: blocker.qitemId, live: true });
      typingHold(row.qitemId, true);
      await sweep();
      await sweep();
      expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "blocked", blockedOn: blocker.qitemId });
      expect(queue.getParkWakeStatus(notice!.qitemId)).toMatchObject({ kind: "blocker", ref: blocker.qitemId, live: true });
      expect(listedBy(notice!.qitemId)).toEqual([row.qitemId]);
      // The vendor check closes: the park it was waiting on ends, and the notice is back with its owner.
      queue.update({ qitemId: blocker.qitemId, actorSession: "desk@ops", state: "done", closureReason: "no-follow-on", transitionNote: "checked" });
      expect(queue.getById(notice!.qitemId)!.state).toBe("pending");
    });

    it.each(["fired", "cleared", "none"] as const)("with no live wake (%s), a notice whose only row is under a typing hold closes as before", async (how) => {
      seat("front", "door.root", "root@front");
      const row = await work("root@front");
      await sweep();
      const [notice] = findingsTo("root@front");
      const jobId = park(notice!.qitemId, "root@front", how === "none" ? null : 3600);
      if (how === "fired") queue.recordWatchdogWakeAttempt(jobId!, "verified");
      if (how === "cleared") expect(queue.clearParkTimer({ qitemId: notice!.qitemId, actorSession: "root@front" }).cleared).toBe(true);
      expect(queue.getParkWakeStatus(notice!.qitemId)?.live ?? false).toBe(false);
      typingHold(row.qitemId, true);
      await sweep();
      // The held row leaves its list before it closes, so it isn't held back: once the hold clears it gets a new notice.
      expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
      expect(listedBy(notice!.qitemId)).toEqual([]);
      typingHold(row.qitemId, false);
      await sweep();
      const open = findingsTo("root@front").filter(isOpen);
      expect(open.map((f) => f.qitemId)).not.toContain(notice!.qitemId);
      expect(open).toHaveLength(1);
      expect(open[0]!.body).toContain(row.qitemId);
    });

    // A parked notice for rows A and B, with A only routed away while B still stands: its ordinary rewrite keeps A on the
    // list, so once B is claimed it still reads A as routed and stays parked, and A comes back to it.
    /** A seat with no route, rows A and B, their notice, and the seat's park of that notice with a live timer. */
    async function parkedPair() {
      seat("front", "door.root", "root@front");
      const a = await work("root@front");
      const b = await work("root@front");
      await sweep();
      const [notice] = findingsTo("root@front");
      expect(listedBy(notice!.qitemId)).toEqual([a.qitemId, b.qitemId].sort());
      const jobId = park(notice!.qitemId)!;
      return { a, b, notice: queue.getById(notice!.qitemId)!, jobId };
    }

    it("keeps a row on a typing hold on its list while another stands, so claiming the other doesn't close it", async () => {
      const { a, b, notice, jobId } = await parkedPair();
      typingHold(a.qitemId, true);
      await sweep();
      expectStillParked(notice.qitemId, jobId);
      expect(listedBy(notice.qitemId)).toEqual([a.qitemId, b.qitemId].sort());
      queue.claim({ qitemId: b.qitemId, destinationSession: "root@front" });
      await sweep();
      await sweep();
      expectStillParked(notice.qitemId, jobId);
      expect(listedBy(notice.qitemId)).toContain(a.qitemId);
      // A's hold clears: it rejoins the same notice, which now stands for it alone, and no new notice is filed.
      typingHold(a.qitemId, false);
      await sweep();
      await sweep();
      expectStillParked(notice.qitemId, jobId);
      expect(listedBy(notice.qitemId)).toEqual([a.qitemId]);
      expect(findingsTo("root@front").filter((f) => (f.tags ?? []).includes("stuck-sweep:unclaimed-backlog:root@front"))
        .map((f) => f.qitemId)).toEqual([notice.qitemId]);
    });

    it("keeps a row with a finding of its own on its list while another stands, and closes as before once both are claimed", async () => {
      const { a, b, notice, jobId } = await parkedPair();
      // A's wake fails, so A gets its own couldn't-wake finding, while B still stands on the notice.
      db.prepare("UPDATE queue_items SET last_nudge_result = 'failed: pane gone', last_nudge_attempt = ? WHERE qitem_id = ?")
        .run(new Date().toISOString(), a.qitemId);
      const ownFinding = () => queue.list({ limit: 500 })
        .filter((f) => isOpen(f) && (f.tags ?? []).includes(`stuck-sweep:undelivered-wake:${a.qitemId}`));
      await sweep();
      expect(ownFinding()).toHaveLength(1);
      expectStillParked(notice.qitemId, jobId);
      expect(listedBy(notice.qitemId)).toEqual([a.qitemId, b.qitemId].sort());
      queue.claim({ qitemId: b.qitemId, destinationSession: "root@front" });
      await sweep();
      await sweep();
      expectStillParked(notice.qitemId, jobId);
      expect(listedBy(notice.qitemId)).toContain(a.qitemId);
      expect(ownFinding()).toHaveLength(1);
      // A is claimed too: every row is resolved, so the notice closes as before and its timer stops.
      queue.claim({ qitemId: a.qitemId, destinationSession: "root@front" });
      await sweep();
      expect(queue.getById(notice.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
      expect(jobState(jobId)).toBe("terminal");
    });

    it("keeps a row that moved into the seat's new delegation parent's notice on its list while another stands", async () => {
      const lead = seat("lane", "work.lead", "lead@lane");
      const a = await work("lead@lane");
      const b = await work("lead@lane");
      await sweep();
      const [notice] = findingsTo("lead@lane");
      const jobId = park(notice!.qitemId, "lead@lane")!;
      // B's wake ladder is still waking it, so it stays on this notice; A goes to the notice of the seat's new parent.
      queue.update({ qitemId: b.qitemId, actorSession: "wake-ladder@system", transitionNote: "wake-attempt: 1 of 3" });
      const parent = seat("lane", "coord.owner", "owner@lane");
      rigs.addEdge(lead.rig.id, parent.node.id, lead.node.id, "delegates_to");
      await sweep();
      const toParent = findingsTo("owner@lane");
      expect(toParent).toHaveLength(1);
      expect(toParent[0]!.body).toContain(a.qitemId);
      expect(toParent[0]!.body).not.toContain(b.qitemId);
      expectStillParked(notice!.qitemId, jobId, "lead@lane");
      expect(listedBy(notice!.qitemId)).toEqual([a.qitemId, b.qitemId].sort());
      queue.claim({ qitemId: b.qitemId, destinationSession: "lead@lane" });
      await sweep();
      await sweep();
      expectStillParked(notice!.qitemId, jobId, "lead@lane");
      expect(listedBy(notice!.qitemId)).toContain(a.qitemId);
      expect(findingsTo("lead@lane")).toHaveLength(1);
    });

    it("lets a new row join while a routed row stays on its list, rather than freezing the old text", async () => {
      const { a, b, notice, jobId } = await parkedPair();
      typingHold(a.qitemId, true);
      const c = await work("root@front");
      await sweep();
      expectStillParked(notice.qitemId, jobId);
      expect(listedBy(notice.qitemId)).toEqual([a.qitemId, b.qitemId, c.qitemId].sort());
      expect(queue.getById(notice.qitemId)!.summary).toBe("Checked on root@front's work: 3 items nobody has picked up");
      queue.claim({ qitemId: b.qitemId, destinationSession: "root@front" });
      queue.claim({ qitemId: c.qitemId, destinationSession: "root@front" });
      await sweep();
      await sweep();
      expectStillParked(notice.qitemId, jobId);
      expect(listedBy(notice.qitemId)).toContain(a.qitemId);
      expect(findingsTo("root@front").map((f) => f.qitemId)).toEqual([notice.qitemId]);
    });

    it.each(["unparked", "fired", "none"] as const)("a notice with no live wake (%s) lets go of a routed row while another stands, as before", async (how) => {
      seat("front", "door.root", "root@front");
      const a = await work("root@front");
      const b = await work("root@front");
      await sweep();
      const [notice] = findingsTo("root@front");
      if (how !== "unparked") {
        const jobId = park(notice!.qitemId, "root@front", how === "none" ? null : 3600);
        if (how === "fired") queue.recordWatchdogWakeAttempt(jobId!, "verified");
      }
      expect(queue.getParkWakeStatus(notice!.qitemId)?.live ?? false).toBe(false);
      typingHold(a.qitemId, true);
      await sweep();
      expect(listedBy(notice!.qitemId)).toEqual([b.qitemId]);
      queue.claim({ qitemId: b.qitemId, destinationSession: "root@front" });
      await sweep();
      expect(queue.getById(notice!.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
      // A wasn't on the closed notice's list, so once its hold clears it gets a new notice.
      typingHold(a.qitemId, false);
      await sweep();
      const open = findingsTo("root@front").filter(isOpen);
      expect(open).toHaveLength(1);
      expect(open[0]!.qitemId).not.toBe(notice!.qitemId);
      expect(open[0]!.body).toContain(a.qitemId);
    });
  });
});
