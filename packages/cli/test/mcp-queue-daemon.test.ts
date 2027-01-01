// The MCP queue tools against the daemon's real queue routes, over HTTP, through the real DaemonClient: a seat
// configured once (OPENRIG_SESSION_NAME in the MCP server's env) hands a task to another seat and reads the
// answer back by the task's id. Nothing in the tool calls names the sender.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type Database from "better-sqlite3";
import { createTestApp } from "../../daemon/test/helpers/test-app.js";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { OutboxHandler } from "../../daemon/src/domain/outbox-handler.js";
import { RigRepository } from "../../daemon/src/domain/rig-repository.js";
import { SessionRegistry } from "../../daemon/src/domain/session-registry.js";
import { addHumanFragment, projectionPath, writeProjection } from "../../daemon/src/domain/gateway/human-registry.js";
import { RunnerPermissions } from "../../daemon/src/domain/runner-permissions.js";
import { DaemonClient } from "../src/client.js";
import { createMcpServer } from "../src/mcp-server.js";

const DESK = "desk@team";
const IMPL = "impl@team";

describe("MCP queue tools on the daemon's queue routes", () => {
  let db: Database.Database;
  let home: string;
  let shared: string;
  let server: ServerType;
  let url: string;
  const closers: Array<() => Promise<void>> = [];
  const saved = { home: process.env.OPENRIG_HOME, session: process.env.OPENRIG_SESSION_NAME, node: process.env.OPENRIG_NODE_ID, legacyNode: process.env.RIGGED_NODE_ID };

  beforeEach(async () => {
    // Outside any seat OpenRig launched, whatever runs these tests: a case that wants one sets OPENRIG_NODE_ID itself.
    delete process.env.OPENRIG_NODE_ID;
    delete process.env.RIGGED_NODE_ID;
    // Every migration, as an installed daemon has: the queue routes read columns the reduced test schema lacks.
    db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-queue-"));
    process.env.OPENRIG_HOME = home;
    // One shared root, canonical as the daemon resolves it at startup (a temp directory can sit behind a symlink).
    shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-shared-")));
    const inert = async () => ({ ok: false, error: "inert fixture" });
    const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    // The wake store attached, as the daemon attaches it at startup: a handoff makes its successor's wake durable there.
    queueRepo.attachOutbox(new OutboxHandler(db));
    const { app } = createTestApp(db, {
      appDeps: {
        sessionTransport: { resolveSessions: async () => ({ ok: false, code: "not_found", error: "inert fixture" }), send: inert, capture: inert, broadcast: inert } as never,
        queueRepo,
        filesAllowlist: [{ name: "proof", canonicalPath: shared }],
      },
    });
    server = await new Promise<ServerType>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(shared, { recursive: true, force: true });
    if (saved.home === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = saved.home;
    if (saved.session === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = saved.session;
    if (saved.node === undefined) delete process.env.OPENRIG_NODE_ID; else process.env.OPENRIG_NODE_ID = saved.node;
    if (saved.legacyNode === undefined) delete process.env.RIGGED_NODE_ID; else process.env.RIGGED_NODE_ID = saved.legacyNode;
  });

  /** An MCP connection whose server runs as `seat`, the way a desktop app's MCP entry sets it once. */
  async function connectAs(seat: string, options: Parameters<typeof createMcpServer>[1] = {}) {
    const mcp = createMcpServer(new DaemonClient(url), options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: seat, version: "1.0.0" });
    await mcp.connect(serverTransport);
    await client.connect(clientTransport);
    closers.push(async () => { await client.close(); await mcp.close(); });
    return async (name: string, args: Record<string, unknown>) => {
      // The env is read per request at DaemonClient's one stamping point, as in a server process of its own.
      process.env.OPENRIG_SESSION_NAME = seat;
      const result = await client.callTool({ name, arguments: args });
      return { isError: result.isError === true, data: JSON.parse((result.content as Array<{ text: string }>)[0]!.text), structured: result.structuredContent, contentCount: (result.content as unknown[]).length };
    };
  }

  it.each([undefined, 1])("r1 a hub alias reads transitions under the resolved local id (waitSeconds=%s)", async waitSeconds => {
    const desk = await connectAs(DESK);
    const created = await desk("rig_queue_create", { qitemId: "qitem-alias-local", destination: IMPL, body: "The local task." });
    expect(created.isError).toBe(false);
    db.prepare("UPDATE queue_items SET tags=? WHERE qitem_id=?")
      .run(JSON.stringify(["network-hub-item:hub-alias"]), "qitem-alias-local");
    const shown = await desk("rig_queue_show", { qitemId: "hub-alias", ...(waitSeconds ? { waitSeconds } : {}) });
    expect(shown.isError).toBe(false);
    expect(shown.data.item).toMatchObject({ qitemId: "qitem-alias-local", hubQitemId: "hub-alias" });
    if (waitSeconds) expect(shown.data.waited).toBeDefined();
    expect(shown.data.transitions.length).toBeGreaterThan(0);
    expect(shown.data.transitions.every((t: { qitemId: string }) => t.qitemId === "qitem-alias-local")).toBe(true);
  });

  it.each(["pending", "canceled"])("identifies an existing %s request without creating or waking it again", async (state) => {
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const args = { qitemId: "qitem-existing-create", destination: IMPL, body: "Keep this original request." };
    const first = await desk("rig_queue_create", args);
    expect(first.isError).toBe(false);
    expect((first.data.advisories ?? []).some((a: { code?: string }) => a.code === "qitem_already_exists")).toBe(false);
    if (state === "canceled") {
      expect((await impl("rig_queue_update", { qitemId: args.qitemId, state: "canceled" })).isError).toBe(false);
    }
    const transitions = db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ?").get(args.qitemId);
    const retried = await desk("rig_queue_create", args);
    expect(retried.isError).toBe(false);
    expect(retried.data).toMatchObject({ qitemId: args.qitemId, state });
    const advisory = expect.objectContaining({ code: "qitem_already_exists",
      message: expect.stringContaining(`existing row (state: ${state}); this call created nothing and scheduled no new wake`) });
    expect(retried.data.advisories).toEqual(expect.arrayContaining([advisory]));
    expect(retried.structured).toMatchObject({ qitemId: args.qitemId, state, advisories: expect.arrayContaining([advisory]) });
    expect(retried.contentCount).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE qitem_id = ?").get(args.qitemId)).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ?").get(args.qitemId)).toEqual(transitions);
  });

  it("lets a compact MCP list display a body-only request without a show call", async () => {
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const created = await desk("rig_queue_create", { destination: IMPL, body: " \nReadable request line\nLong details" });
    expect(created.isError).toBe(false);
    const listed = await impl("rig_queue_list", { owned: true, limit: 1 });
    expect(listed.isError).toBe(false);
    expect(listed.data).toEqual([expect.objectContaining({
      qitemId: created.data.qitemId, summary: null, displayText: "Readable request line",
      fieldsElided: expect.arrayContaining(["body"]),
    })]);
    expect(listed.data[0]).not.toHaveProperty("body");
    expect(listed.contentCount).toBe(1);
    expect(listed.structured).toMatchObject({ limit: 1, truncated: false });
    expect(listed.structured).toMatchObject({ items: listed.data });
  });

  it("delegates a task and reads the assignee's answer back by its id, under each seat's configured identity", async () => {
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);

    const created = await desk("rig_queue_create", { destination: IMPL, body: "Summarise the failing test.", summary: "summarise failure" });
    expect(created.isError).toBe(false);
    const qitemId = created.data.qitemId as string;
    expect(qitemId).toMatch(/^qitem-/);

    const owned = await impl("rig_queue_list", { owned: true });
    expect(JSON.stringify(owned.data)).toContain(qitemId);
    expect((await impl("rig_queue_claim", { qitemId })).isError).toBe(false);
    expect((await impl("rig_queue_update", { qitemId, state: "done", closureReason: "no-follow-on", note: "ANSWER: the fixture path is stale." })).isError).toBe(false);

    const shown = await desk("rig_queue_show", { qitemId });
    expect(shown.isError).toBe(false);
    expect(shown.data.item).toMatchObject({ qitemId, sourceSession: expect.stringMatching(/^desk@team/), destinationSession: IMPL });
    const transitions = JSON.stringify(shown.data.transitions);
    expect(transitions).toContain("ANSWER: the fixture path is stale.");
    expect(transitions).toContain("transport:v1");
    expect(transitions).toContain(IMPL);

    const mine = await desk("rig_queue_list", { mine: true, all: true });
    expect(JSON.stringify(mine.data)).toContain(qitemId);
  });

  it("tells a seat whose note lands on another agent seat's open row that the note doesn't wake its owner", async () => {
    // impl is a seat in an active rig, so a note desk adds to impl's row is a note on another agent seat's row.
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-team', 'team')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-impl', 'rig-team', 'impl', 'claude-code', '/tmp')").run();
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const qitemId = (await desk("rig_queue_create", { destination: IMPL, body: "Name the stale fixture." })).data.qitemId as string;
    const noted = await desk("rig_queue_update", { qitemId, note: "Answer to your question: fixtures/old.json." });
    expect(noted.isError).toBe(false);
    const advisory = expect.objectContaining({ code: "note_without_wake", owner: IMPL,
      message: expect.stringContaining(`This note does not wake ${IMPL}.`) });
    expect(noted.data.advisories).toEqual([advisory]);
    expect(noted.structured).toMatchObject({ qitemId, state: "pending", advisories: [advisory] });
    const own = await impl("rig_queue_update", { qitemId, note: "Looking at it." });
    expect(own.isError).toBe(false);
    expect(own.data.advisories).toBeUndefined();
  });

  it("a late MCP note on closed work is saved and returns the closed-work advisory in text and structured output", async () => {
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const created = await desk("rig_queue_create", { destination: IMPL, body: "Name the stale fixture.", nudge: false });
    const qitemId = created.data.qitemId as string;
    expect((await impl("rig_queue_update", { qitemId, state: "done", closureReason: "no-follow-on" })).isError).toBe(false);
    const before = db.prepare("SELECT COUNT(*) AS n FROM queue_items").get();
    const late = await desk("rig_queue_update", { qitemId, note: "Late finding: fixtures/new.json." });
    expect(late.isError).toBe(false);
    const advisory = expect.objectContaining({ code: "note_without_wake", closedState: "done", closedBy: IMPL,
      message: expect.stringContaining("this update notified no one") });
    expect(late.data).toMatchObject({ qitemId, state: "done", advisories: [advisory] });
    expect(late.structured).toMatchObject({ qitemId, state: "done", advisories: [advisory] });
    const shown = await desk("rig_queue_show", { qitemId });
    expect(shown.data.transitions.at(-1)).toMatchObject({ state: "done", transitionNote: "Late finding: fixtures/new.json." });
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_items").get()).toEqual(before);
  });

  it.each(["handed_off_to", "escalation"] as const)("an external closed-note receipt hides the %s successor and still saves the note", async closureReason => {
    const caller = "caller@team", successor = "review@team";
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const external = await connectAs(caller, { seat: caller, access: {
      principal: "fixture-caller", owner: false, rigs: ["team"], roots: [], workspace: false,
      external: { objects: { queue: ["update"] } },
    } });
    const qitemId = (await desk("rig_queue_create", { destination: caller, body: "Check this fixture.", nudge: false })).data.qitemId as string;
    expect((await impl("rig_queue_update", { qitemId, state: "done", closureReason, closureTarget: successor })).isError).toBe(false);
    const note = "Late finding: the new fixture is ready.";
    const late = await external("rig_queue_update", { qitemId, note });
    expect(late.isError).toBe(false);
    for (const output of [late.data, late.structured]) {
      expect(output).toMatchObject({ qitemId, state: "done", closureTarget: null,
        advisories: [expect.objectContaining({ code: "note_without_wake", closedBy: IMPL,
          message: expect.stringContaining("this update notified no one") })] });
      expect(output.advisories[0]).not.toHaveProperty("successor");
      expect(JSON.stringify(output)).not.toContain(successor);
      expect(output.advisories[0].message).not.toContain("Recorded successor");
    }
    const shown = await desk("rig_queue_show", { qitemId });
    expect(shown.data.transitions.at(-1)).toMatchObject({ state: "done", transitionNote: note });
  });

  it.each([IMPL, "closer@other-team"])("an external note keeps a visible successor and projects the closer %s", async closer => {
    const caller = "caller@team";
    const desk = await connectAs(DESK);
    const close = await connectAs(closer);
    const external = await connectAs(caller, { seat: caller, access: {
      principal: "fixture-caller", owner: false, rigs: ["team"], roots: [], workspace: false,
      external: { objects: { queue: ["update"] } },
    } });
    const qitemId = (await desk("rig_queue_create", { destination: caller, body: "Check this fixture.", nudge: false })).data.qitemId as string;
    expect((await close("rig_queue_update", { qitemId, state: "done", closureReason: "escalation", closureTarget: caller })).isError).toBe(false);
    const late = await external("rig_queue_update", { qitemId, note: "Late finding saved." });
    expect(late.isError).toBe(false);
    for (const output of [late.data, late.structured]) {
      expect(output.advisories[0]).toMatchObject({ successor: caller, closedBy: closer === IMPL ? closer : null });
      expect(output.advisories[0].message).toContain(`Recorded successor: ${caller}`);
      expect(output.advisories[0].message).toContain(closer === IMPL
        ? `Closed by ${closer} at ${output.advisories[0].closedAt}.`
        : "The closer is unavailable in this view.");
      if (closer !== IMPL) expect(JSON.stringify(output)).not.toContain(closer);
    }
    expect((await desk("rig_queue_show", { qitemId })).data.transitions.at(-1).transitionNote).toBe("Late finding saved.");
  });

  it("keeps the unknown closing actor and time when an external note hides the successor", async () => {
    const caller = "caller@team", successor = "review@team";
    const desk = await connectAs(DESK), impl = await connectAs(IMPL);
    const external = await connectAs(caller, { seat: caller, access: {
      principal: "fixture-caller", owner: false, rigs: ["team"], roots: [], workspace: false,
      external: { objects: { queue: ["update"] } },
    } });
    const qitemId = (await desk("rig_queue_create", { destination: caller, body: "Legacy fixture without closing history.", nudge: false })).data.qitemId as string;
    expect((await impl("rig_queue_update", { qitemId, state: "done", closureReason: "handed_off_to", closureTarget: successor })).isError).toBe(false);
    db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(qitemId);
    const note = "Late finding on legacy work.", late = await external("rig_queue_update", { qitemId, note });
    expect(late.isError).toBe(false);
    for (const output of [late.data, late.structured]) {
      expect(output.advisories[0]).toMatchObject({ code: "note_without_wake", closedBy: null, closedAt: null,
        message: expect.stringContaining("Closing actor and time are unknown.") });
      expect(output.advisories[0].message).not.toContain("The closer is unavailable in this view.");
      expect(output.advisories[0]).not.toHaveProperty("successor");
      expect(JSON.stringify(output)).not.toContain(successor);
    }
    expect((await desk("rig_queue_show", { qitemId })).data.transitions.at(-1).transitionNote).toBe(note);
  });

  it("keeps the assignee's answer as the item's resolution, reopens the item only deliberately, and names queue errors by their code", async () => {
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const qitemId = (await desk("rig_queue_create", { destination: IMPL, body: "Name the stale fixture." })).data.qitemId as string;
    expect((await impl("rig_queue_claim", { qitemId })).isError).toBe(false);
    expect((await impl("rig_queue_update", { qitemId, state: "done", closureReason: "no-follow-on", resolution: "ANSWER: fixtures/old.json" })).isError).toBe(false);

    const closed = await desk("rig_queue_show", { qitemId });
    expect(closed.data.item).toMatchObject({ state: "done", resolution: "ANSWER: fixtures/old.json" });

    // Moving a closed item back takes reopen and a note; without reopen the daemon refuses it.
    const refused = await impl("rig_queue_update", { qitemId, state: "pending", note: "one more detail" });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.data)).toContain("terminal_reopen_requires_ack");
    // The queue answers { error: <code>, message: <how to fix it> }: the structured result keeps both.
    expect(refused.data.message).toEqual(expect.stringMatching(/\S/));
    expect(refused.structured).toEqual({ ok: false, code: "terminal_reopen_requires_ack", message: refused.data.message, status: 409 });
    expect((await desk("rig_queue_show", { qitemId: "qitem-not-here" })).structured).toMatchObject({ ok: false, code: "qitem_not_found", status: 404 });
    expect((await impl("rig_queue_update", { qitemId, state: "pending", reopen: true, note: "one more detail" })).isError).toBe(false);
    expect((await desk("rig_queue_show", { qitemId })).data.item).toMatchObject({ state: "pending" });
  });

  it("follows a handed-on task to the item that carries it, and finds finished work by time", async () => {
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const qitemId = (await desk("rig_queue_create", { destination: IMPL, body: "Fix the stale fixture." })).data.qitemId as string;
    expect((await impl("rig_queue_claim", { qitemId })).isError).toBe(false);
    // An open item has no successor key: its result reads as before.
    expect("successor" in (await desk("rig_queue_show", { qitemId })).data).toBe(false);

    // The assignee hands it on with the CLI's route, as a seat with a shell does.
    const handoff = await fetch(`${url}/api/queue/${qitemId}/handoff`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": IMPL },
      body: JSON.stringify({ toSession: "qa@team", nudge: false }),
    });
    expect(handoff.status).toBe(201);
    const next = ((await handoff.json()) as { created: { qitemId: string } }).created.qitemId;

    const shown = await desk("rig_queue_show", { qitemId });
    expect(shown.data.item).toMatchObject({ state: "handed-off" });
    // An unscoped caller gets the daemon's successor fields as they are.
    expect(shown.data.item.successors).toEqual([{ qitemId: next, destinationSession: "qa@team", state: "pending", via: "handedOffFrom" }]);
    expect(shown.structured).toMatchObject({ successor: { qitemId: next, destinationSession: "qa@team", state: "pending" } });
    expect(shown.data.successor).toEqual((shown.structured as { successor: unknown }).successor);
    const onward = await desk("rig_queue_list", { handedOffFrom: qitemId });
    expect((onward.structured as { items: Array<{ qitemId: string }> }).items.map((item) => item.qitemId)).toEqual([next]);

    const since = async (time: string) => ((await desk("rig_queue_list", { destination: "qa@team", since: time })).structured as { items: unknown[] }).items.length;
    expect(await since("2000-01-01T00:00:00Z")).toBe(1);
    expect(await since("2999-01-01T00:00:00Z")).toBe(0);
    const invalid = await desk("rig_queue_list", { destination: "qa@team", since: "yesterday" });
    expect(invalid.isError).toBe(true);
    expect(invalid.structured).toMatchObject({ ok: false, code: "updated_since_invalid", status: 400 });
  });

  it("lets a seat with no shell pass its task on in one step, and put back one it won't finish", async () => {
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const rows = () => (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    const qitemId = (await desk("rig_queue_create", { destination: IMPL, body: "Fix the stale fixture." })).data.qitemId as string;
    expect((await impl("rig_queue_claim", { qitemId })).isError).toBe(false);

    const handed = await impl("rig_queue_handoff", { qitemId, to: "qa@team", note: "fixed; needs a check", summary: "check the fixture fix" });
    expect(handed.isError).toBe(false);
    const created = (handed.structured as { created: { qitemId: string } }).created;
    expect(handed.structured).toMatchObject({
      closed: { qitemId, state: "handed-off", closureReason: "handed_off_to", closureTarget: "qa@team" },
      created: { destinationSession: "qa@team", sourceSession: expect.stringMatching(/^impl@team/), state: "pending", chainOfRecord: [qitemId], body: "Fix the stale fixture." },
    });
    // The person who delegated follows it from their own item, and the transition says who passed it on and why.
    const shown = await desk("rig_queue_show", { qitemId });
    expect(shown.structured).toMatchObject({ successor: { qitemId: created.qitemId, destinationSession: "qa@team", state: "pending" } });
    const transitions = JSON.stringify(shown.data.transitions);
    expect(transitions).toContain("fixed; needs a check");
    expect(transitions).toContain("transport:v1");

    // A retry after the handoff landed opens nothing new: the daemon names the closed item.
    const before = rows();
    const again = await impl("rig_queue_handoff", { qitemId, to: "qa@team" });
    expect(again.structured).toMatchObject({ ok: false, code: "qitem_already_terminal", status: 409 });
    expect(rows()).toBe(before);

    // Putting back: only a claimed item, which returns to pending for the same seat with the reason recorded.
    const second = (await desk("rig_queue_create", { destination: IMPL, body: "Profile the slow test." })).data.qitemId as string;
    expect((await impl("rig_queue_unclaim", { qitemId: second })).structured).toMatchObject({ ok: false, code: "qitem_not_in_progress", status: 409 });
    expect((await impl("rig_queue_claim", { qitemId: second })).isError).toBe(false);
    const putBack = await impl("rig_queue_unclaim", { qitemId: second, reason: "no capacity today" });
    expect(putBack.isError).toBe(false);
    expect(putBack.structured).toMatchObject({ qitemId: second, state: "pending", destinationSession: IMPL, claimedAt: null });
    expect(JSON.stringify((await desk("rig_queue_show", { qitemId: second })).data.transitions)).toContain("unclaimed: no capacity today");
    expect((await impl("rig_queue_claim", { qitemId: second })).isError).toBe(false);
  });

  it("records the configured seat as the source even when nothing else names it", async () => {
    const desk = await connectAs(DESK);
    const created = await desk("rig_queue_create", { destination: IMPL, body: "fixture" });
    const row = db.prepare("SELECT source_session FROM queue_items WHERE qitem_id = ?").get(created.data.qitemId) as { source_session: string };
    expect(row.source_session).toMatch(/^desk@team/);
  });

  it("reads a finished task's artifact through a shared root, and says plainly when it can't", async () => {
    const desk = await connectAs(DESK);
    const impl = await connectAs(IMPL);
    const report = path.join(shared, "report.md");
    fs.writeFileSync(report, "RESULT: the fixture path was stale.\n");
    /** A task the assignee closes with this evidenceRef (none: an open task). */
    const finished = async (evidenceRef?: string) => {
      const qitemId = (await desk("rig_queue_create", { destination: IMPL, body: "Write up the failure." })).data.qitemId as string;
      if (evidenceRef === undefined) return qitemId;
      expect((await impl("rig_queue_claim", { qitemId })).isError).toBe(false);
      expect((await impl("rig_queue_update", { qitemId, state: "done", closureReason: "no-follow-on", evidenceRef })).isError).toBe(false);
      return qitemId;
    };

    const read = await desk("rig_artifact_read", { qitemId: await finished(report) });
    expect(read.isError).toBe(false);
    expect(read.structured).toMatchObject({ available: true, source: "evidenceRef", root: "proof", path: "report.md", binary: false,
      text: "RESULT: the fixture path was stale.\n", truncated: false });
    expect((await desk("rig_artifact_read", { root: "proof", path: "report.md" })).structured).toMatchObject({ source: "path", text: "RESULT: the fixture path was stale.\n" });

    // A long file is read on from nextOffset; the daemon's own containment refuses a path out of the root.
    fs.writeFileSync(path.join(shared, "long.md"), `${"a".repeat(48_000)}TAIL`);
    expect((await desk("rig_artifact_read", { root: "proof", path: "long.md" })).structured).toMatchObject({ truncated: true, nextOffset: 48_000, totalChars: 48_004 });
    expect((await desk("rig_artifact_read", { root: "proof", path: "long.md", offset: 48_000 })).structured).toMatchObject({ text: "TAIL", truncated: false });
    // A page that would end inside an emoji ends before it, and the next page starts with the whole emoji.
    fs.writeFileSync(path.join(shared, "emoji.md"), `${"a".repeat(47_999)}🚀TAIL`);
    expect((await desk("rig_artifact_read", { root: "proof", path: "emoji.md" })).structured)
      .toMatchObject({ text: "a".repeat(47_999), truncated: true, nextOffset: 47_999, totalChars: 48_005 });
    expect((await desk("rig_artifact_read", { root: "proof", path: "emoji.md", offset: 47_999 })).structured).toMatchObject({ text: "🚀TAIL", truncated: false });
    expect((await desk("rig_artifact_read", { root: "proof", path: "../outside.md" })).structured).toMatchObject({ ok: false, code: "path_escape", status: 400 });

    const outside = path.join(home, "notes.md");
    fs.writeFileSync(outside, "not shared");
    // The reference names a file where the daemon runs, which may be another machine: a link on this machine that leads into
    // the root says nothing about what the same path is there, so it isn't followed.
    fs.mkdirSync(path.join(shared, "old"));
    fs.writeFileSync(path.join(shared, "old", "report.md"), "not shared");
    fs.symlinkSync(path.join(shared, "old"), path.join(home, "alias"));
    const linked = path.join(home, "alias", "report.md");
    for (const [evidenceRef, reason] of [[outside, "outside every shared root"], [linked, "outside every shared root"],
      ["https://example.com/report", "a link"], [undefined, "no evidenceRef"]] as const) {
      const none = await desk("rig_artifact_read", { qitemId: await finished(evidenceRef) });
      expect(none.isError).toBe(false);
      expect(none.structured).toMatchObject({ available: false, evidenceRef: evidenceRef ?? null, roots: ["proof"] });
      expect((none.structured as { reason: string }).reason).toContain(reason);
      expect(JSON.stringify(none.data)).not.toContain("not shared");
    }
  });

  it("asks for a revision linked to the work it revises", async () => {
    const desk = await connectAs(DESK);
    const original = (await desk("rig_queue_create", { destination: IMPL, body: "Write up the failure." })).data.qitemId as string;
    const revision = await desk("rig_queue_create", { destination: IMPL, body: "Also cover the README.", revises: original });
    expect(revision.isError).toBe(false);
    const shown = await desk("rig_queue_show", { qitemId: revision.data.qitemId as string });
    expect(shown.data.item).toMatchObject({ chainOfRecord: [original], body: `Revision of ${original}.\n\nAlso cover the README.` });

    // Revising an item that doesn't exist creates nothing.
    const before = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    expect((await desk("rig_queue_create", { destination: IMPL, body: "x", revises: "qitem-not-here" })).structured).toMatchObject({ ok: false, code: "qitem_not_found", status: 404 });
    expect((db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n).toBe(before);
  });

  it("decides nothing for a task that wasn't asked of a person", async () => {
    const desk = await connectAs(DESK);
    const qitemId = (await desk("rig_queue_create", { destination: IMPL, body: "Pick a layout." })).data.qitemId as string;
    expect((await desk("rig_human_decision_room", { qitemId })).structured).toMatchObject({ ok: false, code: "not-a-decision" });
    const refused = await desk("rig_queue_decide", { qitemId, applicationId: "app-1", choices: [{ chosen: "layout A" }], reason: "it's ready", reversible: true });
    expect(refused.isError).toBe(true);
    expect(refused.structured).toMatchObject({ ok: false, code: "not-a-decision", status: 409 });
    expect((await desk("rig_queue_show", { qitemId })).data.item).toMatchObject({ state: "pending", delegatedDecision: null });
  });

  // Slice 15 (claude9 and claude10's F1): the person's own conversation, with no seat, answers a seat's Claude Code
  // permission ask through the plugin's MCP tools, as `rig seat decide-permission` does in a shell.
  it("answers a seat's own permission ask with rig_seat_decide_permission, as relayed by the conversation and unconfirmed, the first answer counts, and an orphaned ask says it hasn't reached the prompt", async () => {
    const rigs = new RigRepository(db);
    const node = rigs.addNode(rigs.createRig("team").id, "dev.build", { runtime: "claude-code" });
    const sessions = new SessionRegistry(db);
    sessions.updateStatus(sessions.registerSession(node.id, "dev-build@team").id, "running");
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const route = "conversation-0123456789ab@kernel";
    const work = await repo.create({ sourceSession: "someone outside a seat", destinationSession: "dev-build@team", body: "Add the feature",
      returnRoute: route, returnRouteBasis: "issued", nudge: false });
    repo.update({ qitemId: work.qitemId, actorSession: "dev-build@team", state: "in-progress" });
    // The seat's PermissionRequest hook submits its prompt (the route's own service, as permission-answer.cjs reaches it).
    const permissions = new RunnerPermissions({ db, queueRepo: repo, eventBus: new EventBus(db), humanRegistry: () => ({ ok: true, entities: [] }) as never,
      ownerOf: () => null, currentGeneration: (id) => sessions.currentOccupantTenure(id)?.generationUuid ?? null });
    const submitted = await permissions.submit({ nodeId: node.id, sessionName: "dev-build@team", generation: sessions.currentOccupantTenure(node.id)!.generationUuid }, {
      nativeRef: "claude-session-1", turnId: "invocation-1", requestId: "invocation-1", nativeHook: "claude-code", holdSeconds: 86400,
      action: { tool: "Bash", input: { command: "git commit -m 'Add the feature'" }, agent: null }, toolCall: { title: "Bash", kind: "Bash" },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
    expect(submitted).toMatchObject({ ok: true, askedOf: route });
    const askId = (submitted as { askId: string }).askId;

    // The plugin's server in a raw Claude Code conversation: no seat.
    delete process.env.OPENRIG_SESSION_NAME;
    const mcp = createMcpServer(new DaemonClient(url));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "conversation", version: "1.0.0" });
    await mcp.connect(serverTransport);
    await client.connect(clientTransport);
    closers.push(async () => { await client.close(); await mcp.close(); });
    const decided = await client.callTool({ name: "rig_seat_decide_permission", arguments: { askId, option: "allow", relay: true, personSaid: "Yes, commit it" } });
    expect(decided.isError).toBeFalsy();
    expect(decided.structuredContent).toMatchObject({ ok: true, state: "answered", optionId: "allow",
      native: { hook: "claude-code", answeredAs: "relayed", by: "someone outside a seat", reported: "Yes, commit it" } });
    const again = await client.callTool({ name: "rig_seat_decide_permission", arguments: { askId, option: "deny", relay: true, personSaid: "no" } });
    expect(again.structuredContent).toMatchObject({ ok: true, state: "answered", optionId: "allow", native: { unchanged: true } });
    const unknown = await client.callTool({ name: "rig_seat_decide_permission", arguments: { askId: "qitem-runner-permission-000000000000000000000000", option: "allow" } });
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent).toMatchObject({ ok: false, code: "not_found", status: 404 });
    // Its hook was reading (it had just submitted), so the reply said nothing of the kind below.
    expect((decided.structuredContent as { native: Record<string, unknown> }).native).not.toHaveProperty("notReached");

    // The seat's next prompt, whose hook was then killed outright: two minutes on, an answer is recorded and the tool's reply
    // says plainly that it hasn't reached the seat's prompt.
    const next = await permissions.submit({ nodeId: node.id, sessionName: "dev-build@team", generation: sessions.currentOccupantTenure(node.id)!.generationUuid }, {
      nativeRef: "claude-session-1", turnId: "invocation-2", requestId: "invocation-2", nativeHook: "claude-code", holdSeconds: 86400,
      action: { tool: "Bash", input: { command: "git push origin feature" }, agent: null }, toolCall: { title: "Bash", kind: "Bash" },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 2 * 60_000);
      const orphaned = await client.callTool({ name: "rig_seat_decide_permission",
        arguments: { askId: (next as { askId: string }).askId, option: "allow", relay: true, personSaid: "yes" } });
      expect(orphaned.isError).toBeFalsy();
      expect(orphaned.structuredContent).toMatchObject({ ok: true, state: "answered", optionId: "allow",
        native: { answeredAs: "relayed", notReached: expect.stringContaining("It hasn't reached dev-build@team's prompt") } });
    } finally {
      vi.useRealTimers();
    }
  });

  // claude12's F12b: the conversation that handed the work over, with no seat, answers its seat's ask through the plugin's
  // MCP tool. The decision names the address OpenRig issued it (under the key its own stdio server derives), as
  // OPENRIG_SESSION_NAME=<address> does in a shell, not "someone outside a seat". That's attribution only: a relay still
  // reads relayed and unconfirmed. Another conversation's server, whose key wasn't issued that address, isn't it.
  it.each([undefined, "cursor@team"])("records a conversation with configured seat %s on its own ask as its issued address, never as the person's own answer", async (configuredSeat) => {
    const rigs = new RigRepository(db);
    const node = rigs.addNode(rigs.createRig("team").id, "dev.build", { runtime: "claude-code" });
    const sessions = new SessionRegistry(db);
    sessions.updateStatus(sessions.registerSession(node.id, "dev-build@team").id, "running");
    if (configuredSeat) process.env.OPENRIG_SESSION_NAME = configuredSeat; else delete process.env.OPENRIG_SESSION_NAME;
    const conversation = async (key: string) => {
      const mcp = createMcpServer(new DaemonClient(url), { conversationKey: () => key });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "conversation", version: "1.0.0" });
      await mcp.connect(serverTransport);
      await client.connect(clientTransport);
      closers.push(async () => { await client.close(); await mcp.close(); });
      return client;
    };
    const mine = await conversation("claude:conversation-1:4242");
    const other = await conversation("claude:conversation-2:4343");
    // The handoff, through the same server: with no seat, OpenRig issues this conversation an address under its key.
    const workId = "qitem-conversation-work";
    expect((await mine.callTool({ name: "rig_queue_create", arguments: { qitemId: workId, destination: "dev-build@team", body: "Add the feature" } })).isError).toBeFalsy();
    const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const permissions = new RunnerPermissions({ db, queueRepo, eventBus: new EventBus(db),
      humanRegistry: () => ({ ok: true, entities: [] }) as never, ownerOf: () => null, currentGeneration: (id) => sessions.currentOccupantTenure(id)?.generationUuid ?? null });
    const ask = async (turn: string) => {
      const submitted = await permissions.submit({ nodeId: node.id, sessionName: "dev-build@team", generation: sessions.currentOccupantTenure(node.id)!.generationUuid }, {
        nativeRef: "claude-session-1", turnId: turn, requestId: turn, nativeHook: "claude-code", holdSeconds: 86400,
        action: { tool: "Bash", input: { command: `git commit -m '${turn}'` }, agent: null }, toolCall: { title: "Bash", kind: "Bash" },
        options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
      return submitted as { askId: string; askedOf: string };
    };
    // An issued requester does not make pending work current for the ordinary seat receiving it.
    expect(await ask("before-claim")).toMatchObject({ ok: true, state: "not_asked" });
    const claimed = queueRepo.claim({ qitemId: workId, destinationSession: "dev-build@team" });
    expect(claimed.state).toBe("in-progress");
    const first = await ask("invocation-1");
    expect(first.askedOf).toMatch(/^conversation-[0-9a-f]{12}@kernel$/);
    expect(first.askedOf).toBe(claimed.returnRoute);
    const decided = await mine.callTool({ name: "rig_seat_decide_permission", arguments: { askId: first.askId, option: "allow", relay: true, personSaid: "yes" } });
    expect(decided.structuredContent).toMatchObject({ ok: true, state: "answered", optionId: "allow",
      native: { answeredAs: "relayed", by: first.askedOf, reported: "yes",
        message: `Allowed once: ${first.askedOf} relayed this as the person's answer (unconfirmed: OpenRig didn't get this answer from them). ${first.askedOf} reports they said: "yes"` } });
    // The seat's hook reads that decision on the ask itself: no row, and so no wake, goes back to the seat for it.
    expect((db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE reply_to = ?").get(first.askId) as { n: number }).n).toBe(0);
    // Another conversation's server can't take this conversation's address: it decides as before, outside a seat.
    const second = await ask("invocation-2");
    expect((await other.callTool({ name: "rig_seat_decide_permission", arguments: { askId: second.askId, option: "deny", reason: "not this one" } })).structuredContent)
      .toMatchObject({ ok: true, state: "answered", optionId: "deny", native: { answeredAs: "agent", by: configuredSeat ?? "someone outside a seat" } });
  });

  // R3: with no seat, the conversation closes a team question sent to its issued address with the same MCP tools a seat
  // uses (claim, then update with the person's words as the resolution), as that address, so the question keeps its
  // answer and the seat's work parked on it comes back. Another conversation's server isn't that address: as before, its
  // update names no sender and nothing changes.
  it("lets a seatless conversation claim and close a question sent to its issued address, as that address", async () => {
    delete process.env.OPENRIG_SESSION_NAME;
    const conversation = async (key: string) => {
      const mcp = createMcpServer(new DaemonClient(url), { conversationKey: () => key });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "conversation", version: "1.0.0" });
      await mcp.connect(serverTransport);
      await client.connect(clientTransport);
      closers.push(async () => { await client.close(); await mcp.close(); });
      return client;
    };
    const mine = await conversation("claude:conversation-1:4242");
    const other = await conversation("claude:conversation-2:4343");
    expect((await mine.callTool({ name: "rig_queue_create", arguments: { destination: "dev-build@team", body: "Add the feature" } })).isError).toBeFalsy();
    const listed = await new DaemonClient(url).get(`/api/queue/list?${new URLSearchParams({ destinationSession: "dev-build@team" })}`);
    const work = (listed.data as Array<{ qitemId: string; returnRoute: string }>)[0]!;
    const address = work.returnRoute;
    expect(address).toMatch(/^conversation-[0-9a-f]{12}@kernel$/);
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const question = await repo.create({ sourceSession: "dev-build@team", destinationSession: address, body: "Exclude all four files?" });
    repo.update({ qitemId: work.qitemId, actorSession: "dev-build@team", state: "blocked", blockedOn: question.qitemId });
    expect(repo.getById(work.qitemId)?.state).toBe("blocked");

    const elsewhere = await other.callTool({ name: "rig_queue_update",
      arguments: { qitemId: question.qitemId, state: "done", closureReason: "no-follow-on", resolution: "Yes" } });
    expect(elsewhere.isError).toBe(true);
    expect(repo.getById(question.qitemId)?.state).toBe("pending");

    expect((await mine.callTool({ name: "rig_queue_claim", arguments: { qitemId: question.qitemId } })).isError).toBeFalsy();
    expect(repo.getById(question.qitemId)?.state).toBe("in-progress");
    expect((await mine.callTool({ name: "rig_queue_update",
      arguments: { qitemId: question.qitemId, state: "done", closureReason: "no-follow-on", resolution: "Yes, exclude all four" } })).isError).toBeFalsy();
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "done", resolution: "Yes, exclude all four" });
    expect(repo.listTransitions(question.qitemId).slice(-2).map((t) => t.actorSession)).toEqual([address, address]);
    expect(repo.getById(work.qitemId)?.state).toBe("pending");
    // That release is the seat's return: no row is added beside it.
    const answersTo = (id: string) => repo.list({ limit: 100 }).filter((row) => row.replyTo === id);
    expect(answersTo(question.qitemId)).toHaveLength(0);

    // A question nothing waits on goes back to the seat that asked, as one row with the words it was closed with, when the
    // conversation closes it with the same tools.
    const unparked = await repo.create({ sourceSession: "dev-build@team", destinationSession: address, body: "Which author should the commit use?" });
    expect((await mine.callTool({ name: "rig_queue_claim", arguments: { qitemId: unparked.qitemId } })).isError).toBeFalsy();
    expect((await mine.callTool({ name: "rig_queue_update",
      arguments: { qitemId: unparked.qitemId, state: "done", closureReason: "no-follow-on", resolution: "Sam Rivera" } })).isError).toBeFalsy();
    const [reply, ...more] = answersTo(unparked.qitemId);
    expect(more).toHaveLength(0);
    expect(reply).toMatchObject({ sourceSession: address, destinationSession: "dev-build@team", state: "pending" });
    expect(reply!.body!.split("\n\n---\n")[0]).toBe("Sam Rivera");
  });

  /** The plugin's stdio server in a conversation whose key is `key`, as `rig mcp serve` derives it. */
  async function conversationServer(key: string | null, extra: Parameters<typeof createMcpServer>[1] = {}) {
    const mcp = createMcpServer(new DaemonClient(url), { conversationKey: () => key, ...extra });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "conversation", version: "1.0.0" });
    await mcp.connect(serverTransport);
    await client.connect(clientTransport);
    closers.push(async () => { await client.close(); await mcp.close(); });
    return client;
  }
  const createdId = (result: unknown): string =>
    JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text).qitemId as string;

  // Slice 15 for 0.7.25: a person's own conversation hears its team's questions even when its MCP entry names a seat for
  // its tools. Its create gets the issued route by default, with the configured seat still the sender; it acts as that
  // address on a question sent there; and an explicit returnRoute still decides.
  it("gives an outside conversation with a configured seat its issued return route by default, and lets it act as that address", async () => {
    const seat = "cursor@team";
    const mine = await conversationServer("claude:conversation-1:4242");
    process.env.OPENRIG_SESSION_NAME = seat;
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const created = await mine.callTool({ name: "rig_queue_create", arguments: { destination: "dev-build@team", body: "Add the feature" } });
    expect(created.isError).toBeFalsy();
    const work = repo.getById(createdId(created))!;
    expect(work).toMatchObject({ sourceSession: seat, returnRouteBasis: "issued" });
    expect(work.returnRoute).toMatch(/^conversation-[0-9a-f]{12}@kernel$/);
    expect(work.tags?.some((tag) => tag.endsWith(":claude:conversation-1:4242"))).toBe(true);

    const question = await repo.create({ sourceSession: "dev-build@team", destinationSession: work.returnRoute!, body: "Exclude all four files?" });
    const unrelated = await repo.create({ sourceSession: "dev-build@team", destinationSession: seat, body: "Unrelated configured-seat work" });
    const foreign = await repo.create({ sourceSession: "dev-build@team", destinationSession: "conversation-foreign@kernel", body: "Another chat's question" });
    // The hook receives the parent conversation's env, not its MCP entry's configured tool identity. Exercise the actual
    // waiter against rows created through MCP; only the CLI read adapter is supplied from this same isolated repository.
    const bridge = createRequire(import.meta.url)("../../daemon/assets/claude-hook-bridge.cjs");
    const commands: string[][] = [];
    const rig = (args: string[]) => {
      commands.push(args);
      if (args[1] === "transitions") return repo.listTransitions(args[2]!);
      const rows = repo.list({ limit: 1000 });
      if (args[2] === "--tag") return rows.filter((row) => row.tags?.includes(args[3]!));
      if (args[2] === "--destination") return rows.filter((row) => row.destinationSession === args[3] && row.state === "pending");
      throw new Error(`Unexpected hook read: ${args.join(" ")}`);
    };
    let output = "";
    let now = 1000;
    const hookResult = await bridge.conversationWaiter({ input: { session_id: "outside-configured-test", hook_event_name: "Stop" },
      out: { write(text: string, done?: () => void) { output += text; done?.(); return true; } },
      deps: { env: { CLAUDE_PLUGIN_DATA: home }, key: "claude:conversation-1:4242", rig, alive: () => true,
        now: () => now, sleep: async () => { now += 15000; } } });
    expect(hookResult).toBe(2);
    expect(output).toContain(question.qitemId);
    expect(output).not.toContain(unrelated.qitemId);
    expect(output).not.toContain(foreign.qitemId);
    expect(commands.filter((args) => args[2] === "--destination").map((args) => args[3])).toEqual([work.returnRoute]);

    expect((await mine.callTool({ name: "rig_queue_claim", arguments: { qitemId: question.qitemId } })).isError).toBeFalsy();
    expect((await mine.callTool({ name: "rig_queue_update",
      arguments: { qitemId: question.qitemId, state: "done", closureReason: "no-follow-on", resolution: "Yes, exclude all four" } })).isError).toBeFalsy();
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "done", resolution: "Yes, exclude all four" });
    expect(repo.listTransitions(question.qitemId).slice(-2).map((t) => t.actorSession)).toEqual([work.returnRoute, work.returnRoute]);

    const own = await mine.callTool({ name: "rig_queue_create", arguments: { destination: "dev-build@team", body: "Another", returnRoute: "self" } });
    expect(repo.getById(createdId(own))).toMatchObject({ returnRoute: seat, returnRouteBasis: "caller" });
  });

  it("keeps the current sender binding on a default create when the node environment is absent", async () => {
    delete process.env.OPENRIG_SESSION_NAME;
    const bound = new DaemonClient(url);
    // The client can already resolve a current pane binding without a node env marker. Keep that same attributed sender
    // for the real request; a configured tool identity is absent here, so it must not become an outside conversation.
    bound.bindSender("managed@team");
    const mcp = createMcpServer(bound, { conversationKey: () => "claude:conversation-1:4242" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "managed", version: "1.0.0" });
    await mcp.connect(serverTransport);
    await client.connect(clientTransport);
    closers.push(async () => { await client.close(); await mcp.close(); });
    const result = await client.callTool({ name: "rig_queue_create", arguments: { destination: IMPL, body: "Keep the managed route" } });
    expect(result.isError).toBeFalsy();
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const row = repo.getById(createdId(result))!;
    expect(row.sourceSession).toBe("managed@team");
    expect(row.returnRoute ?? null).toBeNull();
    expect(row.tags?.some((tag) => tag.startsWith("conversation-key:")) ?? false).toBe(false);
  });

  it("keeps a configured caller's ordinary route when its conversation key is missing", async () => {
    process.env.OPENRIG_SESSION_NAME = "cursor@team";
    const mine = await conversationServer(null);
    const result = await mine.callTool({ name: "rig_queue_create", arguments: { destination: IMPL, body: "No correlation available" } });
    expect(result.isError).toBeFalsy();
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const row = repo.getById(createdId(result))!;
    expect(row.sourceSession).toBe("cursor@team");
    expect(row.returnRoute ?? null).toBeNull();
    expect(row.tags?.some((tag) => tag.startsWith("conversation-key:")) ?? false).toBe(false);
  });

  // Under a seat OpenRig launched (OPENRIG_NODE_ID in the server's env, as Claude Code passes it on), a configured seat is
  // that seat's own tool identity: no default route, with or without a configured seat, since the hooks never read an issued
  // address there, and the server acts as itself, never as an issued address. An explicit auto still issues one.
  it("gives no default return route under a seat OpenRig launched, configured or not, and an explicit auto still issues one", async () => {
    const mine = await conversationServer("claude:conversation-1:4242");
    process.env.OPENRIG_NODE_ID = "01KXTESTNODE";
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    for (const seat of ["dev-build@team", undefined]) {
      if (seat) process.env.OPENRIG_SESSION_NAME = seat; else delete process.env.OPENRIG_SESSION_NAME;
      const created = await mine.callTool({ name: "rig_queue_create", arguments: { destination: IMPL, body: `From ${seat ?? "no seat"}` } });
      expect(created.isError).toBeFalsy();
      const row = repo.getById(createdId(created))!;
      expect(row.returnRoute ?? null).toBeNull();
      expect(row.tags?.some((tag) => tag.endsWith(":claude:conversation-1:4242")) ?? false).toBe(false);
    }

    process.env.OPENRIG_SESSION_NAME = "dev-build@team";
    const explicit = await mine.callTool({ name: "rig_queue_create", arguments: { destination: IMPL, body: "Explicit", returnRoute: "auto" } });
    const issued = repo.getById(createdId(explicit))!;
    expect(issued).toMatchObject({ sourceSession: "dev-build@team", returnRouteBasis: "issued" });
    expect(issued.returnRoute).toMatch(/^conversation-[0-9a-f]{12}@kernel$/);
    const question = await repo.create({ sourceSession: IMPL, destinationSession: issued.returnRoute!, body: "Which one?" });
    await mine.callTool({ name: "rig_queue_update", arguments: { qitemId: question.qitemId, state: "done", closureReason: "no-follow-on", resolution: "This one" } });
    expect(repo.listTransitions(question.qitemId).map((t) => t.actorSession)).not.toContain(issued.returnRoute);
  });

  // A seatless entry in an app that isn't Claude Code or Codex (Claude Desktop's chat) has no conversation key, so nothing
  // records its issued address under one. Its ask still gets that address as the task's sender and return route, and the
  // seat's question comes back there; the person's answer through the same server closes it, as that address.
  it("lets a seatless stdio server with no conversation key answer a question sent to the address its own create was issued", async () => {
    delete process.env.OPENRIG_SESSION_NAME;
    const mine = await conversationServer(null);
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const created = await mine.callTool({ name: "rig_queue_create", arguments: { destination: "dev-build@team", body: "Report alpha or beta", returnRoute: "auto" } });
    expect(created.isError).toBeFalsy();
    const work = repo.getById(createdId(created))!;
    expect(work).toMatchObject({ returnRouteBasis: "issued-actor" });
    const address = work.returnRoute!;
    expect(address).toMatch(/^conversation-[0-9a-f]{12}@kernel$/);
    expect(work.sourceSession).toBe(address);
    const question = await repo.create({ sourceSession: "dev-build@team", destinationSession: address, body: "Which word: alpha or beta?" });
    repo.update({ qitemId: work.qitemId, actorSession: "dev-build@team", state: "blocked", blockedOn: question.qitemId });

    const claim = await mine.callTool({ name: "rig_queue_claim", arguments: { qitemId: question.qitemId } });
    expect(claim.isError, JSON.stringify(claim.content)).toBeFalsy();
    const answer = await mine.callTool({ name: "rig_queue_update",
      arguments: { qitemId: question.qitemId, state: "done", closureReason: "no-follow-on", resolution: "beta" } });
    expect(answer.isError, JSON.stringify(answer.content)).toBeFalsy();
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "done", resolution: "beta" });
    // Who answered, and through which route: the conversation's issued address, as the plugin's server records it.
    expect(repo.listTransitions(question.qitemId).slice(-2).map((t) => t.actorSession)).toEqual([address, address]);
    expect(repo.getById(work.qitemId)?.state).toBe("pending");
  });

  // A front door (rig mcp serve --front-door, as Claude Desktop's chat runs it) with a seat and no conversation key: no
  // hooks read an address issued there, and the server acts as its seat, so the team's questions to an issued address
  // reached no one. Its auto takes the seat's own address instead, where the front door lists them each turn.
  it("gives a front door with a seat and no conversation key its own seat for auto, so the team's question is on its list and it answers there", async () => {
    const seat = "claude-app@team";
    process.env.OPENRIG_SESSION_NAME = seat;
    const front = await conversationServer(null, { frontDoor: true });
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const created = await front.callTool({ name: "rig_queue_create", arguments: { destination: "dev-build@team", body: "Report alpha or beta", returnRoute: "auto" } });
    expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
    const work = repo.getById(createdId(created))!;
    expect(work).toMatchObject({ sourceSession: seat, returnRoute: seat, returnRouteBasis: "caller" });
    expect(work.tags?.some((tag) => tag.startsWith("conversation-key:")) ?? false).toBe(false);
    const question = await repo.create({ sourceSession: "dev-build@team", destinationSession: work.returnRoute!, body: "Which word: alpha or beta?" });
    const listed = await front.callTool({ name: "rig_queue_list", arguments: { owned: true } });
    expect(JSON.stringify(listed.content)).toContain(question.qitemId);
    expect((await front.callTool({ name: "rig_queue_claim", arguments: { qitemId: question.qitemId } })).isError).toBeFalsy();
    expect((await front.callTool({ name: "rig_queue_update",
      arguments: { qitemId: question.qitemId, state: "done", closureReason: "no-follow-on", resolution: "beta" } })).isError).toBeFalsy();
    expect(repo.getById(question.qitemId)).toMatchObject({ state: "done", resolution: "beta" });
  });

  it("keeps every other auto as it was: a keyed, seatless, launched-seat or plain-server auto is still issued, and self and a named route stay as asked", async () => {
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const make = async (mcp: Awaited<ReturnType<typeof conversationServer>>, returnRoute: string) => {
      const created = await mcp.callTool({ name: "rig_queue_create", arguments: { destination: "dev-build@team", body: `Route ${returnRoute}`, returnRoute } });
      expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
      return repo.getById(createdId(created))!;
    };
    const issued = /^conversation-[0-9a-f]{12}@kernel$/;
    process.env.OPENRIG_SESSION_NAME = "claude-app@team";
    // A front door whose conversation has a key (Claude Code or Codex) keeps its issued, keyed route.
    const keyed = await make(await conversationServer("claude:conversation-1:4242", { frontDoor: true }), "auto");
    expect(keyed).toMatchObject({ sourceSession: "claude-app@team", returnRouteBasis: "issued" });
    expect(keyed.returnRoute).toMatch(issued);
    expect(keyed.tags?.some((tag) => tag.endsWith(":claude:conversation-1:4242"))).toBe(true);
    // A server that isn't a front door, with the same seat and no key, is unchanged.
    const plain = await make(await conversationServer(null), "auto");
    expect(plain).toMatchObject({ sourceSession: "claude-app@team", returnRouteBasis: "issued" });
    expect(plain.returnRoute).toMatch(issued);
    // On the front door, self and a named route are as asked.
    const front = await conversationServer(null, { frontDoor: true });
    expect(await make(front, "self")).toMatchObject({ returnRoute: "claude-app@team", returnRouteBasis: "caller" });
    expect(await make(front, "dev-qa@team")).toMatchObject({ returnRoute: "dev-qa@team", returnRouteBasis: "named" });
    // Under a seat OpenRig launched, the front door's auto is still issued.
    process.env.OPENRIG_NODE_ID = "01KXTESTNODE";
    const launched = await make(front, "auto");
    expect(launched.returnRoute).toMatch(issued);
    delete process.env.OPENRIG_NODE_ID;
    // A seatless front door (Claude Desktop with no seat set, a server of its own) keeps its issued address as sender and route.
    delete process.env.OPENRIG_SESSION_NAME;
    const seatless = await make(await conversationServer(null, { frontDoor: true }), "auto");
    expect(seatless).toMatchObject({ returnRouteBasis: "issued-actor" });
    expect(seatless.returnRoute).toMatch(issued);
    expect(seatless.sourceSession).toBe(seatless.returnRoute);
  });

  it("keeps auto on a front door that isn't stdio, or whose seat the daemon reads as a registered person's, and claims no missing conversation for an explicit self", async () => {
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const make = async (mcp: Awaited<ReturnType<typeof conversationServer>>, returnRoute: string) => {
      const created = await mcp.callTool({ name: "rig_queue_create", arguments: { destination: "dev-build@team", body: `Route ${returnRoute}`, returnRoute } });
      expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
      return { row: repo.getById(createdId(created))!, data: created.structuredContent as Record<string, unknown> };
    };
    const issued = /^conversation-[0-9a-f]{12}@kernel$/;
    // A front door with no conversation-key reader (as an HTTP server is built) keeps auto as an issued address.
    process.env.OPENRIG_SESSION_NAME = "claude-app@team";
    const httpLike = createMcpServer(new DaemonClient(url), { frontDoor: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const httpClient = new Client({ name: "http-like", version: "1.0.0" });
    await httpLike.connect(serverTransport);
    await httpClient.connect(clientTransport);
    closers.push(async () => { await httpClient.close(); await httpLike.close(); });
    expect((await make(httpClient, "auto")).row.returnRoute).toMatch(issued);
    // An explicit self is as asked, and the result doesn't say the app has no conversation: none was looked up.
    const self = await make(await conversationServer(null, { frontDoor: true }), "self");
    expect(self.row).toMatchObject({ returnRoute: "claude-app@team", returnRouteBasis: "caller" });
    expect(String(self.data.returnRouteWhy)).not.toContain("no conversation");
    // A front door that reaches its daemon through OPENRIG_URL with no recorded origin here can't show the daemon is this
    // host's, so the seat's name may be another seat's there: auto stays auto.
    const savedUrl = process.env.OPENRIG_URL;
    process.env.OPENRIG_URL = url;
    try {
      const unknown = await make(await conversationServer(null, { frontDoor: true }), "auto");
      expect(unknown.row.returnRoute).toMatch(issued);
    } finally { if (savedUrl === undefined) delete process.env.OPENRIG_URL; else process.env.OPENRIG_URL = savedUrl; }
    // A person registry the daemon can't load (a registered person whose projection is missing): it can't say whether the seat
    // is a person, so auto stays auto.
    expect(addHumanFragment({ entityId: "kim", class: "human", displayName: "Kim", address: "kim@external", connectorBindings: [], prefs: { deliveryClass: "B" } }, home).ok).toBe(true);
    fs.rmSync(projectionPath(home), { force: true });
    expect((await make(await conversationServer(null, { frontDoor: true }), "auto")).row.returnRoute).toMatch(issued);
    expect(writeProjection(home).ok).toBe(true);
    // A seat named like an agent's that is a registered person's alias (person "sam", seat sam@team) keeps auto.
    expect(addHumanFragment({ entityId: "sam", class: "human", displayName: "Sam", address: "sam@external", connectorBindings: [], prefs: { deliveryClass: "B" } }, home).ok).toBe(true);
    process.env.OPENRIG_SESSION_NAME = "sam@team";
    expect((await make(await conversationServer(null, { frontDoor: true }), "auto")).row.returnRoute).toMatch(issued);
  });

  // The same front door's omitted route: a named route comes first, then a route the work the seat holds carries, then the
  // seat, as the last choice. A keyed conversation and a seatless front door keep theirs.
  it("gives a front door with a seat and no conversation key its seat for an omitted route too, after a route the work it holds carries", async () => {
    const seat = "claude-app@team";
    process.env.OPENRIG_SESSION_NAME = seat;
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const create = async (mcp: Awaited<ReturnType<typeof conversationServer>>, args: Record<string, unknown>) => {
      const created = await mcp.callTool({ name: "rig_queue_create", arguments: { destination: "dev-build@team", body: "Report alpha or beta", ...args } });
      expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
      return { row: repo.getById(createdId(created))!, data: created.structuredContent as Record<string, unknown> };
    };
    const front = await conversationServer(null, { frontDoor: true });
    for (const args of [{}, { returnRoute: "auto" }]) {
      const { row, data } = await create(front, args);
      expect(row).toMatchObject({ sourceSession: seat, returnRoute: seat, returnRouteBasis: "caller" });
      expect(data.returnRouteWhy).toContain(`this front door's seat, ${seat}`);
    }
    expect((await create(front, { returnRoute: "dev-qa@team" })).row).toMatchObject({ returnRoute: "dev-qa@team", returnRouteBasis: "named" });
    // Work the seat holds carries a route: an omitted route keeps that one, and the result says so.
    const held = await repo.create({ sourceSession: "lead@team", destinationSession: seat, body: "Carry this goal",
      returnRoute: "lead-conversation@team", returnRouteBasis: "named" });
    expect((await front.callTool({ name: "rig_queue_claim", arguments: { qitemId: held.qitemId } })).isError).toBeFalsy();
    const inherited = await create(front, {});
    expect(inherited.row).toMatchObject({ returnRoute: "lead-conversation@team", returnRouteBasis: "inherited" });
    expect(inherited.data.returnRouteWhy).toContain("keeps lead-conversation@team");
    // A keyed conversation's omitted route is still its issued address, and a seatless front door's is still none.
    const keyed = await create(await conversationServer("claude:conversation-1:4242", { frontDoor: true }), {});
    expect(keyed.row).toMatchObject({ sourceSession: seat, returnRouteBasis: "issued" });
    expect(keyed.row.returnRoute).toMatch(/^conversation-[0-9a-f]{12}@kernel$/);
    expect(keyed.data).not.toHaveProperty("returnRouteWhy");
    delete process.env.OPENRIG_SESSION_NAME;
    const seatless = await create(await conversationServer(null, { frontDoor: true }), {});
    expect(seatless.row.returnRoute ?? null).toBeNull();
    expect(seatless.data).not.toHaveProperty("returnRouteWhy");
  });

  it("keeps today's refusal for any other item, for another server's issued address, and for a server that isn't a conversation", async () => {
    delete process.env.OPENRIG_SESSION_NAME;
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const mine = await conversationServer(null);
    const other = await conversationServer(null);
    const created = await mine.callTool({ name: "rig_queue_create", arguments: { destination: "dev-build@team", body: "Report alpha or beta", returnRoute: "auto" } });
    const address = repo.getById(createdId(created))!.returnRoute!;
    const question = await repo.create({ sourceSession: "dev-build@team", destinationSession: address, body: "Which word?" });
    const elsewhere = await repo.create({ sourceSession: "dev-build@team", destinationSession: DESK, body: "For the desk" });
    const close = { state: "done", closureReason: "no-follow-on", resolution: "beta" };

    // An item addressed to a seat, not to this conversation's address: refused as before, and unchanged.
    const notMine = await mine.callTool({ name: "rig_queue_update", arguments: { qitemId: elsewhere.qitemId, ...close } });
    expect(notMine.isError).toBe(true);
    expect(JSON.stringify(notMine.content)).toContain("actor_required");
    expect(repo.getById(elsewhere.qitemId)?.state).toBe("pending");
    // Another server process wasn't issued that address.
    expect((await other.callTool({ name: "rig_queue_update", arguments: { qitemId: question.qitemId, ...close } })).isError).toBe(true);
    // A server that isn't a conversation's own (an HTTP server passes no conversation key) issues the address on create
    // but never acts as it.
    const shared = createMcpServer(new DaemonClient(url));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const http = new Client({ name: "shared", version: "1.0.0" });
    await shared.connect(serverTransport);
    await http.connect(clientTransport);
    closers.push(async () => { await http.close(); await shared.close(); });
    const sharedCreate = await http.callTool({ name: "rig_queue_create", arguments: { destination: "dev-build@team", body: "From a shared server", returnRoute: "auto" } });
    const sharedAddress = repo.getById(createdId(sharedCreate))!.returnRoute!;
    const sharedQuestion = await repo.create({ sourceSession: "dev-build@team", destinationSession: sharedAddress, body: "Which?" });
    expect((await http.callTool({ name: "rig_queue_update", arguments: { qitemId: sharedQuestion.qitemId, ...close } })).isError).toBe(true);
    expect(repo.getById(question.qitemId)?.state).toBe("pending");
    expect(repo.getById(sharedQuestion.qitemId)?.state).toBe("pending");
  });
});
