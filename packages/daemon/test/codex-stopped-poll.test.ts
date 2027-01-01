import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { codexObservationHomeForSession } from "../src/domain/seat-runtime-home.js";

let root: string, db: Database.Database;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "stopped-codex-poll-")); db = createFullTestDb(); });
afterEach(() => { vi.useRealTimers(); db.close(); rmSync(root, { recursive: true, force: true }); });

function openFiles(home: string): string[] {
  return readdirSync("/proc/self/fd").flatMap(fd => {
    try { const file = readlinkSync(`/proc/self/fd/${fd}`); return file.startsWith(home + "/") ? [file] : []; }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return []; throw error; }
  });
}

it.each(["exited", "superseded", "detached"].flatMap(status => [false, true].map(shared => ({ status, shared }))))(
  "repeated real polls after a Codex seat becomes $status keep its reads short-lived (shared home $shared)", async ({ status, shared }) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const home = join(root, "codex"); mkdirSync(home);
  const rollout = join(home, "rollout.jsonl");
  writeFileSync(rollout, JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: {
    last_token_usage: { input_tokens: 30, output_tokens: 0 }, model_context_window: 100 } } }));
  const state = new Database(join(home, "state_5.sqlite"));
  state.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT)");
  state.prepare("INSERT INTO threads VALUES ('thread', ?)").run(rollout); state.close();
  const repo = new RigRepository(db), registry = new SessionRegistry(db), rig = repo.createRig("fixture");
  const node = repo.addNode(rig.id, "seat", { runtime: "codex", env: { CODEX_HOME: home } });
  const session = registry.registerSession(node.id, "seat@fixture");
  registry.updateStatus(session.id, "running"); registry.updateStartupStatus(session.id, "ready");
  registry.updateBinding(node.id, { tmuxSession: session.sessionName, tmuxPane: "%1" });
  db.prepare("UPDATE sessions SET resume_token = 'thread' WHERE id = ?").run(session.id);
  let peer: ReturnType<SessionRegistry["registerSession"]> | undefined;
  if (shared) {
    const other = repo.addNode(rig.id, "peer", { runtime: "codex", env: { CODEX_HOME: home } });
    peer = registry.registerSession(other.id, "peer@fixture");
    registry.updateStatus(peer.id, "running"); registry.updateStartupStatus(peer.id, "ready");
    registry.updateBinding(other.id, { tmuxSession: peer.sessionName, tmuxPane: "%2" });
    db.prepare("UPDATE sessions SET resume_token = 'thread' WHERE id = ?").run(peer.id);
  }
  const observe = vi.fn(async () => ({ pid: 42, fingerprint: "42:original" }));
  const store = new ContextUsageStore(db, { stateDir: root, resolveCodexObservationHome: name =>
    codexObservationHomeForSession(db, name, { observe, readHome: async () => home }) });
  const monitor = new ContextMonitor(db, store);
  await monitor.pollOnce();
  if (process.platform === "linux") expect(openFiles(home).length).toBeGreaterThan(0);
  registry.updateStatus(session.id, status); observe.mockClear();
  for (let poll = 0; poll < 8; poll++) {
    vi.setSystemTime(Date.now() + 30_000);
    await monitor.pollOnce();
    expect((await store.readObservedCodexAndNormalize({ threadId: "thread", sessionName: session.sessionName })).totalInputTokens).toBe(30);
    expect(await store.readObservedCodexTranscriptPathForSession("thread", session.sessionName)).toBe(rollout);
    if (process.platform === "linux") {
      if (shared) expect(openFiles(home).length).toBeGreaterThan(0);
      else expect(openFiles(home)).toEqual([]);
    }
  }
  if (peer) {
    registry.updateStatus(peer.id, "exited");
    await monitor.pollOnce();
    if (process.platform === "linux") expect(openFiles(home)).toEqual([]);
  } else expect(observe).not.toHaveBeenCalled();
});
