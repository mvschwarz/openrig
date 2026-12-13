// The rules' own store, in memory. It's the baseline the shared case table runs against, and the behaviour each host's
// adapter has to match: records in, records out, a synchronous transaction that rolls back on a throw.

import type { WorkItem } from "./queue-decisions.js";
import type { DeliveryIntent, WorkStore, WorkTransition, WorkTx } from "./work-queue.js";

/** Everything the store keeps. A second `ReferenceStore` over the same data is the same store after a restart. */
export interface ReferenceData {
  items: Map<string, WorkItem>;
  transitions: WorkTransition[];
  /** Staged deliveries by id: staging the same intent again keeps one. */
  outbox: Map<string, DeliveryIntent>;
  retired: Set<string>;
}

export function referenceData(): ReferenceData {
  return { items: new Map(), transitions: [], outbox: new Map(), retired: new Set() };
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export class ReferenceStore implements WorkStore, WorkTx {
  constructor(readonly data: ReferenceData = referenceData()) {}

  /** A throw restores every record to what it was when this run began, so a nested run is a savepoint. A callback that
   *  returns a promise is refused: nothing may wait inside a transaction. */
  run<T>(fn: () => T): T {
    const before = { items: copy([...this.data.items]), transitions: this.data.transitions.length,
      outbox: copy([...this.data.outbox]), retired: [...this.data.retired] };
    try {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("a transaction callback returned a promise");
      return result;
    } catch (err) {
      this.data.items = new Map(before.items);
      this.data.transitions.length = before.transitions;
      this.data.outbox = new Map(before.outbox);
      this.data.retired = new Set(before.retired);
      throw err;
    }
  }

  get(id: string): WorkItem | null {
    const item = this.data.items.get(id);
    return item ? copy(item) : null;
  }

  insert(item: WorkItem): void {
    if (this.data.items.has(item.id)) throw new Error(`an item ${item.id} already exists`);
    this.data.items.set(item.id, copy(item));
  }

  patch(id: string, fields: Partial<Omit<WorkItem, "id">>, expectState?: WorkItem["state"]): boolean {
    const item = this.data.items.get(id);
    if (!item || (expectState !== undefined && item.state !== expectState)) return false;
    Object.assign(item, copy(fields));
    return true;
  }

  /** The id is the transition's position in the store, so it survives a restart over the same records. */
  appendTransition(transition: WorkTransition): number {
    this.data.transitions.push({ ...transition });
    return this.data.transitions.length;
  }

  retired(id: string): boolean {
    return this.data.retired.has(id);
  }

  waitingOn(id: string): WorkItem[] {
    return [...this.data.items.values()].filter((item) => item.blockedOn === id).map(copy);
  }

  successorsOf(id: string): WorkItem[] {
    return [...this.data.items.values()].filter((item) => item.handedOffFrom === id).map(copy);
  }

  stageDelivery(intent: DeliveryIntent): void {
    this.data.outbox.set(intent.id, { ...intent });
  }
}
