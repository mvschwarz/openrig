// The kernel Operator's bounded recovery default. When the Operator's agent is positively recorded as exited, its
// continuing service comes back by itself through the existing keep_alive supervisor (#2940, #888): bounded attempts with
// backoff, never a fresh conversation. Scope is a declaration, not a name: the kit's Operator agent spec declares
// keep_alive; other seats keep today's opt-in. When the attempts run out, or the original can't resume, the person gets one
// actionable Needs-you item, which closes itself when the incident ends.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { parseAgentSpec, normalizeAgentSpec } from "../src/domain/agent-manifest.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { refreshDeclaredKeepAlive } from "../src/domain/keep-alive-supervisor.js";
import { keepAliveExhaustedNoticeId, reportKeepAliveExhausted, settleKeepAliveExhausted } from "../src/domain/keep-alive-exhausted-notice.js";
import { createFullTestDb } from "./helpers/test-app.js";

const KERNEL = join(import.meta.dirname, "..", "specs", "rigs", "launch", "kernel");
const agentSpec = (path: string) => normalizeAgentSpec(parseAgentSpec(readFileSync(join(KERNEL, "agents", path, "agent.yaml"), "utf8")));

describe("the kit declares the Operator's continuing service", () => {
  it("the Operator agent spec declares keep_alive; the Advisor and the queue worker keep today's opt-in", () => {
    const operator = agentSpec("operator/agent");
    expect(operator.defaults?.lifecycle?.keepAlive).toBe(true);
    for (const profile of Object.values(operator.profiles)) expect(profile.lifecycle?.keepAlive).not.toBe(false);
    expect(agentSpec("advisor/lead").defaults?.lifecycle?.keepAlive).toBeUndefined();
    expect(agentSpec("queue/worker").defaults?.lifecycle?.keepAlive).toBeUndefined();
  });

  it.each(["rig.yaml", "rig-claude-only.yaml", "rig-codex-only.yaml"])("%s wires its Operator to that spec without turning it off", (file) => {
    const spec = RigSpecCodec.parse(readFileSync(join(KERNEL, file), "utf8")) as { pods: Array<{ id: string; members: Array<Record<string, unknown>> }> };
    const operator = spec.pods.find((pod) => pod.id === "operator")!.members.find((member) => member.id === "agent")!;
    expect(operator["agent_ref"]).toBe("local:agents/operator/agent");
    expect(operator["keep_alive"]).toBeUndefined();
  });
});

describe("a seat's keep_alive follows its spec at daemon start (refreshDeclaredKeepAlive)", () => {
  let db: Database.Database;
  afterEach(() => db.close());

  it("sets each seat to what its spec declares now, and leaves a seat whose spec can't be resolved as it was", async () => {
    db = createFullTestDb();
    const repo = new RigRepository(db);
    const rig = repo.createRig("kernel");
    const operator = repo.addNode(rig.id, "operator.agent", { runtime: "codex" });
    const advisor = repo.addNode(rig.id, "advisor.lead", { runtime: "claude-code" });
    const unread = repo.addNode(rig.id, "queue.worker", { runtime: "codex" });
    db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run(unread.id);
    db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run(advisor.id);
    const declared = vi.fn(async (_rigId: string, nodeId: string) => nodeId === operator.id ? true : nodeId === advisor.id ? false : null);
    const changed = await refreshDeclaredKeepAlive({ db, rigRepo: repo, declared });
    const value = (id: string) => (db.prepare("SELECT keep_alive FROM nodes WHERE id = ?").get(id) as { keep_alive: number }).keep_alive;
    expect(value(operator.id)).toBe(1);
    expect(value(advisor.id)).toBe(0);
    expect(value(unread.id)).toBe(1);
    expect(changed).toEqual(expect.arrayContaining([{ nodeId: operator.id, keepAlive: true }, { nodeId: advisor.id, keepAlive: false }]));
    expect(changed).toHaveLength(2);
  });

  it("leaves an archived rig's seats alone", async () => {
    db = createFullTestDb();
    const repo = new RigRepository(db);
    const rig = repo.createRig("old");
    repo.addNode(rig.id, "operator.agent", { runtime: "codex" });
    db.prepare("UPDATE rigs SET archived_at = datetime('now') WHERE id = ?").run(rig.id);
    const declared = vi.fn(async () => true);
    expect(await refreshDeclaredKeepAlive({ db, rigRepo: repo, declared })).toEqual([]);
    expect(declared).not.toHaveBeenCalled();
  });
});

describe("the person's Needs-you item when recovery runs out", () => {
  let db: Database.Database;
  let nodeId: string;
  let rigId: string;
  beforeEach(() => {
    db = createFullTestDb();
    const repo = new RigRepository(db);
    const rig = repo.createRig("kernel");
    const node = repo.addNode(rig.id, "operator.agent", { runtime: "codex" });
    const sessions = new SessionRegistry(db);
    sessions.registerSession(node.id, "operator-agent@kernel");
    nodeId = node.id; rigId = rig.id;
  });
  afterEach(() => db.close());

  const fakeQueue = () => {
    const rows = new Map<string, Record<string, unknown>>();
    return {
      rows,
      getById: vi.fn((id: string) => rows.get(id) ? { qitemId: id, state: rows.get(id)!["state"] ?? "pending" } as never : null),
      acceptsDestination: vi.fn(() => true),
      create: vi.fn(async (row: Record<string, unknown>) => { rows.set(row["qitemId"] as string, { ...row, state: "pending" }); return row as never; }),
      update: vi.fn((input: Record<string, unknown>) => { rows.set(input["qitemId"] as string, { ...rows.get(input["qitemId"] as string), ...input }); return {} as never; }),
    };
  };
  const incident = () => ({ nodeId, rigId, logicalId: "operator.agent", incidentId: "incident-1", attempts: 2, lastError: "the resume failed: no conversation to resume" });

  it("one row to the registered person: stopped / recovery failed, the seat, what was tried, where its steps are, and no retry promised", async () => {
    const queue = fakeQueue();
    const id = await reportKeepAliveExhausted(db, queue as never, incident(), { person: () => "mike@external" });
    expect(id).toBe(keepAliveExhaustedNoticeId(nodeId, "incident-1"));
    expect(queue.create).toHaveBeenCalledOnce();
    const row = queue.create.mock.calls[0]![0] as Record<string, unknown>;
    expect(row).toMatchObject({ destinationSession: "mike@external", wakeTrigger: "openrig" });
    expect(row["summary"]).toBe("operator-agent@kernel: stopped / recovery failed");
    const body = row["body"] as string;
    expect(body).toContain("2 attempts");
    expect(body).toContain("the resume failed: no conversation to resume");
    expect(body).toContain("rig seat status operator-agent@kernel");
    expect(body).toContain("won't try again on its own");
    expect(body).toContain("never starts it on a fresh conversation");
    // The incident ends (and the item with it) only while the seat is still supervised; otherwise the person closes it.
    expect(body).toContain("If you remove the seat, archive its rig or turn its keep_alive off instead, close this item yourself.");
    expect(body).not.toMatch(/still reading|still working/i);
    // A later tick, or a restart, finds it: one item per incident.
    expect(await reportKeepAliveExhausted(db, queue as never, incident(), { person: () => "mike@external" })).toBe(id);
    expect(queue.create).toHaveBeenCalledOnce();
  });

  it("with no registered person, nothing is sent to an agent: it waits, and is created once a person is registered", async () => {
    const queue = fakeQueue();
    const none = () => { throw new Error("no registered human"); };
    expect(await reportKeepAliveExhausted(db, queue as never, incident(), { person: none })).toBeNull();
    expect(queue.create).not.toHaveBeenCalled();
    expect(await reportKeepAliveExhausted(db, queue as never, incident(), { person: () => "mike@external" })).not.toBeNull();
    expect(queue.create).toHaveBeenCalledOnce();
  });

  it("closes itself when the incident ends, and only that incident's item", async () => {
    const queue = fakeQueue();
    const id = (await reportKeepAliveExhausted(db, queue as never, incident(), { person: () => "mike@external" }))!;
    settleKeepAliveExhausted(queue as never, nodeId, "another-incident");
    expect(queue.update).not.toHaveBeenCalled();
    settleKeepAliveExhausted(queue as never, nodeId, "incident-1");
    expect(queue.update).toHaveBeenCalledWith(expect.objectContaining({ qitemId: id, state: "done", closureReason: "no-follow-on" }));
  });
});
