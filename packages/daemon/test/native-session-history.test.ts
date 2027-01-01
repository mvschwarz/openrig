import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { findNativeRecord, nativeSessionsForNode } from "../src/domain/native-session-history.js";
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
  function start(nodeId: string, opts: { token?: string | null; type?: string; status?: string; rotatedFrom?: string; rotatedProcess?: string; name?: string } = {}): string {
    const s = registry.registerSession(nodeId, opts.name ?? `work-lead@walk`, "initial", null, { keptBoundName: true });
    const created = `2026-12-04 10:${String(at++).padStart(2, "0")}:00`;
    db.prepare("UPDATE sessions SET created_at = ?, resume_type = ?, resume_token = ?, resume_rotated_from = ?, resume_rotated_process = ? WHERE id = ?")
      .run(created, opts.token ? opts.type ?? "claude_id" : null, opts.token ?? null, opts.rotatedFrom ?? null, opts.rotatedProcess ?? null, s.id);
    if (opts.status) registry.updateStatus(s.id, opts.status);
    return s.id;
  }
  const page = (o: { limit?: number; cursor?: string } = {}) => nativeSessionsForNode(db, "node-1", { ...o, env: env(), homedir: home })!;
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
    registry.setContinuity(b1, "fresh"); registry.setRecap(b1, "consumed");

    const list = page().sessions;
    expect(list.map((e) => [e.id, e.continuity, e.recap, e.current])).toEqual([[b1, "fresh", "consumed", true], [a1, "fresh", "none", false]]);
    expect(list[1]!.startedAt).toBe("2026-12-04 10:00:00");
    // The entry's facts are its first launch's; the resume into it isn't lost.
    expect(list[1]!.launches).toEqual([
      { kind: "launch", sessionId: a1, startedAt: "2026-12-04 10:00:00", continuity: "fresh", recap: "none" },
      { kind: "launch", sessionId: a2, startedAt: "2026-12-04 10:01:00", continuity: "resumed", recap: "unknown" },
    ]);
    expect(JSON.stringify(list)).not.toMatch(/conv-a|conv-b/);
  });

  it("never folds rows of different runtimes, or rows with no native id", () => {
    const a = start("node-1", { token: "same-id", status: "superseded" });
    const b = start("node-1", { token: "same-id", type: "codex_id", status: "superseded" });
    const c = start("node-1", { token: null, status: "superseded" });
    const d = start("node-1", { token: null, status: "running" });
    expect(page().sessions.map((e) => e.id)).toEqual([d, c, b, a]);
  });

  it("lists an in-place restart, which keeps its row, among the starts of the session it restarted", () => {
    const a = start("node-1", { token: "conv-a", status: "superseded" });
    const b = start("node-1", { token: "conv-b", status: "running" });
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('rig-1', 'node-1', 'seat.restart_in_place_finished', ?, '2026-12-04 10:05:00')")
      .run(JSON.stringify({ type: "seat.restart_in_place_finished", runtime: "claude-code", outcome: "restarted" }));
    const [live, older] = page().sessions;
    expect(live!.launches).toEqual([
      expect.objectContaining({ kind: "launch", sessionId: b }),
      { kind: "restart_in_place", at: "2026-12-04 10:05:00", outcome: "restarted" },
    ]);
    expect(older!.launches).toEqual([expect.objectContaining({ kind: "launch", sessionId: a })]);
  });

  it("keeps one entry per native conversation: a rotation joins it, and so does a resume that comes back after another session", () => {
    const a = start("node-1", { token: "conv-a", status: "superseded" });
    const rotated = start("node-1", { token: "conv-a2", rotatedFrom: "conv-a", status: "superseded" });
    const b = start("node-1", { token: "conv-b", status: "superseded" });
    const again = start("node-1", { token: "conv-a2", status: "running" });
    const [current, earlier] = page().sessions;
    // The conversation started into most recently comes first; it's current, and its every start is listed.
    expect([current!.id, earlier!.id]).toEqual([a, b]);
    expect(current).toMatchObject({ current: true, endedAt: null, startedAt: "2026-12-04 10:00:00" });
    expect(current!.launches.map((l) => l.kind === "launch" && l.sessionId)).toEqual([a, rotated, again]);
    expect(earlier).toMatchObject({ current: false });
  });

  it("keeps a /clear after a resume as its own entry: a re-anchored rotation doesn't fold the new conversation into the launch's", () => {
    const a = start("node-1", { token: "conv-a", status: "superseded" });
    // A restore resumed conv-a on a new row; a /clear in that launched process then stored conv-b, re-anchored at conv-a
    // (session-registry.ts marks it with the hook's source).
    const cleared = start("node-1", { token: "conv-b", rotatedFrom: "conv-a",
      rotatedProcess: JSON.stringify({ pid: 7, startedAt: "Sun Dec  6 20:12:21 2026", by: "clear" }), status: "running" });
    claudeRecord("conv-a");
    const [current, earlier] = page().sessions;
    expect([current!.id, earlier!.id]).toEqual([cleared, a]);
    expect(current!.launches.map((l) => l.kind === "launch" && l.sessionId)).toEqual([cleared]);
    // A's entry is still listed on its own, and its record still reads as there.
    expect(earlier!.launches.map((l) => l.kind === "launch" && l.sessionId)).toEqual([a]);
    expect(earlier).toMatchObject({ readable: true });
    // A first-hook resume rotation (no `by`) still continues its conversation.
    const resumed = start("node-1", { token: "conv-a3", rotatedFrom: "conv-a",
      rotatedProcess: JSON.stringify({ pid: 8, startedAt: "Sun Dec  6 20:20:00 2026" }), status: "running" });
    expect(page().sessions.find((entry) => entry.id === a)!.launches.map((l) => l.kind === "launch" && l.sessionId)).toEqual([a, resumed]);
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

  it("leaves an end that wasn't recorded null, never the next session's start, and the live one open", () => {
    const a = start("node-1", { token: "conv-a", status: "superseded" });
    db.prepare("UPDATE sessions SET ended_at = NULL WHERE id = ?").run(a); // written before migration 210
    const b = start("node-1", { token: "conv-b", status: "superseded" });
    start("node-1", { token: "conv-c", status: "running" });
    const [live, recorded, older] = page().sessions;
    expect(older).toEqual(expect.objectContaining({ id: a, endedAt: null, current: false }));
    expect(Object.keys(older!)).not.toContain("endedAtDerived");
    expect(recorded).toEqual(expect.objectContaining({ id: b, endedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2} /) }));
    expect(live).toMatchObject({ endedAt: null, current: true });
  });

  it("reads an unrecorded start as unknown, and never lists another node's sessions", () => {
    const old = start("node-1", { token: "conv-a", status: "running" });
    start("node-2", { token: "thread-x", type: "codex_id", name: "work-qa@walk", status: "running" });
    expect(page().sessions).toEqual([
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

  it("reads a recap as seen_in_record once it shows as a user message in that session's own record, without saving it", () => {
    const header = "=== OpenRig: new session, with a recap of the earlier one ===";
    const dir = path.join(home, "projects", "-p");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "conv-seen.jsonl"), [
      JSON.stringify({ type: "user", message: { role: "user", content: "OpenRig session identity: work-lead@walk" } }),
      JSON.stringify({ type: "user", message: { role: "user", content: `${header}\nSeat: work-lead@walk` } }),
    ].join("\n") + "\n");
    // An assistant line that quotes the header is not the recap arriving.
    fs.writeFileSync(path.join(dir, "conv-quoted.jsonl"), JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: header }] } }) + "\n");
    fs.appendFileSync(path.join(dir, "conv-quoted.jsonl"), JSON.stringify({
      type: "user", message: { role: "user", content: [{ type: "tool_result", content: header }] },
    }) + "\n");
    const codexDir = path.join(home, "codex", "sessions", "2026", "12", "04");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, "rollout-2026-12-04T10-00-00-thread-seen.jsonl"), [
      JSON.stringify({ type: "session_meta", payload: { id: "thread-seen" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `${header}\nSeat: x` }] } }),
    ].join("\n") + "\n");
    const seen = start("node-1", { token: "conv-seen", status: "superseded" });
    registry.setRecap(seen, "unconfirmed");
    const quoted = start("node-1", { token: "conv-quoted", status: "superseded" });
    registry.setRecap(quoted, "unconfirmed");
    const codex = start("node-1", { token: "thread-seen", type: "codex_id", status: "running" });
    registry.setRecap(codex, "accepted");
    const recaps = Object.fromEntries(page().sessions.map((e) => [e.id, e.recap]));
    expect(recaps).toEqual({ [seen]: "seen_in_record", [quoted]: "unconfirmed", [codex]: "seen_in_record" });
    // The observation is the read's own word: each row keeps what its send saved.
    const saved = (id: string) => (db.prepare("SELECT recap FROM sessions WHERE id = ?").get(id) as { recap: string }).recap;
    expect([saved(seen), saved(quoted), saved(codex)]).toEqual(["unconfirmed", "unconfirmed", "accepted"]);
  });

  it("never writes while serving the list", () => {
    const header = "=== OpenRig: new session, with a recap of the earlier one ===";
    fs.mkdirSync(path.join(home, "projects", "-p"), { recursive: true });
    fs.writeFileSync(path.join(home, "projects", "-p", "conv-seen.jsonl"),
      JSON.stringify({ type: "user", message: { role: "user", content: `${header}\nSeat: work-lead@walk` } }) + "\n");
    registry.setRecap(start("node-1", { token: "conv-seen", status: "running" }), "unconfirmed");
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    expect(page().sessions[0]).toMatchObject({ recap: "seen_in_record", readable: true });
    expect(changes()).toBe(before);
  });

  it("looks for a Codex record only in the folders for its start date, and says unknown, not gone, when it isn't there", () => {
    const rollout = (date: string, token: string) => {
      const dir = path.join(home, "codex", "sessions", ...date.split("-"));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `rollout-${date}T10-00-00-${token}.jsonl`), "{}\n");
    };
    const readable = () => Object.fromEntries(page().sessions.map((e) => [e.id, e.readable]));
    // Rows start on 2026-12-04 (UTC); Codex names its folders by local date, so the day either side counts too.
    const sameDay = start("node-1", { token: "thread-same", type: "codex_id", status: "superseded" });
    const dayBefore = start("node-1", { token: "thread-before", type: "codex_id", status: "superseded" });
    const farAway = start("node-1", { token: "thread-far", type: "codex_id", status: "superseded" });
    const gone = start("node-1", { token: "thread-gone", type: "codex_id", status: "running" });
    expect(readable()).toEqual({ [sameDay]: false, [dayBefore]: false, [farAway]: false, [gone]: false }); // no sessions folder at all
    rollout("2026-12-04", "thread-same");
    rollout("2026-12-03", "thread-before");
    rollout("2026-10-01", "thread-far");
    expect(readable()).toEqual({ [sameDay]: true, [dayBefore]: true, [farAway]: null, [gone]: null });
  });

  it("says whether each record is still in the seat's runtime home, and unknown when that can't be told", () => {
    claudeRecord("conv-a");
    start("node-1", { token: "conv-a", status: "superseded" });
    start("node-1", { token: "conv-gone", status: "superseded" });
    start("node-1", { token: null, status: "superseded" });
    start("node-1", { token: "pi-file", type: "pi_session_file", status: "superseded" });
    // A pi record is the transcript file itself, so its presence is read from the recorded path.
    fs.writeFileSync(path.join(home, "pi-live.jsonl"), "{}\n");
    start("node-1", { token: path.join(home, "pi-live.jsonl"), type: "pi_session_file", status: "running" });
    expect(page().sessions.map((e) => [e.runtime, e.readable]))
      .toEqual([["pi", true], ["pi", false], [null, null], ["claude-code", false], ["claude-code", true]]);
  });

  it("reads a whitespace-only token as no native id: whether its record is there can't be told, never gone", () => {
    start("node-1", { token: "  ", status: "running" });
    expect(page().sessions.map((e) => e.readable)).toEqual([null]);
  });

  it("pages: ten newest first, then older ones by cursor, so nothing past ten disappears", () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(start("node-1", { token: `conv-${i}`, status: i === 11 ? "running" : "superseded" }));
    const first = page();
    expect(first.sessions.map((e) => e.id)).toEqual(ids.slice(2).reverse());
    expect(first.sessions[0]!.current).toBe(true);
    expect(first.nextCursor).toBe(ids[2]);
    const second = page({ cursor: first.nextCursor! });
    expect(second.sessions.map((e) => e.id)).toEqual([ids[1], ids[0]]);
    expect(second.nextCursor).toBeNull();
    expect(page({ limit: 5 }).sessions).toHaveLength(5);
    expect(page({ limit: 500 }).sessions).toHaveLength(12);
    expect(nativeSessionsForNode(db, "node-1", { cursor: "not-an-entry", env: env(), homedir: home })).toBeNull();
  });

  it("GET /api/rigs/:rigId/nodes/:logicalId/native-sessions serves the list by the node, and 404s an unknown node", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, "dev1-impl");
    const s = sessionRegistry.registerSession(node.id, "r01-dev1-impl");
    sessionRegistry.setContinuity(s.id, "fresh");
    const res = await app.request(`/api/rigs/${rig.id}/nodes/dev1-impl/native-sessions`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ nodeId: node.id, sessions: [expect.objectContaining({ id: s.id, continuity: "fresh", current: true })], nextCursor: null });
    expect((await app.request(`/api/rigs/${rig.id}/nodes/nobody/native-sessions`)).status).toBe(404);
    const bad = await app.request(`/api/rigs/${rig.id}/nodes/dev1-impl/native-sessions?cursor=nope`);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "invalid_cursor" });
    expect((await app.request(`/api/rigs/${rig.id}/nodes/dev1-impl/native-sessions?limit=0`)).status).toBe(400);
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

    it("bounds an earlier session's suffix with untilBytes, and leaves the unbounded answer as it was", async () => {
      const first = `{"sessionId":"conv-u","type":"user","message":{"role":"user","content":"first"}}\n`;
      const second = `{"sessionId":"conv-u","type":"user","message":{"role":"user","content":"second"}}\n`;
      fs.mkdirSync(path.join(home, "projects", "-p"), { recursive: true });
      fs.writeFileSync(path.join(home, "projects", "-p", "conv-u.jsonl"), first + second);
      const { row, get } = seat();
      const u = row("conv-u", "superseded");
      row("conv-b", "running");
      const bounded = await get(u, `&sinceBytes=0&untilBytes=${Buffer.byteLength(first)}`);
      expect(bounded.status).toBe(200);
      expect(await bounded.json()).toMatchObject({ session: u, suffix: first, truncated: false, untilBytes: Buffer.byteLength(first) });
      const plain = await (await get(u, "&sinceBytes=0")).json() as Record<string, unknown>;
      expect(plain).toMatchObject({ suffix: first + second, truncated: false });
      expect(plain).not.toHaveProperty("untilBytes");
      const refused = await get(u, "&sinceBytes=4&untilBytes=2");
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "invalid_until_bytes" });
    });

    it("leaves an earlier session's omitted line types out as same-offset markers", async () => {
      const said = `{"sessionId":"conv-o","type":"user","message":{"role":"user","content":"said"}}\n`;
      const snap = `{"type":"file-history-snapshot","messageId":"m1","snapshot":{"files":"${"x".repeat(300)}"}}\n`;
      fs.mkdirSync(path.join(home, "projects", "-p"), { recursive: true });
      fs.writeFileSync(path.join(home, "projects", "-p", "conv-o.jsonl"), said + snap + said);
      const { row, get } = seat();
      const o = row("conv-o", "superseded");
      row("conv-b", "running");
      const body = await (await get(o, "&sinceBytes=0&omit=file-history-snapshot")).json() as { suffix: string; omit: string[] };
      expect(body.omit).toEqual(["file-history-snapshot"]);
      const [first, marker, last] = body.suffix.split("\n");
      expect(first + "\n").toBe(said);
      expect(JSON.parse(marker)).toEqual({ type: "openrig.omitted", omittedType: "file-history-snapshot", bytes: Buffer.byteLength(snap) - 1 });
      expect(last + "\n").toBe(said);
      expect((await get(o, "&omit=file-history-snapshot")).status).toBe(400);   // omit needs sinceBytes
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

describe("findNativeRecord: a Codex walk", () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-walk-")); });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true }); });
  const day = () => path.join(home, "sessions", "2026", "12", "06");

  it("reads absent only when the whole sessions folder was walked, or isn't there at all", () => {
    expect(findNativeRecord(home, "codex", "thread-1")).toBe("absent");
    fs.mkdirSync(day(), { recursive: true });
    expect(findNativeRecord(home, "codex", "thread-1")).toBe("absent");
    fs.writeFileSync(path.join(day(), "rollout-2026-12-06T00-00-00-thread-1.jsonl"), "{}\n");
    expect(findNativeRecord(home, "codex", "thread-1")).toBe(path.join(day(), "rollout-2026-12-06T00-00-00-thread-1.jsonl"));
  });

  it("by start date, a folder named like the rollout isn't taken for it: the file in the next day's folder is found", () => {
    const masked = path.join(home, "sessions", "2026", "12", "06", "rollout-2026-12-06T00-00-00-thread-2.jsonl");
    fs.mkdirSync(masked, { recursive: true });
    const real = path.join(home, "sessions", "2026", "12", "05", "rollout-2026-12-05T23-00-00-thread-2.jsonl");
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, "{}\n");
    expect(findNativeRecord(home, "codex", "thread-2", { startedAt: "2026-12-06 00:30:00" })).toBe(real);
  });

  it("reads unknown when a folder inside sessions goes away during the walk, so later folders went unexamined", () => {
    fs.mkdirSync(day(), { recursive: true });
    const readdir = fs.readdirSync;
    vi.spyOn(fs, "readdirSync").mockImplementation(((dir: fs.PathLike, opts?: unknown) => {
      if (String(dir) === path.join(home, "sessions", "2026")) throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      return (readdir as (d: fs.PathLike, o?: unknown) => unknown)(dir, opts);
    }) as typeof fs.readdirSync);
    expect(findNativeRecord(home, "codex", "thread-1")).toBe("unknown");
  });
});
