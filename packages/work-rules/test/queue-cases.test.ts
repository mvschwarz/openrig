// The shared case table. Each case runs under Core's rules and the hub's, over the reference store; where the hosts
// differ on purpose, EXPECT names each one's result and why. Each host's own adapter runs this table against its
// store later.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  closureFieldsRefusal, CORE_CLAIM_POLICY, ReferenceStore, referenceData, reopenRefusal, WORK_RULES_VERSION, WorkQueue,
  WorkRuleError, type HumanQuestion, type WorkHost, type WorkItem,
} from "../src/index.js";

type Host = "core" | "hub";

/** Where the hosts differ on purpose. */
const EXPECT = {
  /** Core: a claim also ends a park. The hub: only a pending item is claimable. */
  claimBlocked: { core: "in-progress", hub: "qitem_not_claimable" },
  /** The hub answers a repeated claim by the seat that holds the item with the item; Core refuses it. */
  claimAgain: { core: "qitem_not_claimable", hub: "in-progress" },
  /** Core releases a waiter to pending; the hub to the state it had before the block. */
  releasedFromInProgress: { core: "pending", hub: "in-progress" },
  /** The same for an item parked while failed: Core reopens it to pending; the hub returns it to failed, which is closed,
   *  so its own waiters are released then, as Core releases an item's waiters whenever it closes. */
  releasedFromFailed: { core: "pending", hub: "failed" },
} as const;

function setup(host: Host, store = new ReferenceStore()) {
  let ids = 0;
  let clock = 0;
  const workHost: WorkHost = {
    tx: store,
    store,
    now: () => new Date(Date.UTC(2026, 11, 13, 0, 0, clock++)).toISOString(),
    newId: () => `q${++ids}`,
    sameRequest: (existing, attempt) => existing.source === attempt.source && existing.destination === attempt.destination,
    claim: host === "core"
      ? { ...CORE_CLAIM_POLICY, isDestination: (item, claimant) => item.destination === claimant }
      : { claimable: ["pending"], reclaimIsHeld: true, isDestination: (item, claimant) => item.destination === claimant },
    isPerson: (id) => id.startsWith("person:"),
    releaseTo: (item) => (host === "core" ? "pending" : item.stateBeforeBlock ?? "pending"),
  };
  return { queue: new WorkQueue(workHost), store, data: store.data };
}

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof WorkRuleError) return err.code;
    throw err;
  }
  return "no refusal";
};

const transitionsOf = (data: { transitions: Array<{ itemId: string; note: string }> }, id: string) =>
  data.transitions.filter((t) => t.itemId === id).map((t) => t.note);

const QUESTIONS: HumanQuestion[] = [
  { id: "ship", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
  { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "later", label: "Later" }] },
];

it("names the version the package's manifest has", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  expect(WORK_RULES_VERSION).toBe(manifest.version);
});

describe.each(["core", "hub"] as const)(`the shared queue cases (work-rules ${WORK_RULES_VERSION}), %s rules`, (host) => {
  describe("create, and a create that repeats an id", () => {
    it("answers a retry by the same parties with the stored item, and stages nothing new", () => {
      const { queue, data } = setup(host);
      const first = queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      const again = queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      expect(again.item).toEqual(first.item);
      expect(again.warning).toBeUndefined();
      expect(again.intents).toEqual([]);
      expect(transitionsOf(data, "q-a")).toEqual(["created"]);
      expect([...data.outbox.keys()]).toEqual(["created:q-a"]);
    });

    it("keeps the stored body when a retry's differs, and says so", () => {
      const { queue } = setup(host);
      queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      const again = queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do something else" });
      expect(again.item.body).toBe("do it");
      expect(again.warning).toEqual({ code: "qitem_body_not_saved",
        message: "qitem q-a already exists with a different body. The supplied body was not saved; the existing row is returned unchanged. No new work or delivery was created." });
    });

    it("refuses the same id from another party as an id reuse", () => {
      const { queue } = setup(host);
      queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      expect(refusal(() => queue.create({ id: "q-a", source: "other@r", destination: "d@r", body: "do it" }))).toBe("qitem_id_reuse");
      expect(refusal(() => queue.create({ id: "q-a", source: "s@r", destination: "elsewhere@r", body: "do it" }))).toBe("qitem_id_reuse");
    });

    it("refuses an id the store kept after it let the item go", () => {
      const { queue, data } = setup(host);
      data.retired.add("q-old");
      expect(refusal(() => queue.create({ id: "q-old", source: "s@r", destination: "d@r", body: "do it" }))).toBe("qitem_retired");
    });
  });

  describe("claim", () => {
    it("lets only the destination claim", () => {
      const { queue } = setup(host);
      queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      expect(refusal(() => queue.claim("q-a", "someone-else@r"))).toBe("claim_destination_mismatch");
      expect(queue.claim("q-a", "d@r").item).toMatchObject({ state: "in-progress", claimedBy: "d@r" });
    });

    it("of two claims decided on the same pending item, writes only the first", () => {
      const store = new RacingReader();
      const { queue, data } = setup(host, store);
      queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      const before = store.get("q-a");
      expect(queue.claim("q-a", "d@r").item.state).toBe("in-progress");
      // The second claim decides on the item as it read before the first one wrote.
      store.stale = before;
      expect(refusal(() => queue.claim("q-a", "d@r"))).toBe("qitem_not_claimable");
      expect(transitionsOf(data, "q-a")).toEqual(["created", "claimed"]);
    });

    it(`claims a parked item: ${EXPECT.claimBlocked[host]}`, () => {
      const { queue } = setup(host);
      queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      queue.block("q-a", "d@r", "external:approval");
      const outcome = refusal(() => queue.claim("q-a", "d@r"));
      expect(outcome === "no refusal" ? setupState(queue, "q-a") : outcome).toBe(EXPECT.claimBlocked[host]);
    });

    it(`answers a repeated claim by the holder: ${EXPECT.claimAgain[host]}`, () => {
      const { queue } = setup(host);
      queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      queue.claim("q-a", "d@r");
      const outcome = refusal(() => queue.claim("q-a", "d@r"));
      expect(outcome === "no refusal" ? setupState(queue, "q-a") : outcome).toBe(EXPECT.claimAgain[host]);
    });
  });

  describe("questions and answers", () => {
    it("records one answer per question, and a complete set doesn't change", () => {
      const { queue, data } = setup(host);
      queue.create({ id: "q-ask", source: "s@r", destination: "person:p", body: "two questions", questions: QUESTIONS });
      expect(queue.answer("q-ask", "person:p", "ship", "no").decision).toMatchObject({ kind: "record", complete: false });
      // Until the set is complete a choice can change.
      expect(queue.answer("q-ask", "person:p", "ship", "yes").decision).toMatchObject({ kind: "record", complete: false });
      expect(queue.answer("q-ask", "person:p", "ship", "yes").decision.kind).toBe("unchanged");
      expect(queue.answer("q-ask", "person:p", "when", "now").decision).toMatchObject({ kind: "record", complete: true });
      // A late or repeated click on a complete set changes nothing.
      expect(queue.answer("q-ask", "person:p", "when", "later").decision).toEqual({ kind: "unchanged", answers: { ship: "yes", when: "now" }, complete: true });
      expect(transitionsOf(data, "q-ask").filter((note) => note.startsWith("human-answer-recorded"))).toHaveLength(3);
    });

    it("refuses an unknown question or option", () => {
      const { queue } = setup(host);
      queue.create({ id: "q-ask", source: "s@r", destination: "person:p", body: "two questions", questions: QUESTIONS });
      expect(queue.answer("q-ask", "person:p", "where", "now").decision).toEqual({ kind: "refused", reason: "unknown-question" });
      expect(queue.answer("q-ask", "person:p", "ship", "maybe").decision).toEqual({ kind: "refused", reason: "unknown-option" });
    });
  });

  describe("finish and cancel", () => {
    it("closes done only with a closure reason, and only once", () => {
      const { queue } = setup(host);
      queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      expect(refusal(() => queue.finish("q-a", "d@r", { reason: "" }))).toBe("missing_closure_reason");
      expect(queue.finish("q-a", "d@r", { reason: "no-follow-on" }).item).toMatchObject({ state: "done", closureReason: "no-follow-on" });
      // Core's codes for a closed item: done again with closure fields, and done to canceled without a reopen.
      expect(refusal(() => queue.finish("q-a", "d@r", { reason: "no-follow-on" }))).toBe("note_append_fields_not_admitted");
      expect(refusal(() => queue.cancel("q-a", "d@r"))).toBe("terminal_reopen_requires_ack");
    });

    it("keeps a canceled item canceled: finishing it is a reopen, canceling it again is a note, and it can still be handed on", () => {
      const { queue, data } = setup(host);
      queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      queue.cancel("q-a", "s@r");
      expect(refusal(() => queue.finish("q-a", "d@r", { reason: "no-follow-on" }))).toBe("terminal_reopen_requires_ack");
      expect(data.items.get("q-a")?.state).toBe("canceled");
      expect(queue.cancel("q-a", "s@r", "still canceled").item.state).toBe("canceled");
      expect(transitionsOf(data, "q-a")).toEqual(["created", "canceled", "still canceled"]);
      expect(queue.handoff("q-a", "d@r", "t@r", { successorId: "q-a2" }).item.state).toBe("handed-off");
      expect(refusal(() => queue.handoff("q-a", "d@r", "u@r", { successorId: "q-a3" }))).toBe("qitem_already_terminal");
    });

    it("cancels an open item and ends the waits on it", () => {
      const { queue } = setup(host);
      queue.create({ id: "q-b", source: "s@r", destination: "b@r", body: "blocker" });
      queue.create({ id: "q-w", source: "s@r", destination: "w@r", body: "waits" });
      queue.block("q-w", "w@r", "q-b");
      const canceled = queue.cancel("q-b", "s@r");
      expect(canceled.item.state).toBe("canceled");
      expect(canceled.intents.map((i) => i.id)).toEqual([expect.stringMatching(/^unparked:q-w:\d+$/)]);
    });
  });

  describe("block and release", () => {
    it("parks on an open item, a typed gate or a person, and refuses a closed or unknown blocker", () => {
      const { queue } = setup(host);
      queue.create({ id: "q-b", source: "s@r", destination: "b@r", body: "blocker" });
      queue.create({ id: "q-w", source: "s@r", destination: "w@r", body: "waits" });
      // Core's classification: a missing qitem- id is refused; a missing name of another shape is a legacy gate name,
      // kept with advice; a bare typed prefix is malformed, even when an item has that id.
      expect(refusal(() => queue.block("q-w", "w@r", "qitem-nowhere"))).toBe("blocker_not_found");
      const legacy = queue.block("q-w", "w@r", "q-nowhere");
      expect([legacy.item.blockedOn, legacy.advisory?.code]).toEqual(["q-nowhere", "blocker_no_local_item"]);
      expect(refusal(() => queue.block("q-w", "w@r", "external:"))).toBe("blocker_malformed");
      queue.create({ id: "external:", source: "s@r", destination: "b@r", body: "an item whose id is a bare prefix" });
      expect(refusal(() => queue.block("q-w", "w@r", "external:"))).toBe("blocker_malformed");
      queue.create({ id: "q-shut", source: "s@r", destination: "b@r", body: "closed" });
      queue.finish("q-shut", "b@r", { reason: "no-follow-on" });
      expect(refusal(() => queue.block("q-w", "w@r", "q-shut"))).toBe("blocker_not_live");
      expect(queue.block("q-w", "w@r", "external:approval").item.blockedOn).toBe("external:approval");
      expect(queue.block("q-w", "w@r", "person:p").item.blockedOn).toBe("person:p");
      expect(queue.block("q-w", "w@r", "q-b").item.blockedOn).toBe("q-b");
    });

    it("a host: value that isn't host:<host>/<id> stays a legacy gate name, with advice naming the reference form", () => {
      const { queue } = setup(host);
      queue.create({ id: "q-w", source: "s@r", destination: "w@r", body: "waits" });
      // Only host:<host>/<full id> is a reference to another host's item. Anything short of that keeps the legacy
      // reading: looked up as an item, and when none has that name, kept as a gate name with the advice, never refused.
      for (const legacyName of ["host:", "host:far/", "host:/q-b", "host:far/q-b/x", "host:far/q b"]) {
        const parked = queue.block("q-w", "w@r", legacyName);
        expect([parked.item.blockedOn, parked.advisory?.code], legacyName).toEqual([legacyName, "blocker_no_local_item"]);
        expect(parked.advisory?.message, legacyName).toContain("host:<host>/<qitem-id>");
      }
      queue.create({ id: "host:far", source: "s@r", destination: "b@r", body: "an item whose id spells a host prefix" });
      const found = queue.block("q-w", "w@r", "host:far");
      expect([found.item.blockedOn, found.advisory]).toEqual(["host:far", undefined]);
      expect(queue.block("q-w", "w@r", "q-nowhere").advisory?.message).not.toContain("host:<host>/<qitem-id>");
      const parked = queue.block("q-w", "w@r", "host:far/qitem-remote");
      expect([parked.item.blockedOn, parked.advisory]).toEqual(["host:far/qitem-remote", undefined]);
    });

    it(`releases a waiter when its blocker finishes, to ${EXPECT.releasedFromInProgress[host]}`, () => {
      const { queue, data } = setup(host);
      queue.create({ id: "q-b", source: "s@r", destination: "b@r", body: "blocker" });
      queue.create({ id: "q-w", source: "s@r", destination: "w@r", body: "waits" });
      queue.claim("q-w", "w@r");
      queue.block("q-w", "w@r", "q-b");
      const done = queue.finish("q-b", "b@r", { reason: "no-follow-on" });
      expect(done.intents).toEqual([{ id: expect.stringMatching(/^unparked:q-w:\d+$/), itemId: "q-w", to: "w@r", reason: "unparked" }]);
      expect(data.items.get("q-w")).toMatchObject({ state: EXPECT.releasedFromInProgress[host], blockedOn: null });
      expect(transitionsOf(data, "q-w").at(-1)).toBe("auto-unparked: blocker q-b reached terminal state 'done'");
    });

    it(`releases a waiter parked while failed to ${EXPECT.releasedFromFailed[host]}, and its own waiters when that's closed`, () => {
      const { queue, data } = setup(host);
      queue.create({ id: "q-b", source: "s@r", destination: "b@r", body: "blocker" });
      queue.create({ id: "q-a", source: "s@r", destination: "a@r", body: "failed, then parked on b" });
      queue.create({ id: "q-c", source: "s@r", destination: "c@r", body: "waits on a" });
      data.items.get("q-a")!.state = "failed";
      queue.block("q-a", "a@r", "q-b");
      queue.block("q-c", "c@r", "q-a");
      const done = queue.finish("q-b", "b@r", { reason: "no-follow-on" });
      expect(data.items.get("q-a")).toMatchObject({ state: EXPECT.releasedFromFailed[host], blockedOn: null });
      if (host === "core") {
        // a is open again, so c keeps waiting on it.
        expect(data.items.get("q-c")).toMatchObject({ state: "blocked", blockedOn: "q-a" });
        expect(done.intents.map((i) => i.itemId)).toEqual(["q-a"]);
      } else {
        // a is closed again, so c's wait ends, as it would if a had been closed any other way.
        expect(data.items.get("q-c")).toMatchObject({ state: "pending", blockedOn: null });
        expect(done.intents.map((i) => i.itemId)).toEqual(["q-a", "q-c"]);
        expect(transitionsOf(data, "q-c").at(-1)).toBe("auto-unparked: blocker q-a reached terminal state 'failed'");
      }
    });

    it("leaves a wait on a typed gate or a person to its own resolution, even when an item id spells one", () => {
      const { queue, data } = setup(host);
      queue.create({ id: "person:p", source: "s@r", destination: "b@r", body: "an id that names a person" });
      queue.create({ id: "q-w", source: "s@r", destination: "w@r", body: "waits" });
      queue.block("q-w", "w@r", "person:p");
      expect(queue.finish("person:p", "b@r", { reason: "no-follow-on" }).intents).toEqual([]);
      expect(data.items.get("q-w")).toMatchObject({ state: "blocked", blockedOn: "person:p" });
    });
  });

  describe("handoff", () => {
    it("closes the source and opens its successor in one change, moving a wait to the successor when someone else holds it", () => {
      const { queue, data } = setup(host);
      queue.create({ id: "q-a", source: "s@r", destination: "a@r", body: "do it" });
      queue.create({ id: "q-w", source: "s@r", destination: "w@r", body: "waits on a" });
      queue.create({ id: "q-t", source: "s@r", destination: "t@r", body: "t waits on a too" });
      queue.block("q-w", "w@r", "q-a");
      queue.block("q-t", "t@r", "q-a");
      const moved = queue.handoff("q-a", "a@r", "t@r", { successorId: "q-a2" });
      expect(moved.item).toMatchObject({ state: "handed-off", handedOffTo: "t@r", closureReason: "handed_off_to" });
      expect(moved.successor).toMatchObject({ id: "q-a2", state: "pending", destination: "t@r", handedOffFrom: "q-a", body: "do it" });
      // w's wait follows the work to t; t's own wait ends, because t now holds the work.
      expect(data.items.get("q-w")).toMatchObject({ state: "blocked", blockedOn: "q-a2" });
      expect(data.items.get("q-t")?.blockedOn).toBeNull();
      expect(moved.intents.map((i) => i.id)).toEqual(["handed-off:q-a2", expect.stringMatching(/^unparked:q-t:\d+$/)]);
      expect(refusal(() => queue.handoff("q-a2", "t@r", "u@r", { successorId: "q-a" }))).toBe("qitem_id_reuse");
    });

    it("ends a wait rather than moving it to a successor whose id names a typed gate or a person, whose close couldn't end it", () => {
      // Core mints every successor id, so this can't arise there; a host that takes the caller's id can meet it.
      for (const successorId of ["external:remote", "person:p"]) {
        const { queue, data } = setup(host);
        queue.create({ id: "q-a", source: "s@r", destination: "a@r", body: "do it" });
        queue.create({ id: "q-w", source: "s@r", destination: "w@r", body: "waits on a" });
        queue.block("q-w", "w@r", "q-a");
        const moved = queue.handoff("q-a", "a@r", "t@r", { successorId });
        expect(data.items.get("q-w")).toMatchObject({ state: "pending", blockedOn: null });
        expect(moved.intents.map((i) => i.id)).toEqual([`handed-off:${successorId}`, expect.stringMatching(/^unparked:q-w:\d+$/)]);
      }
    });
  });

  describe("transactions, staging and restart", () => {
    it("refuses a handoff whose waiter changed since it was read, and records no move", () => {
      const store = new StaleWaiters();
      const { queue, data } = setup(host, store);
      queue.create({ id: "q-a", source: "s@r", destination: "a@r", body: "do it" });
      queue.create({ id: "q-w", source: "s@r", destination: "w@r", body: "waits on a" });
      queue.block("q-w", "w@r", "q-a");
      store.stale = store.waitingOn("q-a");
      data.items.get("q-w")!.state = "in-progress";
      const before = transitionsOf(data, "q-w");
      expect(refusal(() => queue.handoff("q-a", "a@r", "t@r", { successorId: "q-a2" }))).toBe("qitem_state_changed");
      expect([data.items.get("q-a")?.state, data.items.has("q-a2"), transitionsOf(data, "q-w")]).toEqual(["pending", false, before]);
    });

    it("names each release by its own resume, across a restart", () => {
      const data = referenceData();
      const first = setup(host, new ReferenceStore(data)).queue;
      first.create({ id: "q-b", source: "s@r", destination: "b@r", body: "blocker" });
      first.create({ id: "q-w", source: "s@r", destination: "w@r", body: "waits" });
      first.block("q-w", "w@r", "q-b");
      const one = first.finish("q-b", "b@r", { reason: "no-follow-on" }).intents[0]!.id;
      // The host reopens the blocker (its own rule), and the pair parks again; then the store restarts.
      data.items.get("q-b")!.state = "pending";
      first.block("q-w", "w@r", "q-b");
      const two = setup(host, new ReferenceStore(data)).queue.finish("q-b", "b@r", { reason: "no-follow-on" }).intents[0]!.id;
      expect(one).not.toBe(two);
      expect([...data.outbox.keys()].filter((id) => id.startsWith("unparked:q-w:"))).toEqual([one, two]);
    });

    it("parks a failed or denied item, as Core does", () => {
      const { queue, data } = setup(host);
      for (const state of ["failed", "denied"] as const) {
        queue.create({ id: `q-${state}`, source: "s@r", destination: "d@r", body: state });
        data.items.get(`q-${state}`)!.state = state;
        expect(queue.block(`q-${state}`, "d@r", "external:retry").item.state).toBe("blocked");
      }
    });

    it("rolls back a change that throws part way: no item, transition or delivery", () => {
      const store = new FailingStore("appendTransition");
      const { queue, data } = setup(host, store);
      expect(() => queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" })).toThrow("the store failed");
      expect([data.items.size, data.transitions.length, data.outbox.size]).toEqual([0, 0, 0]);
    });

    it("keeps an accepted item whose delivery couldn't be staged, and says the delivery is owed", () => {
      const store = new FailingStore("stageDelivery");
      const { queue, data } = setup(host, store);
      const created = queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      expect(created.item.state).toBe("pending");
      expect(created.intents).toEqual([]);
      expect(created.unstaged).toEqual([{ intent: { id: "created:q-a", itemId: "q-a", to: "d@r", reason: "created" }, error: "the store failed" }]);
      expect([data.items.size, transitionsOf(data, "q-a"), data.outbox.size]).toEqual([1, ["created"], 0]);
    });

    it("keeps staged deliveries across a restart, and a retry by id after an uncertain delivery stages none", () => {
      const data = referenceData();
      setup(host, new ReferenceStore(data)).queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
      // A new store over the same records is the store after a restart.
      const { queue } = setup(host, new ReferenceStore(data));
      expect([...data.outbox.values()]).toEqual([{ id: "created:q-a", itemId: "q-a", to: "d@r", reason: "created" }]);
      expect(queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" }).intents).toEqual([]);
      expect(data.outbox.size).toBe(1);
    });
  });
});

describe("Core's closing and reopening rules", () => {
  it("admits closure fields only on done, the park record, the handoff close and the superseded cancel", () => {
    expect(closureFieldsRefusal({ state: "done", closureReason: "no-follow-on" })).toBeNull();
    expect(closureFieldsRefusal({ state: "blocked", closureReason: "blocked_on", blockedOn: "q-b" })).toBeNull();
    expect(closureFieldsRefusal({ state: "handed-off", closureReason: "handed_off_to", closureTarget: "t@r" })).toBeNull();
    expect(closureFieldsRefusal({ state: "canceled", closureReason: "superseded", closureTarget: "q-new" })).toBeNull();
    expect(closureFieldsRefusal({ state: "pending", closureReason: "no-follow-on" })?.code).toBe("closure_fields_not_admitted");
    expect(closureFieldsRefusal({ state: "canceled", closureReason: "superseded" })?.code).toBe("missing_closure_target");
    expect(closureFieldsRefusal({ state: "pending", blockedOn: "q-b" })?.code).toBe("blocked_on_not_admitted");
  });

  it("asks a reopen for an acknowledgement, an open target and a note", () => {
    expect(reopenRefusal("q-a", "pending", "in-progress", { reopen: false, note: false })).toBeNull();
    expect(reopenRefusal("q-a", "done", "done", { reopen: false, note: false })).toBeNull();
    expect(reopenRefusal("q-a", "done", "pending", { reopen: false, note: true })?.code).toBe("terminal_reopen_requires_ack");
    expect(reopenRefusal("q-a", "canceled", "failed", { reopen: true, note: true })?.code).toBe("terminal_reopen_target_invalid");
    expect(reopenRefusal("q-a", "handed-off", "pending", { reopen: true, note: false })?.code).toBe("reopen_note_required");
    expect(reopenRefusal("q-a", "done", "pending", { reopen: true, note: true })).toBeNull();
  });
});

describe("the reference store", () => {
  it("refuses a transaction callback that returns a promise, and keeps nothing it wrote", () => {
    const store = new ReferenceStore();
    expect(() => store.run(() => {
      store.insert({ id: "q-a", state: "pending", source: "s", destination: "d", body: "", blockedOn: null, closureReason: null,
        closureTarget: null, handedOffTo: null, handedOffFrom: null, claimedBy: null });
      return Promise.resolve();
    })).toThrow("returned a promise");
    expect(store.data.items.size).toBe(0);
  });
});

/** A store whose reads of one item return it as it was before a write: a second writer that read first. */
class RacingReader extends ReferenceStore {
  stale: WorkItem | null = null;
  override get(id: string): WorkItem | null {
    return this.stale?.id === id ? JSON.parse(JSON.stringify(this.stale)) as WorkItem : super.get(id);
  }
}

/** A store whose waiting reads return what an earlier read saw: a waiter that changed after it was read. */
class StaleWaiters extends ReferenceStore {
  stale: WorkItem[] | null = null;
  override waitingOn(id: string): WorkItem[] {
    return this.stale ?? super.waitingOn(id);
  }
}

/** A store whose `method` fails. */
class FailingStore extends ReferenceStore {
  constructor(private readonly failing: "appendTransition" | "stageDelivery") { super(); }
  override appendTransition(...args: Parameters<ReferenceStore["appendTransition"]>): number {
    if (this.failing === "appendTransition") throw new Error("the store failed");
    return super.appendTransition(...args);
  }
  override stageDelivery(...args: Parameters<ReferenceStore["stageDelivery"]>): void {
    if (this.failing === "stageDelivery") throw new Error("the store failed");
    super.stageDelivery(...args);
  }
}

function setupState(queue: WorkQueue, id: string): string {
  return (queue as unknown as { host: WorkHost }).host.store.get(id)?.state ?? "missing";
}
