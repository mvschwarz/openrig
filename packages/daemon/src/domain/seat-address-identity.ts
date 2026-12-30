import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { hasOtherSeatHistory, resolveCurrentSessionAddress, seatReleasedAddress } from "./session-address-resolution.js";
import type { QueueItem, QueueRepository } from "./queue-repository.js";
import type { WatchdogJobsRepository } from "./watchdog-jobs-repository.js";
import { routeOnThisHost } from "./return-route.js";
import { carrySubscription } from "./stream-subscriptions.js";

const exists = (db: Database.Database, table: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined;

/** Only an explicit rename changes name-based replacement. A present null owner is recorded unbound intent;
 * an absent owner has no identity proof once the spelling has been released. */
export function recordedSeatAddress(db: Database.Database, recorded: string | null,
  owner?: { nodeId: string | null }): string | null {
  if (recorded === null || !exists(db, "seat_address_releases")) return recorded;
  if (owner?.nodeId) return seatReleasedAddress(db, owner.nodeId, recorded)
    ? addressOfSeatNode(db, owner.nodeId) : recorded;
  const local = routeOnThisHost(recorded);
  return !owner && local !== null && db.prepare("SELECT 1 FROM seat_address_releases WHERE address=? LIMIT 1").get(local)
    ? null : recorded;
}

/** A Slack source pin denotes the agent side of a conversation, not necessarily a queue row's creator.
 * Releases in schema 241/242 have no time, so a released creator spelling cannot prove which epoch made the row.
 * A minting generation proves its creator's node; otherwise refuse that spelling and retain recovery alternatives.
 * Unreleased names without a stamp are unchanged. */
export function queueCreatorAddress(db: Database.Database, row: Pick<QueueItem, "qitemId" | "sourceSession">): string | null {
  const recorded = row.sourceSession;
  if (exists(db, "occupant_tenures")) {
    const creator = db.prepare(`SELECT t.node_id FROM queue_items q JOIN occupant_tenures t
      ON t.generation_uuid=q.minting_generation_uuid WHERE q.qitem_id=? AND q.source_session=?`)
      .get(row.qitemId, recorded) as { node_id: string } | undefined;
    if (creator) return recordedSeatAddress(db, recorded, { nodeId: creator.node_id });
  }
  return recordedSeatAddress(db, recorded);
}

/** A name without a source row has no minting identity. Only unreleased spellings can be retained. */
export function unattributedSessionAddress(db: Database.Database, recorded: string | null): string | null {
  return recordedSeatAddress(db, recorded);
}

/** Current local name ownership, including a stopped seat. A saved name that was explicitly freed cannot win.
 * Ambiguous legacy ownership is left unbound rather than assigned to a later holder. */
export function seatNodeAtAddress(db: Database.Database, address: string): string | null {
  if (!exists(db, "nodes") || !exists(db, "sessions") || !exists(db, "bindings")) return null;
  const live = resolveCurrentSessionAddress(db, address);
  if (live) return live.nodeId;
  const rows = db.prepare(`SELECT n.id, n.logical_id, r.name,
      (SELECT session_name FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1) AS session
    FROM nodes n JOIN rigs r ON r.id=n.rig_id WHERE r.archived_at IS NULL
      AND (replace(n.logical_id,'.','-') || '@' || r.name=?
        OR EXISTS (SELECT 1 FROM sessions s WHERE s.node_id=n.id AND s.session_name=?))`)
    .all(address, address) as Array<{ id: string; logical_id: string; name: string; session: string | null }>;
  const owners = rows.filter(r => !seatReleasedAddress(db, r.id, address)
    && (address === `${r.logical_id.replaceAll(".", "-")}@${r.name}` || address === r.session));
  return owners.length === 1 && !hasOtherSeatHistory(db, address, owners[0]!.id) ? owners[0]!.id : null;
}

/** The present name of a known seat, checked in both directions so saved/archived names can't borrow a later holder. */
export function addressOfSeatNode(db: Database.Database, nodeId: string): string | null {
  const row = db.prepare(`SELECT replace(n.logical_id,'.','-') || '@' || r.name AS address,
      b.tmux_session, b.external_session_name FROM nodes n JOIN rigs r ON r.id=n.rig_id
      LEFT JOIN bindings b ON b.node_id=n.id WHERE n.id=? AND r.archived_at IS NULL`)
    .get(nodeId) as { address: string; tmux_session: string | null; external_session_name: string | null } | undefined;
  if (!row) return null;
  const address = row.tmux_session ?? row.external_session_name ?? row.address;
  return seatNodeAtAddress(db, address) === nodeId ? address : null;
}

/** New queue work records its recipient identities alongside its present spelling. Closed rows are never backfilled. */
export function pinQueueSeatOwners(db: Database.Database, qitemId: string, fields: "both" | "destination" = "both"): void {
  if (!exists(db, "queue_seat_owners")) return;
  const row = db.prepare("SELECT destination_session, return_route FROM queue_items WHERE qitem_id=?")
    .get(qitemId) as { destination_session: string; return_route: string | null } | undefined;
  if (!row) return;
  db.prepare(`INSERT INTO queue_seat_owners(qitem_id,destination_node_id,return_node_id) VALUES (?,?,?)
    ON CONFLICT(qitem_id) DO UPDATE SET destination_node_id=excluded.destination_node_id,
      return_node_id=CASE WHEN ? THEN excluded.return_node_id ELSE return_node_id END`)
    .run(qitemId, seatNodeAtAddress(db, row.destination_session),
      fields === "both" && row.return_route ? seatNodeAtAddress(db, row.return_route) : null, Number(fields === "both"));
}

export function pinWatchdogSeatOwner(db: Database.Database, jobId: string, target: string): void {
  if (!exists(db, "watchdog_seat_owners")) return;
  db.prepare(`INSERT INTO watchdog_seat_owners(job_id,target_node_id) VALUES (?,?)
    ON CONFLICT(job_id) DO UPDATE SET target_node_id=excluded.target_node_id`).run(jobId, seatNodeAtAddress(db, target));
}

export function pinOutboxSeatOwner(db: Database.Database, outboxId: string, destination: string): void {
  if (!exists(db, "outbox_seat_owners")) return;
  db.prepare(`INSERT INTO outbox_seat_owners(outbox_id,destination_node_id) VALUES (?,?)
    ON CONFLICT(outbox_id) DO UPDATE SET destination_node_id=excluded.destination_node_id`)
    .run(outboxId, seatNodeAtAddress(db, destination));
}

export interface SeatIdentityWorkPlan {
  nodeId: string;
  addresses: string[];
  rows: Array<{ qitemId: string; destination: boolean; returns: boolean; digest: string }>;
  jobs: Array<{ jobId: string; digest: string }>;
  deliveries: Array<{ outboxId: string; digest: string; state: string }>;
  blocked: Array<{ kind: "delivery"; id: string; reason: string }>;
  references: { readers: Array<{ id: string; digest: string }>; dispositions: Array<{ id: string; digest: string }> };
  check: string;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Identity/work part of rename. Lifecycle supplies the name mutation inside this same synchronous transaction;
 * filesystem/native lifecycle effects belong to its journal, outside it. It does not stop or launch anything. */
export class SeatAddressIdentity {
  constructor(private readonly db: Database.Database, private readonly queue: QueueRepository,
    private readonly jobs: WatchdogJobsRepository) {}

  preview(nodeId: string): SeatIdentityWorkPlan {
    const node = this.db.prepare(`SELECT n.logical_id,r.name,
      (SELECT session_name FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1) AS session
      FROM nodes n JOIN rigs r ON r.id=n.rig_id WHERE n.id=? AND r.archived_at IS NULL`)
      .get(nodeId) as { logical_id: string; name: string; session: string | null } | undefined;
    if (!node) throw new Error("seat_not_found");
    const addresses = [...new Set([`${node.logical_id.replaceAll(".", "-")}@${node.name}`, ...(node.session ? [node.session] : [])])].sort();
    for (const address of addresses) {
      if (hasOtherSeatHistory(this.db, address, nodeId)) throw new Error(`seat_address_conflict: ${address} has ambiguous historical ownership`);
    }
    // Candidate names narrow the scan; the same recorded-address rule used by readers decides ownership.
    const belongs = (name: unknown, owner: unknown, pin: unknown): boolean => {
      const address = recordedSeatAddress(this.db, typeof name === "string" ? name : null,
        pin == null ? undefined : { nodeId: typeof owner === "string" ? owner : null });
      return address !== null && addresses.includes(address);
    };
    const names = JSON.stringify(addresses);
    const rows = (this.db.prepare(`SELECT q.*,o.qitem_id AS owner_pin,o.destination_node_id,o.return_node_id FROM queue_items q
      LEFT JOIN queue_seat_owners o ON o.qitem_id=q.qitem_id WHERE q.state IN ('pending','in-progress','blocked')
      AND (o.destination_node_id=? OR o.return_node_id=?
        OR q.destination_session IN (SELECT value FROM json_each(?))
        OR q.return_route IN (SELECT value FROM json_each(?))) ORDER BY q.qitem_id`)
      .all(nodeId, nodeId, names, names) as Array<Record<string, unknown>>).map(row => ({
        qitemId: String(row.qitem_id),
        destination: belongs(row.destination_session, row.destination_node_id, row.owner_pin),
        returns: belongs(row.return_route, row.return_node_id, row.owner_pin),
        digest: digest(row),
      })).filter(row => row.destination || row.returns);
    const jobs = (this.db.prepare(`SELECT j.*,o.job_id AS owner_pin,o.target_node_id FROM watchdog_jobs j
      LEFT JOIN watchdog_seat_owners o ON o.job_id=j.job_id WHERE j.state IN ('active','stopped')
      AND (o.target_node_id=? OR j.target_session IN (SELECT value FROM json_each(?))) ORDER BY j.job_id`)
      .all(nodeId, names) as Array<Record<string, unknown>>)
      .filter(job => belongs(job.target_session, job.target_node_id, job.owner_pin))
      .map(job => ({ jobId: String(job.job_id), digest: digest(job) }));
    const deliveries = (this.db.prepare(`SELECT o.*,s.outbox_id AS owner_pin,s.destination_node_id FROM outbox_entries o
      LEFT JOIN outbox_seat_owners s ON s.outbox_id=o.outbox_id WHERE o.delivery_state NOT IN ('delivered','retired')
      AND (s.destination_node_id=? OR o.destination_session IN (SELECT value FROM json_each(?))) ORDER BY o.outbox_id`)
      .all(nodeId, names) as Array<Record<string, unknown>>)
      .filter(row => belongs(row.destination_session, row.destination_node_id, row.owner_pin))
      .map(row => ({ outboxId: String(row.outbox_id), digest: digest(row), state: String(row.delivery_state) }));
    const blocked = deliveries.filter(d => !["pending", "retained"].includes(d.state))
      .map(d => ({ kind: "delivery" as const, id: d.outboxId, reason: `delivery is ${d.state}; settle its existing receipt before renaming` }));
    const references = {
      readers: this.referenceRows("stream_subscriptions", "reader_session", "reader_session", addresses),
      dispositions: this.referenceRows("stream_dispositions", "stream_item_id", "effect_destination", addresses, "AND applied_at IS NULL"),
    };
    const facts = { nodeId, addresses, rows, jobs, deliveries, blocked, references };
    return { ...facts, check: digest(facts) };
  }

  private referenceRows(table: string, id: string, address: string, addresses: string[], where = ""): Array<{ id: string; digest: string }> {
    if (!exists(this.db, table)) return [];
    return (this.db.prepare(`SELECT * FROM ${table} WHERE ${address} IN (SELECT value FROM json_each(?)) ${where} ORDER BY ${id}`)
      .all(JSON.stringify(addresses)) as Array<Record<string, unknown>>).map(row => ({ id: String(row[id]), digest: digest(row) }));
  }

  carry(plan: SeatIdentityWorkPlan, destination: string, renameId: string, changeIdentity: () => void, beforeCarry?: () => void): void {
    this.queue.withSeatIdentityTransaction(() => {
      const request = digest({ nodeId: plan.nodeId, destination, check: plan.check });
      const prior = this.db.prepare("SELECT request_digest FROM seat_identity_carries WHERE rename_id=?")
        .get(renameId) as { request_digest: string } | undefined;
      if (prior) {
        if (prior.request_digest !== request) throw new Error("seat rename id reused for another request");
        return; // A lost answer never repeats work or looks up the old spelling's next holder.
      }
      if (JSON.stringify(this.preview(plan.nodeId)) !== JSON.stringify(plan)) throw new Error("seat rename plan changed; preview again");
      if (plan.blocked.length) throw new Error("seat rename has unresolved deliveries; inspect the preview");
      // Reject a present holder before any name or work is changed. Lifecycle also checks declared/flattened collisions.
      const occupied = seatNodeAtAddress(this.db, destination);
      if (occupied && occupied !== plan.nodeId || hasOtherSeatHistory(this.db, destination, plan.nodeId)) throw new Error("seat_address_conflict");
      const sourceRig = (this.db.prepare("SELECT r.name FROM rigs r JOIN nodes n ON n.rig_id=r.id WHERE n.id=?")
        .get(plan.nodeId) as { name: string }).name;
      if (!destination.endsWith(`@${sourceRig}`) || destination.split("@").length !== 2) throw new Error("seat rename stays within one rig");
      beforeCarry?.(); // Lifecycle preflight must see the original work and definition, before any carry writes.
      if (this.db.prepare("SELECT 1 FROM stream_subscriptions WHERE reader_session=?").get(destination))
        throw new Error(`The target already has a stream subscription; nothing renamed. Choose another name, or deliberately run rig stream unsubscribe ${destination}, which drops that reader's read position, then preview again.`);
      const oldLogical = (this.db.prepare("SELECT logical_id FROM nodes WHERE id=?").get(plan.nodeId) as { logical_id: string }).logical_id;
      for (const item of plan.references.dispositions) this.db.prepare(`UPDATE stream_dispositions SET effect_destination=?,
        owner_session=CASE WHEN owner_session IN (SELECT value FROM json_each(?)) THEN ? ELSE owner_session END WHERE stream_item_id=?`)
        .run(destination,JSON.stringify(plan.addresses),destination,item.id);
      for (const row of plan.rows) {
        this.queue.carrySeatIdentity(row.qitemId, plan.nodeId, destination, renameId, row);
      }
      for (const job of plan.jobs) this.jobs.carrySeatIdentity(job.jobId, plan.nodeId, destination);
      for (const delivery of plan.deliveries) {
        this.db.prepare(`UPDATE outbox_entries SET destination_session=?,
          guard_binding=CASE WHEN guard_binding IS NOT NULL THEN json_set(guard_binding,'$.session',?) ELSE NULL END
          WHERE outbox_id=?`).run(destination, destination, delivery.outboxId);
        this.db.prepare(`INSERT INTO outbox_seat_owners(outbox_id,destination_node_id) VALUES (?,?)
          ON CONFLICT(outbox_id) DO UPDATE SET destination_node_id=excluded.destination_node_id`).run(delivery.outboxId, plan.nodeId);
      }
      changeIdentity();
      const newLogical = (this.db.prepare("SELECT logical_id FROM nodes WHERE id=?").get(plan.nodeId) as { logical_id: string }).logical_id;
      for (const reader of plan.references.readers) carrySubscription(this.db, reader.id, destination, oldLogical, newLogical);
      const after = this.preview(plan.nodeId);
      if (after.addresses.length !== 1 || after.addresses[0] !== destination) throw new Error("seat rename identity was not changed to the destination");
      for (const address of plan.addresses.filter(a => a !== destination)) {
        this.db.prepare(`INSERT INTO seat_address_releases(node_id,address,rename_id) VALUES (?,?,?)
          ON CONFLICT(node_id,address) DO UPDATE SET rename_id=excluded.rename_id`).run(plan.nodeId, address, renameId);
      }
      // Naming the address again is a new ownership epoch of this same node.
      this.db.prepare("DELETE FROM seat_address_releases WHERE node_id=? AND address=?").run(plan.nodeId, destination);
      this.db.prepare("INSERT INTO seat_identity_carries(rename_id,request_digest) VALUES (?,?)").run(renameId, request);
    });
  }
}
