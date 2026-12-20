import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";

let root: string;
let db: Database.Database;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codex-context-scope-"));
  db = new Database(":memory:");
  db.exec(`CREATE TABLE rigs(id TEXT, env_json TEXT);
    CREATE TABLE nodes(id TEXT, rig_id TEXT, env_json TEXT, runtime TEXT, account_home TEXT);
    CREATE TABLE sessions(id TEXT, node_id TEXT, session_name TEXT, created_at TEXT);`);
});
afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

function home(name: string, thread = "shared", tokens = 10): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const rollout = join(dir, "rollout.jsonl");
  writeFileSync(rollout, JSON.stringify({ type: "event_msg", payload: { type: "token_count",
    info: { last_token_usage: { input_tokens: tokens, output_tokens: 0, total_tokens: tokens }, model_context_window: 100 } } }));
  const state = new Database(join(dir, "state_5.sqlite"));
  state.pragma("journal_mode = WAL");
  state.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)");
  state.prepare("INSERT INTO threads VALUES (?, ?)").run(thread, rollout);
  state.close();
  return dir;
}

function seat(memberHome?: string, rigHome?: string, accountHome?: string): void {
  const env = (value?: string) => value ? JSON.stringify({ CODEX_HOME: value }) : null;
  db.prepare("INSERT INTO rigs VALUES ('rig', ?)").run(env(rigHome));
  db.prepare("INSERT INTO nodes VALUES ('seat', 'rig', ?, 'codex', ?)").run(env(memberHome), accountHome ?? null);
  db.exec("INSERT INTO sessions VALUES ('session', 'seat', 'seat@rig', '2026-01-01')");
}

function stoppedLab(dir: string): void {
  // No session: this historical declaration is not the seat being sampled.
  db.exec("INSERT INTO rigs VALUES ('stopped-lab', NULL)");
  db.prepare("INSERT INTO nodes VALUES ('lab', 'stopped-lab', ?, 'codex', NULL)").run(JSON.stringify({ CODEX_HOME: dir }));
}

function openFilesIn(dir: string): string[] {
  return readdirSync("/proc/self/fd").flatMap(fd => {
    try { const path = readlinkSync("/proc/self/fd/" + fd); return path.startsWith(dir + "/") ? [path] : []; }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return []; throw error; }
  });
}

describe("Codex context lookup stays in the sampled seat's home", () => {
  it.each(["member", "rig", "account-switch"])("uses the %s home even when the daemon has the same thread UUID", selection => {
    const daemon = home("daemon", "shared", 90), own = home("own", "shared", 30);
    const shadowed = home("shadowed", "shared", 60);
    seat(selection === "member" ? own : shadowed, selection === "rig" ? own : shadowed,
      selection === "account-switch" ? own : undefined);
    // A rig selection is effective only when the member has no overriding declaration.
    if (selection === "rig") db.exec("UPDATE nodes SET env_json = NULL WHERE id = 'seat'");
    const store = new ContextUsageStore(db, { stateDir: root, codexHome: daemon });
    const usage = store.readCodexAndNormalize({ threadId: "shared", sessionName: "seat@rig" });
    expect(usage.totalInputTokens).toBe(30);
    expect(usage.transcriptPath).toBe(join(own, "rollout.jsonl"));
  });

  it("uses the last inserted seat after canonical name reuse and a backward wall-clock step", () => {
    const oldHome = home("predecessor"), currentHome = home("current");
    seat(oldHome);
    db.exec("UPDATE sessions SET created_at = '2027-01-01'");
    db.prepare("INSERT INTO nodes VALUES ('successor', 'rig', ?, 'codex', NULL)").run(JSON.stringify({ CODEX_HOME: currentHome }));
    db.exec("INSERT INTO sessions VALUES ('new-session', 'successor', 'seat@rig', '2025-01-01')");
    const store = new ContextUsageStore(db, { stateDir: root });
    expect(store.readCodexAndNormalize({ threadId: "shared", sessionName: "seat@rig" }).transcriptPath).toBe(join(currentHome, "rollout.jsonl"));
    expect(store.readCodexTranscriptPathForSession("shared", "seat@rig")).toBe(join(currentHome, "rollout.jsonl"));
  });

  it("keeps live context and transcript reads in the observed home after a next-launch selection changes", async () => {
    const running = home("running", "shared", 30), next = home("next", "shared", 90);
    seat(running);
    db.prepare("UPDATE nodes SET env_json = ? WHERE id = 'seat'").run(JSON.stringify({ CODEX_HOME: next }));
    // A cold reader starts after the selection changed. It must use process evidence, not a cached old selection.
    const store = new ContextUsageStore(db, { stateDir: root, codexHome: home("daemon"),
      resolveCodexObservationHome: async () => ({ kind: "home", home: running }) });
    expect((await store.readObservedCodexAndNormalize({ threadId: "shared", sessionName: "seat@rig" })).totalInputTokens).toBe(30);
    expect(await store.readObservedCodexTranscriptPathForSession("shared", "seat@rig")).toBe(join(running, "rollout.jsonl"));
  });

  it("does not open the next-launch home when the running home cannot be verified", async () => {
    const next = home("next"); seat(next);
    const store = new ContextUsageStore(db, { stateDir: root,
      resolveCodexObservationHome: async () => ({ kind: "unknown" }) });
    expect((await store.readObservedCodexAndNormalize({ threadId: "shared", sessionName: "seat@rig" })).availability).toBe("unknown");
    expect(await store.readObservedCodexTranscriptPathForSession("shared", "seat@rig")).toBeNull();
    if (process.platform === "linux") expect(openFilesIn(next)).toEqual([]);
  });

  it("does not fall through a missing own thread to an unrelated stopped lab", () => {
    const own = home("own", "other"), lab = home("stopped-lab");
    seat(own); stoppedLab(lab);
    const store = new ContextUsageStore(db, { stateDir: root, codexHome: home("daemon", "other") });
    expect(store.readCodexAndNormalize({ threadId: "shared", sessionName: "seat@rig" }).availability).toBe("unknown");
  });

  it.skipIf(process.platform !== "linux")("retains no descriptor in an unrelated stopped lab, even after a missing lookup", () => {
    const lab = home("stopped-lab"); stoppedLab(lab); seat();
    const store = new ContextUsageStore(db, { stateDir: root, codexHome: home("daemon", "other") });
    expect(openFilesIn(lab)).toEqual([]);
    expect(store.readCodexAndNormalize({ threadId: "missing", sessionName: "seat@rig" }).availability).toBe("unknown");
    expect(openFilesIn(lab)).toEqual([]);
  });

  it("keeps the configured daemon home for a seat without its own selection", () => {
    const daemon = home("daemon", "shared", 40); stoppedLab(home("lab", "shared", 80)); seat();
    const store = new ContextUsageStore(db, { stateDir: root, codexHome: daemon });
    expect(store.readCodexAndNormalize({ threadId: "shared", sessionName: "seat@rig" }).totalInputTokens).toBe(40);
  });

  it("resolves a seat transcript before token counts exist, without accepting a copied UUID from the daemon", () => {
    const own = home("own"), daemon = home("daemon"); seat(own);
    // The caller asks only for the native record path; no token event or transcript read is needed.
    rmSync(join(own, "rollout.jsonl"));
    const store = new ContextUsageStore(db, { stateDir: root, codexHome: daemon });
    expect(store.readCodexTranscriptPathForSession("shared", "seat@rig")).toBe(join(own, "rollout.jsonl"));
    expect(store.readCodexAndNormalize({ threadId: "shared", sessionName: "seat@rig" }).availability).toBe("unknown");
  });

  it("keeps the native default without searching declarations when no seat is known", () => {
    const native = home("user/.codex", "shared", 20); stoppedLab(home("lab", "lab-only"));
    const store = new ContextUsageStore(db, { stateDir: root, codexHomeDir: join(root, "user") });
    expect(store.readCodexTranscriptPath("shared")).toBe(join(native, "rollout.jsonl"));
    expect(store.readCodexTranscriptPath("lab-only")).toBeNull();
  });
});
