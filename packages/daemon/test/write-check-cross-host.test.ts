// The optional write check (queue.write_check) across two daemons: each configured daemon checks before its own effect,
// forward or stage (source-only, destination-only and both), a destination's refusal comes back unchanged with
// `refusedBy`, both daemons' fail-open advisories reach the answer, and a forward carries the run marker's host and depth
// with its token always stripped (forwardQueueWrite for a create and a handoff successor, sendToRemoteSeat,
// broadcastToRemoteHost, and the Mission Control forward).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { transportRoutes } from "../src/routes/transport.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { MISSION_CONTROL_VERBS } from "../src/domain/mission-control/mission-control-action-log.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import { WRITE_CHECK_RUN_HEADER, endWriteCheckRun, startWriteCheckRun, type WriteCheckRunner, type WriteCheckVerdict } from "../src/domain/write-check.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const CHECKER = '["/usr/local/bin/example-write-check"]';
const ALPHA = "alpha@example-rig";
const BETA = "beta@example-rig";
const GAMMA = "gamma@example-rig";

interface Input { op: string; host: string; nested: null | { by: string; depth: number }; fields: Record<string, unknown>; forwardedFrom: unknown }
interface Node {
  id: string; db: Database.Database; repo: QueueRepository; app: Hono; calls: Input[];
  received: Array<{ path: string; headers: Record<string, string> }>;
  setting: { value: string }; decide: { fn: (input: Input) => WriteCheckVerdict };
}

const nodes: Record<string, Node> = {};

function fakeTransport(): SessionTransport {
  return {
    resolveSessions: async ({ session }: { session: string }) => ({ ok: true, sessions: [{ sessionName: session }] }),
    send: async (session: string) => ({ ok: true, sessionName: session, sent: true, verified: false }),
    broadcast: async (target: { sessions?: string[] }) => ({ sent: target.sessions?.length ?? 0, total: target.sessions?.length ?? 0, failed: 0,
      results: (target.sessions ?? []).map((sessionName) => ({ sessionName, ok: true })) }),
  } as unknown as SessionTransport;
}

function makeNode(id: string): Node {
  const db = createAllMigrationsTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  const node = { id, db, repo, calls: [] as Input[], received: [] as Node["received"], setting: { value: "" },
    decide: { fn: (() => ({ verdict: "allow" })) as (input: Input) => WriteCheckVerdict } } as Node;
  const runner: WriteCheckRunner = async (_argv, json, opts) => {
    const input = JSON.parse(json) as Input;
    node.calls.push(input);
    const verdict = node.decide.fn(input);
    opts.onExit?.();
    return { verdict, exitCode: null, signal: null, ms: 1 };
  };
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const target = nodes[u.hostname.replace(/\.test$/, "")]!;
    target.received.push({ path: u.pathname, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    setSelfHostId(target.id);
    try { return await target.app.request(`${u.pathname}${u.search}`, init); } finally { setSelfHostId(id); }
  }) as typeof fetch;
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("db", db);
    set("eventBus", bus);
    set("queueRepo", repo);
    set("sessionTransport", fakeTransport());
    set("settingsStore", { resolveOne: (key: string) => ({ value: key === "queue.write_check" ? node.setting.value : "" }) });
    set("writeCheckRunner", runner);
    set("hostRegistryLoader", () => ({ ok: true, registry: { hosts: Object.keys(nodes).filter((other) => other !== id)
      .map((other) => ({ id: other, transport: "http", url: `http://${other}.test` })) } }));
    set("hostBindingsLoader", () => ({ version: 1, bindings: {} }));
    set("remoteFetchImpl", fetchImpl);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  app.route("/api/transport", transportRoutes());
  app.route("/api/mission-control", missionControlRoutes());
  node.app = app;
  return node;
}

async function call(node: Node, url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  setSelfHostId(node.id);
  try {
    return await node.app.request(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  } finally { setSelfHostId(null); }
}

let source: Node;
let dest: Node;
beforeEach(() => {
  source = makeNode("host-a");
  dest = makeNode("host-b");
  nodes["host-a"] = source;
  nodes["host-b"] = dest;
});
afterEach(async () => {
  setSelfHostId(null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (const key of Object.keys(nodes)) { nodes[key]!.db.close(); delete nodes[key]; }
});

type Op = { name: string; run: () => Promise<Response>; sourceOp: string; destOp: string };
async function sourceRow() {
  return source.repo.create({ sourceSession: ALPHA, destinationSession: BETA, body: "the work", nudge: false } as never);
}
const OPS: Op[] = [
  { name: "create forward", sourceOp: "queue.create", destOp: "queue.create",
    run: () => call(source, "/api/queue/create", { destinationSession: GAMMA, body: "forwarded work", hostId: "host-b", nudge: false }, { "X-OpenRig-Session": ALPHA }) },
  { name: "handoff successor", sourceOp: "queue.handoff", destOp: "queue.create",
    run: async () => { const row = await sourceRow(); return call(source, `/api/queue/${row.qitemId}/handoff`, { toSession: GAMMA, hostId: "host-b", nudge: false }, { "X-OpenRig-Session": BETA }); } },
  { name: "send host", sourceOp: "transport.send", destOp: "transport.send",
    run: () => call(source, "/api/transport/send", { session: GAMMA, text: "hello there", host: "host-b" }, { "X-OpenRig-Session": ALPHA }) },
  { name: "broadcast host", sourceOp: "transport.broadcast", destOp: "transport.broadcast",
    run: () => call(source, "/api/transport/broadcast", { sessions: [GAMMA], text: "hello all", host: "host-b", envelopeSender: ALPHA }, { "X-OpenRig-Session": ALPHA }) },
];
const refuse = (reason: string) => (): WriteCheckVerdict => ({ verdict: "refuse", reason });

describe("each configured daemon checks its own effect (test 6, test 14)", () => {
  it.each(OPS)("$name: source only — the source refuses, nothing reaches the destination", async (op) => {
    source.setting.value = CHECKER;
    source.decide.fn = refuse("source policy");
    const res = await op.run();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "write_check_refused", refusedBy: "host-a", op: op.sourceOp });
    expect(dest.received).toEqual([]);
    expect(dest.calls).toEqual([]);
  });

  it.each(OPS)("$name: destination only — the destination refuses, and its refusal comes back with refusedBy", async (op) => {
    dest.setting.value = CHECKER;
    dest.decide.fn = refuse("destination policy");
    const res = await op.run();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "write_check_refused", refusedBy: "host-b", op: op.destOp, reason: "destination policy" });
    expect(source.calls).toEqual([]);
    expect(dest.calls.map((c) => c.op)).toEqual([op.destOp]);
  });

  it.each(OPS)("$name: both — the source allows, then the destination refuses", async (op) => {
    source.setting.value = CHECKER;
    dest.setting.value = CHECKER;
    dest.decide.fn = refuse("destination policy");
    const res = await op.run();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ refusedBy: "host-b" });
    expect(source.calls.map((c) => c.op)).toEqual([op.sourceOp]);
    expect(dest.calls.map((c) => c.op)).toEqual([op.destOp]);
  });

  it.each(OPS)("$name: both fail open — both advisories reach the answer, each naming its host", async (op) => {
    source.setting.value = CHECKER;
    dest.setting.value = CHECKER;
    source.decide.fn = () => ({ verdict: "fail-open", message: "exited 3: source down" });
    dest.decide.fn = () => ({ verdict: "fail-open", message: "exited 4: destination down" });
    const res = await op.run();
    expect(res.status).toBeLessThan(300);
    const advisories = ((await res.json()) as { advisories?: Array<{ message: string }> }).advisories ?? [];
    expect(advisories.map((a) => a.message)).toEqual(expect.arrayContaining([
      "write check failed open on host-a: exited 3: source down",
      "write check failed open on host-b: exited 4: destination down",
    ]));
  });

  it.each(OPS)("$name: the destination's checker sees forwardedFrom naming the forwarding host; the source's sees null (design 7)", async (op) => {
    source.setting.value = CHECKER;
    dest.setting.value = CHECKER;
    const res = await op.run();
    expect(res.status).toBeLessThan(300);
    expect(source.calls.map((c) => c.forwardedFrom)).toEqual([null]);
    expect(dest.calls.map((c) => c.forwardedFrom)).toEqual(["host-a"]);
  });

  it("a handoff whose successor the destination refused leaves the source open", async () => {
    dest.setting.value = CHECKER;
    dest.decide.fn = refuse("no");
    const row = await sourceRow();
    expect((await call(source, `/api/queue/${row.qitemId}/handoff`, { toSession: GAMMA, hostId: "host-b", nudge: false }, { "X-OpenRig-Session": BETA })).status).toBe(409);
    expect(source.repo.getById(row.qitemId)!.state).toBe("pending");
  });
});

describe("a cross-host handoff's snapshot (test 11)", () => {
  it("a change to the source during the check is refused before forwarding: nothing reaches the destination", async () => {
    source.setting.value = CHECKER;
    const row = await sourceRow();
    source.decide.fn = () => { source.repo.update({ qitemId: row.qitemId, actorSession: GAMMA, transitionNote: "meanwhile" }); return { verdict: "allow" }; };
    const res = await call(source, `/api/queue/${row.qitemId}/handoff`, { toSession: GAMMA, hostId: "host-b", nudge: false }, { "X-OpenRig-Session": BETA });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_state_changed" });
    expect(dest.received).toEqual([]);
    expect(source.repo.getById(row.qitemId)!.state).toBe("pending");
  });

  it("a changed effective value during the check is refused before forwarding (11d): nothing reaches the destination", async () => {
    source.setting.value = CHECKER;
    const row = await sourceRow();
    // The handoff names no body, so the successor's body is the row's: a change to it with no transition changes what was checked.
    source.decide.fn = () => { source.db.prepare("UPDATE queue_items SET body = ? WHERE qitem_id = ?").run("rewritten meanwhile", row.qitemId); return { verdict: "allow" }; };
    const res = await call(source, `/api/queue/${row.qitemId}/handoff`, { toSession: GAMMA, hostId: "host-b", nudge: false }, { "X-OpenRig-Session": BETA });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_state_changed", changedDuringWriteCheck: "the values checked changed" });
    expect(dest.received).toEqual([]);
    expect(source.repo.getById(row.qitemId)!.state).toBe("pending");
  });

  it("a custody change during the check is refused before forwarding (11c): nothing reaches the destination", async () => {
    source.setting.value = CHECKER;
    const row = await sourceRow();
    source.decide.fn = () => { source.db.prepare("UPDATE queue_items SET destination_session = ? WHERE qitem_id = ?").run(GAMMA, row.qitemId); return { verdict: "allow" }; };
    const res = await call(source, `/api/queue/${row.qitemId}/handoff`, { toSession: GAMMA, hostId: "host-b", nudge: false }, { "X-OpenRig-Session": BETA });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_state_changed" });
    expect(dest.received).toEqual([]);
  });

  it("a changed effective value while the successor is forwarded is refused before the local close (11d): the source stays open", async () => {
    source.setting.value = CHECKER;
    dest.setting.value = CHECKER;
    const row = await sourceRow();
    dest.decide.fn = () => { source.db.prepare("UPDATE queue_items SET body = ? WHERE qitem_id = ?").run("rewritten during the forward", row.qitemId); return { verdict: "allow" }; };
    const res = await call(source, `/api/queue/${row.qitemId}/handoff`, { toSession: GAMMA, hostId: "host-b", nudge: false }, { "X-OpenRig-Session": BETA });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_state_changed", outcome: "partial", changedDuringWriteCheck: "the values checked changed" });
    expect(source.repo.getById(row.qitemId)!.state).toBe("pending");
  });

  it("a change to the source while the successor is forwarded is refused before the local close: the source stays open", async () => {
    source.setting.value = CHECKER;
    const row = await sourceRow();
    // The destination's check runs while the forward is out: the source changes then.
    dest.setting.value = CHECKER;
    dest.decide.fn = () => { source.repo.update({ qitemId: row.qitemId, actorSession: GAMMA, transitionNote: "during the forward" }); return { verdict: "allow" }; };
    const res = await call(source, `/api/queue/${row.qitemId}/handoff`, { toSession: GAMMA, hostId: "host-b", nudge: false }, { "X-OpenRig-Session": BETA });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; outcome: string; successor: string; message: string };
    expect(body).toMatchObject({ error: "qitem_state_changed", outcome: "partial" });
    expect(body.message).toMatch(/stays open/);
    expect(dest.repo.getById(body.successor)).not.toBeNull();
    expect(source.repo.getById(row.qitemId)!.state).toBe("pending");
  });
});

describe("a forward never carries a live token (review condition 3, tests 7 and 15)", () => {
  it.each(OPS.map((op) => op.name))("%s: a nested write from the source's own live run is forwarded as <host>:-:<depth>; the destination checks it at depth 1", async (name) => {
    source.setting.value = CHECKER;
    dest.setting.value = CHECKER;
    const run = startWriteCheckRun("host-a", 0, null);
    try {
      // The op's request as a checker's nested `rig` call to its own daemon sends it: the whole marker, token included.
      const live = `host-a:${run.token}:0`;
      const withMarker: typeof call = (node, url, body, headers = {}) => call(node, url, body, { ...headers, [WRITE_CHECK_RUN_HEADER]: live });
      const res = await OPS_WITH(withMarker).find((o) => o.name === name)!.run();
      expect(res.status).toBeLessThan(300);
      // The source verified its own live run: no check there.
      expect(source.calls).toEqual([]);
      const forwards = dest.received.filter((r) => r.path === "/api/queue/create" || r.path.startsWith("/api/transport/"));
      expect(forwards.length).toBeGreaterThan(0);
      for (const forward of forwards) {
        expect(forward.headers[WRITE_CHECK_RUN_HEADER.toLowerCase()]).toBe("host-a:-:0");
        expect(JSON.stringify(forward.headers)).not.toContain(run.token);
      }
      expect(dest.calls.at(-1)!.nested).toEqual({ by: "host-a", depth: 1 });
    } finally { endWriteCheckRun(run); }
  });

  it("an unrelated forward (no inbound marker) carries no marker header", async () => {
    source.setting.value = CHECKER;
    await OPS[0]!.run();
    for (const forward of dest.received) expect(forward.headers).not.toHaveProperty(WRITE_CHECK_RUN_HEADER.toLowerCase());
  });

  it("the Mission Control forward carries only the stripped marker", async () => {
    const run = startWriteCheckRun("host-a", 1, null);
    try {
      await call(source, "/api/mission-control/action", { verb: MISSION_CONTROL_VERBS[0], qitemId: "qitem-example-1", hostId: "host-b" },
        { "X-OpenRig-Session": ALPHA, [WRITE_CHECK_RUN_HEADER]: `host-a:${run.token}:1` });
      const forward = dest.received.find((r) => r.path === "/api/mission-control/action")!;
      expect(forward).toBeDefined();
      expect(forward.headers[WRITE_CHECK_RUN_HEADER.toLowerCase()]).toBe("host-a:-:1");
      expect(JSON.stringify(forward.headers)).not.toContain(run.token);
    } finally { endWriteCheckRun(run); }
  });

  it("a marker at depth 3 forwarded by the source is refused at the destination's limit", async () => {
    dest.setting.value = CHECKER;
    const res = await call(source, "/api/queue/create", { destinationSession: GAMMA, body: "deep", hostId: "host-b", nudge: false },
      { "X-OpenRig-Session": ALPHA, [WRITE_CHECK_RUN_HEADER]: "host-z:-:3" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "write_check_recursion_limit", refusedBy: "host-b" });
    expect(dest.calls).toEqual([]);
  });
});

/** The ops, made with another request function (the marker-carrying one). */
function OPS_WITH(send: typeof call): Op[] {
  return [
    { ...OPS[0]!, run: () => send(source, "/api/queue/create", { destinationSession: GAMMA, body: "forwarded work", hostId: "host-b", nudge: false }, { "X-OpenRig-Session": ALPHA }) },
    { ...OPS[1]!, run: async () => { const row = await sourceRow(); return send(source, `/api/queue/${row.qitemId}/handoff`, { toSession: GAMMA, hostId: "host-b", nudge: false }, { "X-OpenRig-Session": BETA }); } },
    { ...OPS[2]!, run: () => send(source, "/api/transport/send", { session: GAMMA, text: "hello there", host: "host-b" }, { "X-OpenRig-Session": ALPHA }) },
    { ...OPS[3]!, run: () => send(source, "/api/transport/broadcast", { sessions: [GAMMA], text: "hello all", host: "host-b", envelopeSender: ALPHA }, { "X-OpenRig-Session": ALPHA }) },
  ];
}
