// The wake ladder reads its choice-prompt alert rows on every tick: the closed alerts' tags, and the permission alerts'
// episode tags. Both walked every queue row to find the few alerts. Migration 223's partial index lists only rows whose
// tag text could hold the alert tag, so each read covers those rows alone. These cells pin the plans and the answers.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import {
  CLOSED_PROMPT_ALERT_TAGS_SQL, PERMISSION_PROMPT_ALERT_TAGS_SQL, PROMPT_ALERT_ROWS, PROMPT_ALERT_TAG,
} from "../src/domain/queue-wake-ladder.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("the wake ladder's prompt-alert reads cover only rows that can carry the alert tag", () => {
  let db: Database.Database;
  beforeEach(() => { db = createAllMigrationsTestDb(); });
  afterEach(() => { db.close(); });

  const plan = (sql: string, params: unknown[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail);

  let n = 0;
  function row(tags: string, state = "done"): string {
    const id = `qitem-alert-${++n}`;
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tags, body)
      VALUES (?, ?, ?, 'a@r', 'b@r', ?, 'routine', ?, 'body')`).run(id, `2026-01-01T00:00:${String(n).padStart(2, "0")}Z`, "x", state, tags);
    db.prepare(`INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, ?, 'a@r', 'closed')`)
      .run(id, `2026-01-02T00:00:${String(n).padStart(2, "0")}Z`, state);
    return id;
  }

  it("keeps the index condition byte-identical to PROMPT_ALERT_ROWS", () => {
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_queue_items_prompt_alert'").get() as { sql: string } | undefined;
    expect(index?.sql).toContain(`WHERE ${PROMPT_ALERT_ROWS}`);
  });

  it("plans both tick reads through the partial index, with no scan of every queue row", () => {
    for (const [sql, params] of [
      [CLOSED_PROMPT_ALERT_TAGS_SQL, [PROMPT_ALERT_TAG, "retired", "wake-ladder@system", "cleared"]],
      [PERMISSION_PROMPT_ALERT_TAGS_SQL, [PROMPT_ALERT_TAG, 15, "prompt-episode:"]],
    ] as const) {
      const details = plan(sql, [...params]);
      expect(details.join(" | ")).toContain("idx_queue_items_prompt_alert");
      expect(details).not.toContain("SCAN queue_items");
    }
  });

  it("still finds an alert whose tag text spells the tag with a JSON escape, and no untagged row", () => {
    const plain = row(JSON.stringify([PROMPT_ALERT_TAG, "prompt-episode:s@r|permission-hook:e1|"]));
    const escaped = row(JSON.stringify([PROMPT_ALERT_TAG, "prompt-episode:s@r|permission-hook:e2|"]).replace(`"${PROMPT_ALERT_TAG}"`, '"wake\\u002dprompt-refusal"'));
    row(JSON.stringify(["unrelated", "prompt-episode:s@r|permission-hook:e3|"]));
    row(JSON.stringify(["wake-prompt-refusal-other"]));
    const closed = db.prepare(CLOSED_PROMPT_ALERT_TAGS_SQL).all(PROMPT_ALERT_TAG, "retired", "wake-ladder@system", "cleared") as Array<{ value: string }>;
    expect(new Set(closed.map((r) => r.value))).toEqual(new Set([PROMPT_ALERT_TAG, "prompt-episode:s@r|permission-hook:e1|", "prompt-episode:s@r|permission-hook:e2|"]));
    const episodes = db.prepare(PERMISSION_PROMPT_ALERT_TAGS_SQL).all(PROMPT_ALERT_TAG, "prompt-episode:".length, "prompt-episode:") as Array<{ qitem_id: string; value: string }>;
    expect(episodes.map((r) => r.qitem_id)).toEqual([escaped, plain]); // newest first
  });
});
