import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fireCompaction } from "../src/adapters/stub-compaction.js";
import { fireRestore } from "../src/adapters/stub-restore.js";
import { packetRetention } from "../src/domain/compaction-packet-retention.js";
import { assertNoPendingSeatCompaction, previewSeatOwnedFiles } from "../src/domain/seat-rename-files.js";
import { finishPendingSeatRenamePaths } from "../src/domain/seat-rename-paths.js";
import { checkpointFileName } from "../src/domain/seat-checkpoint-path.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("the stopped seat's short list of OpenRig-owned files", () => {
  let home: string;
  const from = "dev-maker@demo", to = "build-maker@demo";
  const put = (file: string, text = "kept bytes\n") => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  const files = () => previewSeatOwnedFiles({ home, transcriptsRoot: join(home, "transcripts"), rig: "demo", cwd: join(home, "project"), from, to });
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "seat-files-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("moves each existing file once, leaves absent files absent, and retries an interrupted list without overwriting", () => {
    put(join(home, "transcripts", "demo", `${from}.log`));
    put(join(home, "state", "context-usage", `${from}.json`));
    put(join(home, "compaction", "preparation", from, "finished", "COMPACTION-STATE.json"), JSON.stringify({ phase: "done", session: from, mapPath: "recorded path stays as written" }));
    put(join(home, "compaction", "post-compact-extra", `${from}.md`));
    put(join(home, "project", checkpointFileName(from)));
    const plan = files(), db = cloneAllMigrationsTestDb();
    try {
      db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
        VALUES ('files','node','dev.maker','build.maker',?,?,?,'{}',1)`).run(from, to, JSON.stringify({ plan: { moves: plan } }));
      let calls = 0;
      expect(() => finishPendingSeatRenamePaths(db, "node", (a, b) => { if (++calls === 2) throw new Error("interrupted"); renameSync(a, b); })).toThrow("interrupted");
      finishPendingSeatRenamePaths(db, "node");
      finishPendingSeatRenamePaths(db, "node", () => { throw new Error("already finished"); });
      for (const pair of plan) {
        expect(existsSync(pair.from)).toBe(false);
        expect(existsSync(pair.to)).toBe(pair.source !== null);
        if (pair.source && pair.kind === "file") expect(readFileSync(pair.to, "utf8")).toBe("kept bytes\n");
      }
      expect(readFileSync(join(home, "compaction", "preparation", to, "finished", "COMPACTION-STATE.json"), "utf8")).toContain('"session":"dev-maker@demo"');
    } finally { db.close(); }
  });

  it("refuses destination files, links and pending or unreadable compaction before a move", () => {
    put(join(home, "transcripts", "demo", `${to}.log`));
    expect(files).toThrow(/already exists/);
    rmSync(join(home, "transcripts", "demo", `${to}.log`));
    symlinkSync(join(home, "not-there"), join(home, "transcripts", "demo", `${from}.log`));
    expect(files).toThrow(/ordinary file/);
    const pending = join(home, "compaction", "restore-pending", `${from}.json`);
    put(pending, "{}");
    expect(() => assertNoPendingSeatCompaction({ home, session: from })).toThrow(/start it once/);
    rmSync(pending);
    put(pending, "unreadable json");
    expect(() => assertNoPendingSeatCompaction({ home, session: from })).toThrow(/start it once/);
  });

  it("moves a marker delivered by the shipped bridge as history, without replaying its packet under either name", () => {
    const plugin = join(import.meta.dirname, "../assets/plugins/openrig-core");
    const transcript = join(home, "transcript.jsonl"), cwd = join(home, "project");
    put(transcript, JSON.stringify({ sessionId: "fixture", cwd, message: { role: "user", content: "Keep this synthetic work." } }) + "\n");
    mkdirSync(cwd);
    const compact = (sessionName: string) => fireCompaction({ hookScriptPath: join(plugin, "skills/claude-compaction-restore/scripts/precompact-hook.mjs"),
      openrigHome: home, sessionName, cwd, transcriptPath: transcript });
    const restore = (sessionName: string) => fireRestore({ bridgeScriptPath: join(plugin, "hooks/scripts/compaction-restore-bridge.cjs"),
      openrigHome: home, sessionName, cwd, transcriptPath: transcript });
    const marker = compact(from).markerPath;
    expect(() => assertNoPendingSeatCompaction({ home, session: from })).toThrow(/start it once/);
    expect(restore(from).delivered).toBe(true);
    const bytes = readFileSync(marker, "utf8"), historical = JSON.parse(bytes);
    expect(historical).toMatchObject({ sessionName: from, deliveryCount: 1, deliveredAt: expect.any(String) });
    expect(() => assertNoPendingSeatCompaction({ home, session: from })).not.toThrow();
    for (const pair of files()) if (pair.source) renameSync(pair.from, pair.to);
    const renamed = join(home, "compaction", "restore-pending", `${to}.json`);
    expect(readFileSync(renamed, "utf8")).toBe(bytes);
    expect(restore(from).delivered).toBe(false);
    expect(restore(to).delivered).toBe(false);
    // Packet retention resolves the recorded build, not a guessed current spelling.
    expect(packetRetention()!.claimForMarker({ home, marker: historical, attemptId: "history-reader", occupant: "same-node", reader: "test" }))
      .toMatchObject({ ok: true, session: from, jobId: historical.jobId, outputDir: historical.outputDir });
    compact(to);
    expect(JSON.parse(readFileSync(renamed, "utf8"))).toMatchObject({ sessionName: to, deliveryCount: 0, deliveredAt: null });
    expect(restore(to).delivered).toBe(true);
  });

  it("keeps unlabelled live instructions and requires an old-seat declaration to name the new seat before moving", () => {
    const file = join(home, "compaction", "post-compact-extra", `${from}.md`);
    put(file, "Use these instructions.\n"); expect(files).not.toThrow();
    put(file, `---\ntarget_seat: ${from}\n---\nUse these instructions.\n`);
    expect(files).toThrow(/If you abandon the rename, put dev-maker@demo back/);
    put(file, `---\ntarget_seat: ${to}\n---\nUse these instructions.\n`); expect(files).not.toThrow();
  });
});
