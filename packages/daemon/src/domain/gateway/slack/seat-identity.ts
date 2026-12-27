import type Database from "better-sqlite3";
import { seatNodeAtAddress } from "../../seat-address-identity.js";

type Kind = "root" | "part" | "source";
export const slackMessageReference = (channel: string, timestamp: string): string => JSON.stringify([channel, timestamp]);
const enabled = (db: Database.Database) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='slack_seat_owners'").get();

/** Ownership survives cache rebuilding. Neither historical stamps nor a queue item's source text is rewritten. */
export function pinSlackSeat(db: Database.Database, kind: Kind, reference: string, session: string, nodeId?: string): void {
  if (!enabled(db)) return;
  const owner = nodeId ?? seatNodeAtAddress(db, session);
  if (owner) db.prepare("INSERT INTO slack_seat_owners(kind,reference,node_id) VALUES (?,?,?) ON CONFLICT DO NOTHING")
    .run(kind, reference, owner);
}

export function slackSeatNode(db: Database.Database, kind: Kind, reference: string): string | null {
  if (!enabled(db)) return null;
  return (db.prepare("SELECT node_id FROM slack_seat_owners WHERE kind=? AND reference=?").get(kind, reference) as
    { node_id: string } | undefined)?.node_id ?? null;
}

/** Preserve ordinary replacement routing until an explicit rename, matching queue retainedSeatAddress.
 * After a rename the node owns the conversation, including when it is later removed or archived. */
export function slackSeatAddress(db: Database.Database, kind: Kind, reference: string, recorded: string): string | null {
  const nodeId = slackSeatNode(db, kind, reference);
  if (!nodeId || !db.prepare("SELECT 1 FROM seat_address_releases WHERE node_id=? LIMIT 1").get(nodeId)) return recorded;
  return (db.prepare(`SELECT s.session_name FROM sessions s JOIN nodes n ON n.id=s.node_id JOIN rigs r ON r.id=n.rig_id
    WHERE n.id=? AND r.archived_at IS NULL ORDER BY s.id DESC LIMIT 1`).get(nodeId) as
    { session_name: string } | undefined)?.session_name ?? null;
}

/** Slack's projected source is the agent side: a human-bound ask's sender, otherwise the work item's owner. */
export function pinSlackConversationOwner(db: Database.Database, conversation: string, recorded: string): void {
  if (!enabled(db)) return;
  const owner = (db.prepare("SELECT destination_node_id FROM queue_seat_owners WHERE qitem_id=?").get(conversation) as
    { destination_node_id: string | null } | undefined)?.destination_node_id;
  pinSlackSeat(db, "source", conversation, recorded, owner ?? undefined);
}

/** A posted reply can arrive after rename. Pin its already-owed conversation before looking up the spelling again. */
export function pinSlackMessage(db: Database.Database, kind: "root" | "part", channel: string, timestamp: string,
  conversation: string, recorded: string, side: "source" | "destination" = "source"): void {
  if (!enabled(db)) return;
  if (side === "destination") {
    const owner = slackSeatNode(db, "source", conversation) ??
      (db.prepare("SELECT destination_node_id FROM queue_seat_owners WHERE qitem_id=?").get(conversation) as
        { destination_node_id: string | null } | undefined)?.destination_node_id;
    pinSlackSeat(db, kind, slackMessageReference(channel, timestamp), recorded, owner ?? undefined);
    return;
  }
  let nodeId = slackSeatNode(db, "source", conversation);
  if (!nodeId) {
    pinSlackConversationOwner(db, conversation, recorded);
    nodeId = slackSeatNode(db, "source", conversation);
  }
  pinSlackSeat(db, kind, slackMessageReference(channel, timestamp), recorded, nodeId ?? undefined);
}

/** Sources include closed notices still owed or retained by the connector. Only ownership metadata is pinned;
 * historical queue text and closed destinations never change. An explicitly renamed owner's pin stays with it. */
export function pinRenamedSlackSeat(db: Database.Database, nodeId: string, from: string): void {
  if (!enabled(db)) return;
  // Ordinary replacements still route by name. The first explicit rename claims that name's inherited conversations;
  // a prior owner's explicit release makes its existing pin immutable instead.
  const claim = (kind: Kind, reference: string) => db.prepare(`INSERT INTO slack_seat_owners(kind,reference,node_id) VALUES (?,?,?)
    ON CONFLICT(kind,reference) DO UPDATE SET node_id=excluded.node_id
    WHERE NOT EXISTS (SELECT 1 FROM seat_address_releases r WHERE r.node_id=slack_seat_owners.node_id)`)
    .run(kind, reference, nodeId);
  for (const row of db.prepare(`SELECT q.qitem_id,q.source_session,q.destination_session,o.destination_node_id
    FROM queue_items q LEFT JOIN queue_seat_owners o ON o.qitem_id=q.qitem_id
    WHERE q.source_session=? OR q.destination_session=? OR o.destination_node_id=?`).all(from, from, nodeId) as
    Array<{ qitem_id: string; source_session: string; destination_session: string; destination_node_id: string | null }>) {
    const renamedOwner = row.destination_node_id && db.prepare("SELECT 1 FROM seat_address_releases WHERE node_id=? LIMIT 1").get(row.destination_node_id);
    const owner = renamedOwner ? row.destination_node_id : seatNodeAtAddress(db, row.destination_session);
    if (owner === nodeId || (!owner && !row.destination_node_id && row.source_session === from)) claim("source", row.qitem_id);
  }
  const messages = renamedSlackMessages(db, nodeId, from);
  for (const row of messages.roots)
    claim("root", slackMessageReference(row.channel, row.thread_ts));
  for (const row of messages.parts)
    claim("part", slackMessageReference(row.channel, row.message_ts));
}

/** Exactly the bindings the rename writer may claim: own pins, or inherited names not explicitly released by their owner. */
function renamedSlackMessages(db: Database.Database, nodeId: string, from: string) {
  return {
    roots: db.prepare(`SELECT t.* FROM thread_seat_map t LEFT JOIN slack_seat_owners o
      ON o.kind='root' AND o.reference=json_array(t.channel,t.thread_ts)
      WHERE o.node_id=? OR (t.seat=? AND NOT EXISTS (SELECT 1 FROM seat_address_releases r WHERE r.node_id=o.node_id))
      ORDER BY t.channel,t.thread_ts`).all(nodeId, from) as Array<{ channel: string; thread_ts: string }>,
    parts: db.prepare(`SELECT t.* FROM thread_part_map t LEFT JOIN slack_seat_owners o
      ON o.kind='part' AND o.reference=json_array(t.channel,t.message_ts)
      WHERE o.node_id=? OR (t.seat=? AND NOT EXISTS (SELECT 1 FROM seat_address_releases r WHERE r.node_id=o.node_id))
      ORDER BY t.channel,t.message_ts`).all(nodeId, from) as Array<{ channel: string; message_ts: string }>,
  };
}

/** Rename's read-only drift input. No token files or credentials are read. */
export function slackSeatBindingFacts(db: Database.Database, nodeId: string, from: string) {
  if (!enabled(db)) return null;
  return {
    ...renamedSlackMessages(db, nodeId, from),
    sources: db.prepare("SELECT qitem_id FROM queue_items WHERE source_session=? OR destination_session=? ORDER BY qitem_id").all(from, from),
    owners: db.prepare("SELECT * FROM slack_seat_owners WHERE node_id=? ORDER BY kind,reference").all(nodeId),
  };
}
