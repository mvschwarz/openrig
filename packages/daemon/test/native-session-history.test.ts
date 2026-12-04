import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { nativeSessionsForNode } from "../src/domain/native-session-history.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

// A seat's earlier native sessions, by its node, with what started each (migration 210).
describe("native session history", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let home: string;
  let at = 0;
  const env = (): NodeJS.ProcessEnv => ({ CLAUDE_CONFIG_DIR: home, CODEX_HOME: path.join(home, "codex") });

  beforeEach(() => {
    db = createFullTestDb();
    registry = new SessionRegistry(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'walk')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES ('node-1', 'rig-1', 'work.lead', 'worker', 'claude-code')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES ('node-2', 'rig-1', 'work.qa', 'qa', 'codex')").run();
    home = fs.mkdtempSync(path.join(os.tmpdir(), "native-sessions-"));
    at = 0;
  });
  afterEach(() => { db.close(); fs.rmSync(home, { recursive: true, force: true }); });

  /** A session row started at a distinct, increasing time, with its native id (if any) and status. */
  function start(nodeId: string, opts: { token?: string | null; type?: string; status?: string; rotatedFrom?: string; name?: string } = {}): string {
    const s = registry.registerSession(nodeId, opts.name ?? `work-lead@walk`, "initial", null, { keptBoundName: true });
    const created = `2026-12-04 10:${String(at++).padStart(2, "0")}:00`;
    db.prepare("UPDATE sessions SET created_at = ?, resume_type = ?, resume_token = ?, resume_rotated_from = ? WHERE id = ?")
      .run(created, opts.token ? opts.type ?? "claude_id" : null, opts.token ?? null, opts.rotatedFrom ?? null, s.id);
    if (opts.status) registry.updateStatus(s.id, opts.status);
    return s.id;
  }
  const claudeRecord = (token: string) => {
    fs.mkdirSync(path.join(home, "projects", "-home-lane-project"), { recursive: true });
    fs.writeFileSync(path.join(home, "projects", "-home-lane-project", `${token}.jsonl`), "{}\n");
  };

  it("folds launches that kept one native conversation, newest first, named by the earliest row, never by token", () => {
    const a1 = start("node-1", { token: "conv-a", status: "superseded" });
    registry.setContinuity(a1, "fresh"); registry.setRecap(a1, "none");
    const a2 = start("node-1", { token: "conv-a", status: "superseded" });
    registry.setContinuity(a2, "resumed");
    const b1 = start("node-1", { token: "conv-b", status: "running" });
    registry.setContinuity(b1, "fresh"); registry.setRecap(b1, "delivered");

    const list = nativeSessionsForNode(db, "node-1", { env: env(), homedir: home });
    expect(list.map((e) => [e.id, e.continuity, e.recap, e.current])).toEqual([[b1, "fresh", "delivered", true], [a1, "fresh", "none", false]]);
    expect(list[1]!.startedAt).toBe("2026-12-04 10:00:00");
    expect(JSON.stringify(list)).not.toMatch(/conv-a|conv-b/);
  });

  it("joins a Claude rotation that recorded where it came from, and keeps a native id that comes back later as a new entry", () => {
    const a = start("node-1", { token: "conv-a", status: "superseded" });
    start("node-1", { token: "conv-a2", rotatedFrom: "conv-a", status: "superseded" });
    const b = start("node-1", { token: "conv-b", status: "superseded" });
    const again = start("node-1", { token: "conv-a2", status: "running" });
    expect(nativeSessionsForNode(db, "node-1", { env: env(), homedir: home }).map((e) => e.id)).toEqual([again, b, a]);
  });

  it("stamps ended_at once when a row is superseded or exited, by any writer, and not when it's only detached", () => {
    const a = start("node-1", { token: "conv-a" });
    registry.markDetached(a);
    expect((db.prepare("SELECT ended_at FROM sessions WHERE id = ?").get(a) as { ended_at: string | null }).ended_at).toBeNull();
    db.prepare("UPDATE sessions SET status = 'superseded' WHERE id = ?").run(a); // a path's own SQL, as handover and restore do
    const first = (db.prepare("SELECT ended_at FROM sessions WHERE id = ?").get(a) as { ended_at: string | null }).ended_at;
    expect(first).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    registry.updateStatus(a, "exited");
    expect((db.prepare("SELECT ended_at FROM sessions WHERE id = ?").get(a) as { ended_at: string }).ended_at).toBe(first);
  });

  it("dates an older ended row by the next session's start, marked derived, and leaves the live one open", () => {
    const a = start("node-1", { token: "conv-a", status: "superseded" });
    db.prepare("UPDATE sessions SET ended_at = NULL WHERE id = ?").run(a); // written before migration 210
    start("node-1", { token: "conv-b", status: "running" });
    const [live, older] = nativeSessionsForNode(db, "node-1", { env: env(), homedir: home });
    expect(older).toMatchObject({ endedAt: "2026-12-04 10:01:00", endedAtDerived: true, current: false });
    expect(live).toMatchObject({ endedAt: null, current: true });
    expect(live!.endedAtDerived).toBeUndefined();
  });

  it("reads an unrecorded start as unknown, and never lists another node's sessions", () => {
    const old = start("node-1", { token: "conv-a", status: "running" });
    start("node-2", { token: "thread-x", type: "codex_id", name: "work-qa@walk", status: "running" });
    expect(nativeSessionsForNode(db, "node-1", { env: env(), homedir: home })).toEqual([
      expect.objectContaining({ id: old, continuity: null, recap: "unknown", runtime: "claude-code" }),
    ]);
  });

  it("records an adopted process as adopted, and leaves a handover successor to its own path", () => {
    const adopted = registry.registerClaimedSession("node-1", "adopted-lead");
    const successor = registry.registerClaimedSession("node-1", "successor-lead", "handover");
    const row = (id: string) => (db.prepare("SELECT continuity FROM sessions WHERE id = ?").get(id) as { continuity: string | null }).continuity;
    expect(row(adopted.id)).toBe("adopted");
    expect(row(successor.id)).toBeNull();
  });

  it("says whether each record is still in the seat's runtime home, and unknown when that can't be told", () => {
    claudeRecord("conv-a");
    start("node-1", { token: "conv-a", status: "superseded" });
    start("node-1", { token: "conv-gone", status: "superseded" });
    start("node-1", { token: null, status: "superseded" });
    start("node-1", { token: "pi-file", type: "pi_session_file", status: "running" });
    expect(nativeSessionsForNode(db, "node-1", { env: env(), homedir: home }).map((e) => [e.runtime, e.readable]))
      .toEqual([["pi", null], [null, null], ["claude-code", false], ["claude-code", true]]);
  });

  it("is bounded to the ten newest", () => {
    for (let i = 0; i < 12; i++) start("node-1", { token: `conv-${i}`, status: i === 11 ? "running" : "superseded" });
    const list = nativeSessionsForNode(db, "node-1", { env: env(), homedir: home });
    expect(list).toHaveLength(10);
    expect(list[0]!.current).toBe(true);
  });

  it("GET /api/rigs/:rigId/nodes/:logicalId/native-sessions serves the list by the node, and 404s an unknown node", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, "dev1-impl");
    const s = sessionRegistry.registerSession(node.id, "r01-dev1-impl");
    sessionRegistry.setContinuity(s.id, "fresh");
    const res = await app.request(`/api/rigs/${rig.id}/nodes/dev1-impl/native-sessions`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ nodeId: node.id, sessions: [expect.objectContaining({ id: s.id, continuity: "fresh", current: true })] });
    expect((await app.request(`/api/rigs/${rig.id}/nodes/nobody/native-sessions`)).status).toBe(404);
  });

  describe("GET /api/sessions/:sessionName/generation-record-session", () => {
    let saved: { claude?: string; codex?: string };
    beforeEach(() => { saved = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME }; process.env.CLAUDE_CONFIG_DIR = home; process.env.CODEX_HOME = path.join(home, "codex"); });
    afterEach(() => {
      if (saved.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.claude;
      if (saved.codex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved.codex;
    });
    function seat() {
      const t = createTestApp(db);
      const rig = t.rigRepo.createRig("r01");
      const node = t.rigRepo.addNode(rig.id, "dev1-impl");
      const row = (token: string | null, status: string, type = "claude_id") => {
        const s = t.sessionRegistry.registerSession(node.id, "r01-dev1-impl");
        db.prepare("UPDATE sessions SET created_at = ?, resume_type = ?, resume_token = ? WHERE id = ?").run(`2026-12-04 11:${String(at++).padStart(2, "0")}:00`, token ? type : null, token, s.id);
        t.sessionRegistry.updateStatus(s.id, status);
        return s.id;
      };
      const get = (session: string, extra = "") => t.app.request(`/api/sessions/r01-dev1-impl/generation-record-session?nodeId=${node.id}&session=${session}${extra}`);
      return { ...t, node, row, get };
    }

    it("serves an earlier Claude session's raw record by its entry id, and refuses a later row's id or another node's", async () => {
      const lines = `{"sessionId":"conv-a","type":"user","message":{"role":"user","content":"earlier question"}}\n`;
      fs.mkdirSync(path.join(home, "projects", "-p"), { recursive: true });
      fs.writeFileSync(path.join(home, "projects", "-p", "conv-a.jsonl"), lines);
      const { row, get } = seat();
      const a1 = row("conv-a", "superseded");
      const a2 = row("conv-a", "superseded");
      row("conv-b", "running");
      const head = await get(a1);
      expect(head.status).toBe(200);
      expect(await head.json()).toMatchObject({ sessionId: "conv-a", runtime: "claude-code", totalBytes: Buffer.byteLength(lines), session: a1 });
      const body = await (await get(a1, "&sinceBytes=0")).json() as { suffix: string; truncated: boolean };
      expect(body).toMatchObject({ suffix: lines, truncated: false });
      expect((await get(a2)).status).toBe(409); // a later row of the same native session is not an entry id
      expect(await (await get("not-a-session")).json()).toMatchObject({ error: "session_not_for_node" });
    });

    it("says a gone record is gone, and refuses a file that names another conversation", async () => {
      fs.mkdirSync(path.join(home, "projects", "-p"), { recursive: true });
      fs.writeFileSync(path.join(home, "projects", "-p", "conv-x.jsonl"), `{"sessionId":"someone-else"}\n`);
      const { row, get } = seat();
      const gone = row("conv-gone", "superseded");
      const wrong = row("conv-x", "superseded");
      row("conv-b", "running");
      const g = await get(gone);
      expect(g.status).toBe(404);
      expect(await g.json()).toMatchObject({ error: "record_gone" });
      expect(await (await get(wrong)).json()).toMatchObject({ error: "record_identity_mismatch" });
    });

    it("finds an earlier Codex session's rollout by its thread id in the seat's Codex home", async () => {
      const dir = path.join(home, "codex", "sessions", "2026", "12", "04");
      fs.mkdirSync(dir, { recursive: true });
      const first = `{"type":"session_meta","payload":{"id":"thread-1"}}\n`;
      fs.writeFileSync(path.join(dir, "rollout-2026-12-04T10-00-00-thread-1.jsonl"), first);
      const { row, get } = seat();
      const t1 = row("thread-1", "superseded", "codex_id");
      row("thread-2", "running", "codex_id");
      const res = await get(t1, "&sinceBytes=0");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ sessionId: "thread-1", runtime: "codex", suffix: first });
    });
  });
});
