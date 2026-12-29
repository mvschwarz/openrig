import type Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { QUEUE_TRANSFER_COLUMNS } from "../src/domain/queue-transfer-export.js";
import { canonicalQueueJson } from "../src/domain/queue-transfer-format.js";
import { parseQueueTransfer } from "../src/domain/queue-transfer-parse.js";
import { exportLocalQueue } from "../src/queue-transfer-export-surface.js";
import { expectSameBytes } from "./helpers/same-bytes.js";

function store(old: boolean | number, change: (db: Database.Database) => void, check: (file: string, home: string, migration: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "queue-export-old-"));
  const file = join(home, "source.sqlite");
  const db = createDb(file);
  try {
    const cutoff = typeof old === "number" ? old : old ? 196 : Infinity;
    migrate(db, ALL_MIGRATIONS.filter(m => Number.parseInt(m.name, 10) < cutoff));
    db.exec(`INSERT INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, 'origin', 'minted', 'reconciled');
      INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body)
        VALUES ('qitem-a', '1', '1', 'a@demo', 'b@demo', 'pending', 'routine', 'keep this body');
      INSERT INTO queue_transitions (transition_id, qitem_id, ts, state, actor_session, transition_note, identity_principal, owner_notification_level)
        VALUES (2, 'qitem-a', '2', 'pending', 'a@demo', 'live note', 'live principal', 'routine');
      INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, actor_session, transition_note, archived_at, identity_principal, owner_notification_level)
        VALUES (1, 'qitem-a', '1', 'blocked', 'a@demo', 'archive note', '3', 'archive principal', 'urgent');
      INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref)
        VALUES (1, 'qitem-a', 'armed', 'timer', 'timer-a');
      INSERT INTO mission_control_actions (action_id, action_verb, qitem_id, actor_session, acted_at, notify_attempted, audit_notes_json)
        VALUES ('action-a', 'note', 'qitem-a', 'a@demo', '2', 0, '["audit"]');`);
    if (db.pragma("table_info(queue_erased_ids)").length) db.exec("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason) VALUES ('qitem-erased', '2', 'delete')");
    if (db.pragma("table_info(queue_erased_rigs)").length) db.exec("INSERT INTO queue_erased_rigs (rig_id, rig_name, members_digest, verified_at, completed_at) VALUES ('rig-demo', 'demo', 'digest', '1', '2')");
    // The attribution change may land before or after this exporter repair.
    // Seed real labels when its nullable columns exist; old stores lack them.
    for (const [table, runtime] of [["queue_transitions", "codex"], ["queue_transitions_archive", "claude-code"]]) {
      if ((db.pragma(`table_info(${table})`) as { name: string }[]).some(c => c.name === "writer_runtime")) {
        db.prepare(`UPDATE ${table} SET writer_runtime = ?`).run(runtime);
      }
    }
    change(db);
    const migration = db.prepare<[], { name: string }>("SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1").get()!.name;
    db.close();
    const before = readFileSync(file);
    check(file, home, migration);
    // The actual local export opens this file readonly: no migrations or data writes.
    expectSameBytes(readFileSync(file), before);
  } finally {
    if (db.open) db.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function exported(file: string, home: string) {
  const result = exportLocalQueue({ home, dbPath: file }, { kind: "host" });
  parseQueueTransfer(result.archive); // Existing importer accepts the unchanged v2 envelope.
  return JSON.parse(result.archive);
}

it("exports a pre-196 store read-only, without the absent evidence roots", () => {
  store(true, () => {}, (file, home) => {
    const archive = exported(file, home);
    expect(archive.rows[0].body).toBe("keep this body");
    expect(archive.rows[0]).not.toHaveProperty("evidenceRefRoots");
    for (const transition of archive.rows[0].transitions) expect(transition).not.toHaveProperty("writerRuntime");
    expect(archive.rows[0].transitions.map((t: { transitionId: number }) => t.transitionId)).toEqual([1, 2]);
    expect(archive.origin.schemaMigration).toMatch(/^195_/);
  });
});

it("omits optional columns across tables, including mixed live/archive history", () => {
  store(false, db => db.exec(`ALTER TABLE queue_items DROP COLUMN evidence_ref_roots;
    ALTER TABLE queue_transitions DROP COLUMN identity_principal;
    DROP INDEX IF EXISTS idx_queue_transitions_archive_slack_owner_notice;
    ALTER TABLE queue_transitions_archive DROP COLUMN transition_note;
    ALTER TABLE queue_transition_wakes DROP COLUMN delivery_status;
    ALTER TABLE mission_control_actions DROP COLUMN audit_notes_json;
    ALTER TABLE queue_erased_rigs DROP COLUMN completed_at;`), (file, home) => {
    const archive = exported(file, home);
    const row = archive.rows[0];
    expect(row).not.toHaveProperty("evidenceRefRoots");
    expect(row.body).toBe("keep this body");
    expect(row.transitions[0]).toMatchObject({ transitionId: 1, identityPrincipal: "archive principal", archivedAt: "3" });
    expect(row.transitions[0]).not.toHaveProperty("transitionNote");
    expect(row.transitions[1]).toMatchObject({ transitionId: 2, ownerNotificationLevel: "routine", transitionNote: "live note", archivedAt: null });
    expect(row.transitions[1]).not.toHaveProperty("identityPrincipal");
    expect(row.transitions[0]).not.toHaveProperty("transferSource");
    expect(row.wakeEvidence[0]).not.toHaveProperty("deliveryStatus");
    expect(row.missionControlActions[0]).not.toHaveProperty("auditNotesJson");
    expect(archive.erasedIds[0].reason).toBe("delete");
    expect(archive.erasedRigs[0]).not.toHaveProperty("completedAt");
  });
});

it("retains every current field, including real values and present nulls", () => {
  // A close's own file is kept only when the close named one, so this row's close names one.
  store(false, db => db.prepare("UPDATE queue_items SET evidence_ref_roots = ?, close_evidence_ref = ?, close_evidence_ref_roots = ?")
    .run('["proof"]', "/fixture/answer.png", '["proof"]'), (file, home) => {
    const archive = exported(file, home);
    const row = archive.rows[0];
    const records = {
      queue_items: row, queue_transitions: row.transitions[1], queue_transition_wakes: row.wakeEvidence[0],
      mission_control_actions: row.missionControlActions[0], queue_erased_ids: archive.erasedIds[0], queue_erased_rigs: archive.erasedRigs[0],
    };
    for (const [table, fields] of Object.entries(QUEUE_TRANSFER_COLUMNS)) {
      for (const field of fields) expect(records[table as keyof typeof records]).toHaveProperty(field.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()));
    }
    expect(row.evidenceRefRoots).toBe('["proof"]');
    expect(row).toMatchObject({ closeEvidenceRef: "/fixture/answer.png", closeEvidenceRefRoots: '["proof"]' });
    expect(row.summary).toBeNull();
    expect(row.transitions.map((t: { identityPrincipal: string }) => t.identityPrincipal)).toEqual(["archive principal", "live principal"]);
    expect(row.transitions.map((t: { writerRuntime: string }) => t.writerRuntime)).toEqual(["claude-code", "codex"]);
  });
});

it.each([
  ["queue_items", "body"], ["queue_transitions", "state"], ["queue_transitions_archive", "ts"],
  ["queue_transition_wakes", "wake_kind"], ["mission_control_actions", "notify_attempted"],
  ["queue_erased_ids", "erased_at"], ["queue_erased_rigs", "members_digest"],
  ["queue_transitions", "actor_session"], ["mission_control_actions", "actor_session"],
  ["queue_transition_wakes", "wake_ref"], ["queue_erased_ids", "reason"], ["queue_transitions_archive", "archived_at"],
])("names the source migration and missing required %s.%s", (table, field) => {
  store(false, db => db.exec(`ALTER TABLE ${table} RENAME COLUMN ${field} TO missing_required`), (file, home, migration) => {
    expect(() => exportLocalQueue({ home, dbPath: file }, { kind: "host" }))
      .toThrow(`source store at migration ${migration} lacks required columns: ${table}.${field}. ` +
        "Run this version's daemon on the source store once to update it, then export again; export never migrates it.");
  });
});

it("selects safely when an optional tags column is absent", () => {
  store(false, db => db.exec("ALTER TABLE queue_items RENAME COLUMN tags TO old_tags"), (file, home) => {
    expect(exported(file, home).rows[0]).not.toHaveProperty("tags");
    const result = exportLocalQueue({ home, dbPath: file }, { kind: "mission", names: ["demo"] });
    parseQueueTransfer(result.archive);
    expect(result.rows).toEqual([]);
    expect(result.scope.missions).toEqual(["demo"]);
  });
});

it("exports a pre-155 store with no erasure tables as empty receipts, read-only", () => {
  store(155, () => {}, (file, home) => {
    const archive = exported(file, home);
    expect(archive.erasedIds).toEqual([]);
    expect(archive.erasedRigs).toEqual([]);
    expect(archive.rows[0].body).toBe("keep this body");
    expect(archive.rows[0].transitions.map((t: { transitionId: number }) => t.transitionId)).toEqual([1, 2]);
    expect(archive.origin.schemaMigration).toMatch(/^154_/);
  });
});

it("exports a pre-205 store read-only without writer runtime fields", () => {
  store(205, () => {}, (file, home) => {
    const archive = exported(file, home);
    expect(archive.rows[0].body).toBe("keep this body");
    expect(archive.rows[0].transitions.map((t: { transitionId: number }) => t.transitionId)).toEqual([1, 2]);
    for (const transition of archive.rows[0].transitions) expect(transition).not.toHaveProperty("writerRuntime");
    expect(archive.origin.schemaMigration).toMatch(/^204_/);
  });
});

it("keeps the merged writer runtime null-to-absent representation", () => {
  store(false, db => db.exec("UPDATE queue_transitions SET writer_runtime = NULL; UPDATE queue_transitions_archive SET writer_runtime = NULL"), (file, home) => {
    const archive = exported(file, home);
    for (const transition of archive.rows[0].transitions) expect(transition).not.toHaveProperty("writerRuntime");
    expect(archive.rows[0].summary).toBeNull();
  });
});

it.each(["queue_transitions", "queue_transitions_archive"])("keeps writer runtime optional independently for %s", table => {
  store(false, db => db.exec(`ALTER TABLE ${table} DROP COLUMN writer_runtime`), (file, home) => {
    const transitions = exported(file, home).rows[0].transitions;
    const missing = table === "queue_transitions" ? 1 : 0;
    expect(transitions[missing]).not.toHaveProperty("writerRuntime");
    expect(transitions[1 - missing].writerRuntime).toBe(missing === 1 ? "claude-code" : "codex");
  });
});

// A source updated across migration 239 while an archive it exported is staged compares each row it exports now with the
// archive's, and refuses a row that differs as stale.
it("exports an unchanged row the same before and after migration 239 when its close named no file", () => {
  let before = "";
  store(239, () => {}, (file, home, migration) => {
    expect(migration).toMatch(/^238_/);
    before = canonicalQueueJson(exported(file, home).rows[0]);
  });
  store(false, () => {}, (file, home) => {
    // Red before: the updated store's row also carried closeEvidenceRef: null and closeEvidenceRefRoots: null.
    expect(canonicalQueueJson(exported(file, home).rows[0])).toBe(before);
  });
});
