import type Database from "better-sqlite3";

/** The marker kind, null for an unknown kind, or undefined when there is no marker. */
export function erasedIdKind(db: Database.Database, qitemId: string): string | null | undefined {
  try {
    return (db.prepare("SELECT record_kind AS kind FROM queue_erased_ids WHERE qitem_id = ?")
      .get(qitemId) as { kind: string | null } | undefined)?.kind;
  } catch (err) {
    if (err instanceof Error && /no such table: queue_erased_ids/.test(err.message)) return undefined;
    if (err instanceof Error && /no such column: record_kind/.test(err.message)) {
      return db.prepare("SELECT 1 FROM queue_erased_ids WHERE qitem_id = ?").get(qitemId) ? null : undefined;
    }
    throw err;
  }
}

export function erasedStagedCreateMessage(qitemId: string): string {
  return `Staged pull item ${qitemId} was erased on this host. Use a new ID for different work.`;
}
