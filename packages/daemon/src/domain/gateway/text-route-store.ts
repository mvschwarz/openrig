// The daemon's own records for urgent text routes: reply codes and verification (migration 239).
//
// A reply code is how a plain phone conversation names the question it answers. Every text the daemon sends for a
// decision carries one, unique for that person and never reused, so a code maps to exactly one delivered version of one
// question for ever. The code is stored with its decision before the decision is buffered.

import type Database from "better-sqlite3";

/** The provenance of a person's words that came by their text route. On a permission ask such words always go to an
 *  agent to judge, never the plain yes/no shortcut a button or a Slack reply takes. */
export const TEXT_PROVENANCE = "gateway:text:v1";

/** The principal recorded with text provenance: the registered person the phone maps to, by entity id, as Slack records
 *  its `gateway:slack:v1` principal. A person's address is pinned to `<entityId>@external`. */
export function textIdentityPrincipal(actorSession: string): string {
  return actorSession.endsWith("@external") ? actorSession.slice(0, -"@external".length) : actorSession;
}

/** Letters with no look-alike (no I, L or O) and digits 2-9 (no 0 or 1). Codes are matched case-insensitively. */
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ";
const DIGITS = "23456789";

/** The n-th code (0-based): A2 … A9, B2 … Z9, AA2 …; letters in bijective base 23, then one digit. */
export function replyCodeFor(seq: number): string {
  if (!Number.isInteger(seq) || seq < 0) throw new Error(`invalid reply code sequence ${seq}`);
  const digit = DIGITS[seq % DIGITS.length]!;
  let n = Math.floor(seq / DIGITS.length) + 1;
  let letters = "";
  while (n > 0) {
    n -= 1;
    letters = LETTERS[n % LETTERS.length]! + letters;
    n = Math.floor(n / LETTERS.length);
  }
  return letters + digit;
}

/** A token shaped like a reply code (it may still be unknown). */
export const REPLY_CODE_TOKEN = /\b([A-HJKMNP-Za-hjkmnp-z]{1,3}[2-9])\b/g;
/** A message that LEADS with a code, optionally in brackets and followed by punctuation: "A7 yes", "[a7]: no", "A7". */
const LEADING_CODE = /^\s*\[?\s*([A-HJKMNP-Za-hjkmnp-z]{1,3}[2-9])\s*\]?(?=$|[\s:,.;!?)-])/;

export function leadingReplyCode(text: string): string | null {
  const match = LEADING_CODE.exec(text);
  return match ? match[1]!.toUpperCase() : null;
}

/** The person's words without the code they led with to address the text ("A7: yes" → "yes"), so the answer on record
 *  is what they said. Only that code is removed, and a message that is nothing but the code is kept whole. */
export function stripLeadingReplyCode(text: string, code: string): string {
  const match = LEADING_CODE.exec(text);
  if (!match || match[1]!.toUpperCase() !== code.toUpperCase()) return text;
  // Separators only: a hyphen or dot that starts a number ("-5", ".5") is part of the answer.
  const rest = text.slice(match[0].length).replace(/^(?:[\s:,;)]|-(?![\d.])|\.(?!\d))+/, "");
  return rest.trim() ? rest : text;
}

/** Every code-shaped token in the message, upper-cased, in order, without repeats. */
export function replyCodeTokens(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(REPLY_CODE_TOKEN)) seen.add(match[1]!.toUpperCase());
  return [...seen];
}

export interface ReplyCodeRecord {
  entityId: string;
  code: string;
  connectorRef: string;
  deliveryId: string;
  purpose: "ask" | "verify";
  notificationKey: string | null;
  qitemId: string | null;
  replyRef: string | null;
  createdAt: string;
}

interface Row { entity_id: string; code: string; connector_ref: string; delivery_id: string; purpose: "ask" | "verify";
  notification_key: string | null; qitem_id: string | null; reply_ref: string | null; created_at: string }
const fromRow = (row: Row): ReplyCodeRecord => ({ entityId: row.entity_id, code: row.code, connectorRef: row.connector_ref,
  deliveryId: row.delivery_id, purpose: row.purpose, notificationKey: row.notification_key, qitemId: row.qitem_id,
  replyRef: row.reply_ref, createdAt: row.created_at });

export class TextRouteStore {
  constructor(private readonly db: Database.Database, private readonly now: () => Date = () => new Date()) {}

  /** The code for this text decision: its existing one when the decision was already given one (a replay keeps its
   *  code), otherwise the person's next unused code, stored in the same transaction. */
  allocateReplyCode(input: Omit<ReplyCodeRecord, "code" | "createdAt">): ReplyCodeRecord {
    return this.db.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM text_reply_codes WHERE delivery_id = ?").get(input.deliveryId) as Row | undefined;
      if (existing) return fromRow(existing);
      const next = (this.db.prepare("SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM text_reply_codes WHERE entity_id = ?")
        .get(input.entityId) as { seq: number }).seq;
      const record: ReplyCodeRecord = { ...input, code: replyCodeFor(next), createdAt: this.now().toISOString() };
      this.db.prepare(`INSERT INTO text_reply_codes (entity_id, code, seq, connector_ref, delivery_id, purpose, notification_key, qitem_id, reply_ref, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(record.entityId, record.code, next, record.connectorRef, record.deliveryId, record.purpose,
        record.notificationKey, record.qitemId, record.replyRef, record.createdAt);
      return record;
    }).immediate();
  }

  /** The text that carried this code for this person, or null when it's not one of theirs. */
  findByCode(entityId: string, code: string): ReplyCodeRecord | null {
    const row = this.db.prepare("SELECT * FROM text_reply_codes WHERE entity_id = ? AND code = ?").get(entityId, code.toUpperCase()) as Row | undefined;
    return row ? fromRow(row) : null;
  }

  findByDeliveryId(deliveryId: string): ReplyCodeRecord | null {
    const row = this.db.prepare("SELECT * FROM text_reply_codes WHERE delivery_id = ?").get(deliveryId) as Row | undefined;
    return row ? fromRow(row) : null;
  }

  /** The person's asks texted on this route, newest first: the candidates for a reply that names none. */
  askCodes(entityId: string, connectorRef: string): ReplyCodeRecord[] {
    return (this.db.prepare(`SELECT * FROM text_reply_codes WHERE entity_id = ? AND connector_ref = ? AND purpose = 'ask'
      ORDER BY seq DESC`).all(entityId, connectorRef) as Row[]).map(fromRow);
  }

  verification(entityId: string, connectorRef: string): { joinedAt: string | null; testDeliveryId: string | null; verifiedAt: string | null } {
    const row = this.db.prepare("SELECT joined_at, test_delivery_id, verified_at FROM text_route_verifications WHERE entity_id = ? AND connector_ref = ?")
      .get(entityId, connectorRef) as { joined_at: string | null; test_delivery_id: string | null; verified_at: string | null } | undefined;
    return { joinedAt: row?.joined_at ?? null, testDeliveryId: row?.test_delivery_id ?? null, verifiedAt: row?.verified_at ?? null };
  }

  /** The bridge saw the person's join phrase from their phone. A second join for a route already joined changes nothing. */
  recordJoined(entityId: string, connectorRef: string): { changed: boolean } {
    const result = this.db.prepare(`INSERT INTO text_route_verifications (entity_id, connector_ref, joined_at) VALUES (?, ?, ?)
      ON CONFLICT (entity_id, connector_ref) DO UPDATE SET joined_at = excluded.joined_at WHERE joined_at IS NULL`)
      .run(entityId, connectorRef, this.now().toISOString());
    return { changed: result.changes > 0 };
  }

  recordTestDelivery(entityId: string, connectorRef: string, deliveryId: string): void {
    this.db.prepare("UPDATE text_route_verifications SET test_delivery_id = ? WHERE entity_id = ? AND connector_ref = ? AND verified_at IS NULL")
      .run(deliveryId, entityId, connectorRef);
  }

  /** The person replied to the test text's code: the round trip is proven. */
  recordVerified(entityId: string, connectorRef: string): void {
    this.db.prepare("UPDATE text_route_verifications SET verified_at = ? WHERE entity_id = ? AND connector_ref = ? AND joined_at IS NOT NULL AND verified_at IS NULL")
      .run(this.now().toISOString(), entityId, connectorRef);
  }

  /** Whether any text through this connector carried a reply code. Codes are kept for ever, so this stays true after the
   *  route that sent them is removed or its file stops reading. False on an older database without the table. */
  connectorCarriedCodes(connectorRef: string): boolean {
    try {
      return this.db.prepare("SELECT 1 FROM text_reply_codes WHERE connector_ref = ? LIMIT 1").get(connectorRef) !== undefined;
    } catch {
      return false;
    }
  }
}
