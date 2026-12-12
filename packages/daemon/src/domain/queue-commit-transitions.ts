import type Database from "better-sqlite3";
import { runSyncSite } from "./sync-site-wrap.js";

export interface QueueCommitScope {
  rig: string;
  targetRepo: string;
  tag: string;
  commit: string;
}

interface TransitionMatch {
  qitemId: string;
  sourceSession: string;
  destinationSession: string;
  namesCommit: 0 | 1;
  transitionId: number | null;
  actorSession: string | null;
  identityProvenance: string | null;
  identityPrincipal: string | null;
  transitionNote: string | null;
  originHostId: string | null;
  originMintedAt: string | null;
  originTransitionId: number | null;
}

/** Member addresses carry their rig after the first @, with an optional host after the second. */
function participantRig(column: "source_session" | "destination_session"): string {
  const rigAndHost = `substr(${column}, instr(${column}, '@') + 1)`;
  return `instr(${column}, '@') > 1 AND substr(${rigAndHost}, 1, instr(${rigAndHost} || '@', '@') - 1) = @rig`;
}

/** Read one snapshot. Request text is diagnostic only. A note on any matching
 * row, including an old or terminal row, can carry the newest verdict. */
export function listCommitTransitions(db: Database.Database, scope: QueueCommitScope, limit: number) {
  // Join history by item. Check the reviewer in the filter so SQLite cannot use the
  // actor index to rescan a reviewer's entire archive for each scoped item.
  const matchingHistory = (table: "queue_transitions" | "queue_transitions_archive") => `
    SELECT t.qitem_id, t.transition_id, t.actor_session, t.identity_provenance, t.identity_principal, t.transition_note
    FROM scoped q JOIN ${table} t ON t.qitem_id = q.qitem_id
    WHERE CASE
        WHEN t.actor_session IS NOT q.destination_session
          OR (t.identity_provenance IS NOT 'transport:v1' AND t.identity_provenance IS NOT 'principal:v1') THEN 0
        WHEN instr(t.transition_note, @commit) > 0 THEN 1
        WHEN instr(t.transition_note, char(92) || 'u') = 0 THEN 0
        WHEN json_valid(t.transition_note) THEN EXISTS (
          SELECT 1 FROM json_each(t.transition_note) j WHERE j.key = 'commit' AND j.value = @commit
        )
        ELSE substr(ltrim(t.transition_note, char(32, 9, 10, 13)), 1, 1) = '{'
      END`;
  // Preserve literal mentions for diagnostics. Decode escaped JSON values and
  // keep potentially parseable non-standard objects for the consumer to judge.
  const sql = `
    WITH scoped AS (
      SELECT qitem_id, source_session, destination_session,
        instr(coalesce(body, ''), @commit) > 0
          OR instr(coalesce(summary, ''), @commit) > 0
          OR instr(coalesce(resolution, ''), @commit) > 0 AS names_commit
      FROM queue_items
      WHERE target_repo = @targetRepo
        AND ${participantRig("source_session")}
        AND ${participantRig("destination_session")}
        AND EXISTS (
          SELECT 1 FROM json_each(CASE WHEN json_valid(tags) THEN
            CASE WHEN json_type(tags) = 'array' THEN tags ELSE '[]' END ELSE '[]' END)
          WHERE value = @tag
        )
    ), matches AS (
      ${matchingHistory("queue_transitions")}
      UNION ALL
      ${matchingHistory("queue_transitions_archive")}
    )
    SELECT q.qitem_id AS qitemId, q.source_session AS sourceSession,
      q.destination_session AS destinationSession, q.names_commit AS namesCommit,
      t.transition_id AS transitionId, t.actor_session AS actorSession,
      t.identity_provenance AS identityProvenance, t.identity_principal AS identityPrincipal,
      t.transition_note AS transitionNote,
      origin.origin_host_id AS originHostId, origin.origin_minted_at AS originMintedAt,
      origin.origin_transition_id AS originTransitionId
    FROM scoped q LEFT JOIN matches t ON t.qitem_id = q.qitem_id
    LEFT JOIN queue_transfer_transition_origins origin ON origin.transition_id = t.transition_id
    WHERE q.names_commit OR t.transition_id IS NOT NULL
    ORDER BY q.qitem_id, t.transition_id
    LIMIT @fetch
  `;
  const bindings = { ...scope, fetch: limit + 1 };
  const rows = runSyncSite("queue.commit_transitions", () =>
    db.prepare<[typeof bindings], TransitionMatch>(sql).all(bindings));
  return {
    ...scope,
    limit,
    truncated: rows.length > limit,
    matches: rows.slice(0, limit).map(({ originHostId, originMintedAt, originTransitionId, ...row }) => ({
      ...row,
      namesCommit: row.namesCommit === 1,
      ...(originHostId !== null && originMintedAt !== null && originTransitionId !== null
        ? { importedFrom: { hostId: originHostId, mintedAt: originMintedAt, transitionId: originTransitionId } }
        : {}),
    })),
  };
}
