// The shared case table (src/queue-case-table.ts) on the reference store, under Core's rules and the hub's, plus the
// faults only a test store can inject: a racing reader, a stale waiter, a failing write and a failing delivery stage.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  closureFieldsRefusal, CORE_CLAIM_POLICY, ReferenceStore, reopenRefusal, WORK_RULES_VERSION, WorkQueue, type WorkHost,
  type WorkItem,
} from "../src/index.js";
import { QUEUE_CASES, refusalOf, type CaseStore } from "../src/queue-case-table.js";

type Host = "core" | "hub";

/** The hub's release rule: back to the state before the block when that state is pending or in-progress, otherwise to
 *  in-progress (a failed or denied item, say, comes back in progress). */
const hubReleaseTo = (item: WorkItem) =>
  item.stateBeforeBlock === "pending" || item.stateBeforeBlock === "in-progress" ? item.stateBeforeBlock : "in-progress";

function setup(host: Host, store = new ReferenceStore(), releaseTo?: WorkHost["releaseTo"]) {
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
      // The hub: one room, so anyone the network admitted may claim (#748 in the hub).
      : { claimable: ["pending"], reclaimIsHeld: true, isDestination: () => true },
    isPerson: (id) => id.startsWith("person:"),
    releaseTo: releaseTo ?? ((item) => (host === "core" ? "pending" : hubReleaseTo(item))),
  };
  return { queue: new WorkQueue(workHost), store, data: store.data };
}

const transitionsOf = (data: { transitions: Array<{ itemId: string; note: string }> }, id: string) =>
  data.transitions.filter((t) => t.itemId === id).map((t) => t.note);

it("names the version the package's manifest has", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  expect(WORK_RULES_VERSION).toBe(manifest.version);
});

/** The reference store as a case-table host. */
function caseStore(host: Host, store = new ReferenceStore()): CaseStore {
  const { queue, data } = setup(host, store);
  return {
    queue,
    item: (id) => store.get(id),
    notes: (id) => transitionsOf(data, id),
    staged: () => [...data.outbox.values()],
    retire: (id) => { data.retired.add(id); },
    setState: (id, state) => { data.items.get(id)!.state = state; },
    restart: () => caseStore(host, new ReferenceStore(data)),
    person: "person:p",
    takesSuccessorIds: true,
  };
}

describe.each(["core", "hub"] as const)(`the shared case table (work-rules ${WORK_RULES_VERSION}) on the reference store, %s rules`, (host) => {
  it.each(QUEUE_CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    await c.run(caseStore(host), { equal: (actual, expected, what) => expect(actual, what).toEqual(expected) }, host);
  });
});

// Synthetic: neither Core nor the hub releases a waiter into a closed state (Core releases to pending; the hub to the
// open state before the block, else in-progress). A host whose releaseTo does close one gets its waiters released too.
it("on a synthetic host that releases a waiter into a closed state, that waiter's own waiters are released too", () => {
  const { queue, data } = setup("hub", new ReferenceStore(), (item) => item.stateBeforeBlock ?? "pending");
  queue.create({ id: "q-b", source: "s@r", destination: "b@r", body: "do it" });
  queue.create({ id: "q-a", source: "s@r", destination: "a@r", body: "failed, then parked on b" });
  queue.create({ id: "q-c", source: "s@r", destination: "c@r", body: "waits on a" });
  data.items.get("q-a")!.state = "failed";
  queue.block("q-a", "a@r", "q-b");
  queue.block("q-c", "c@r", "q-a");
  const done = queue.finish("q-b", "b@r", { reason: "no-follow-on" });
  expect([data.items.get("q-a")?.state, data.items.get("q-c")?.state, data.items.get("q-c")?.blockedOn]).toEqual(["failed", "pending", null]);
  expect(done.intents.map((i) => i.itemId)).toEqual(["q-a", "q-c"]);
  expect(transitionsOf(data, "q-c").at(-1)).toBe("auto-unparked: blocker q-a reached terminal state 'failed'");
});

describe.each(["core", "hub"] as const)("the reference store's faults, %s rules", (host) => {
  it("of two claims decided on the same pending item, writes only the first", async () => {
    const store = new RacingReader();
    const { queue, data } = setup(host, store);
    queue.create({ id: "q-a", source: "s@r", destination: "d@r", body: "do it" });
    const before = store.get("q-a");
    expect(queue.claim("q-a", "d@r").item.state).toBe("in-progress");
    // The second claim decides on the item as it read before the first one wrote.
    store.stale = before;
    expect(await refusalOf(() => queue.claim("q-a", "d@r"))).toBe("qitem_not_claimable");
    expect(transitionsOf(data, "q-a")).toEqual(["created", "claimed"]);
  });

  it("refuses a handoff whose waiter changed since it was read, and records no move", async () => {
    const store = new StaleWaiters();
    const { queue, data } = setup(host, store);
    queue.create({ id: "q-a", source: "s@r", destination: "a@r", body: "do it" });
    queue.create({ id: "q-w", source: "s@r", destination: "w@r", body: "waits on a" });
    queue.block("q-w", "w@r", "q-a");
    store.stale = store.waitingOn("q-a");
    data.items.get("q-w")!.state = "in-progress";
    const before = transitionsOf(data, "q-w");
    expect(await refusalOf(() => queue.handoff("q-a", "a@r", "t@r", { successorId: "q-a2" }))).toBe("qitem_state_changed");
    expect([data.items.get("q-a")?.state, data.items.has("q-a2"), transitionsOf(data, "q-w")]).toEqual(["pending", false, before]);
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
});

describe.each(["core", "hub"] as const)("a reference to another host's item, %s rules", (host) => {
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
