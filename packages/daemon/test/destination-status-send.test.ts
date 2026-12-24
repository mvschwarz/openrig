import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { transportRoutes } from "../src/routes/transport.js";
import { createDaemon } from "../src/startup.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("send destination status preserves the message without forwarding", () => {
  const databases: ReturnType<typeof createDb>[] = [];
  afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0)) db.close(); });

  function fixture(status: "missing" | "archived" | "hosted" | "unknown", available: boolean) {
    const db = createAllMigrationsTestDb(); databases.push(db);
    const outbox = new OutboxHandler(db);
    const destination = "reader@status-target";
    const send = vi.fn(async () => ({ ok: true, sessionName: destination, outcome: "delivered", sent: true }));
    const transport = { resolveSessions: vi.fn(async () => available
      ? { ok: true, sessions: [{ sessionName: destination, rigName: "status-target", nodeLogicalId: "reader" }] }
      : { ok: false, code: "not_found", error: "No session resolved" }), send };
    const advisory = { code: "destination_status", status, destinationSession: destination,
      message: status === "hosted" ? "Valid hosted member; reads the queue without a pane."
        : status === "unknown" ? "Destination status unknown: registry unavailable."
        : status === "archived" ? "Rig status-target is archived; no live seat by this name."
        : "No live seat by this name on this daemon." };
    const destinationAdvisory = vi.fn(() => advisory);
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("db" as never, db as never);
      c.set("sessionTransport" as never, transport as never);
      c.set("outboxHandler" as never, outbox as never);
      c.set("queueRepo" as never, { destinationAdvisory } as never);
      await next();
    });
    app.route("/api/transport", transportRoutes());
    const post = (extra: Record<string, unknown> = {}) => app.request("/api/transport/send", { method: "POST", headers: {
      "Content-Type": "application/json", "X-OpenRig-Session": "sender@status-source",
    }, body: JSON.stringify({ session: destination, text: "keep this message", exactText: "keep this message", ...extra }) });
    return { db, outbox, destination, send, post, advisory, transport, destinationAdvisory };
  }

  it.each(["missing", "archived", "hosted", "unknown"] as const)("records a %s target without claiming delivery", async status => {
    const f = fixture(status, false);
    const response = await f.post();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ok: true, outcome: "recorded", sent: false, persisted: true,
      destinationStatus: expect.objectContaining({ status, message: f.advisory.message }) });
    expect(body.outboxIds).toHaveLength(1);
    expect(f.outbox.getById(body.outboxIds[0])).toMatchObject({ destinationSession: f.destination,
      body: "keep this message", deliveryState: "failed", deliveredAt: null });
    expect(f.send).not.toHaveBeenCalled();
  });

  it("keeps an ambiguous resolution without consulting destination registries or recording a send", async () => {
    const f = fixture("unknown", false);
    f.transport.resolveSessions.mockResolvedValue({ ok: false, code: "ambiguous", error: "Two seats resolved" } as never);
    const record = vi.spyOn(f.outbox, "record");
    const response = await f.post();
    expect(response.status).toBe(409);
    expect(await response.json()).not.toHaveProperty("destinationStatus");
    expect(f.destinationAdvisory).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("reports unconfirmed storage when the outbox write fails", async () => {
    const f = fixture("missing", false);
    vi.spyOn(f.outbox, "record").mockImplementation(() => { throw new Error("fixture storage unavailable"); });
    const response = await f.post();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, outcome: "unconfirmed", persisted: null, sent: false });
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    { submitOnly: true },
    { expectedIdentity: { nodeId: "node", sessionName: "reader@status-target", runtime: "codex", nativeId: "native" } },
  ])("preserves a constrained request's unresolved-target result (%j)", async constraint => {
    const f = fixture("missing", false);
    const record = vi.spyOn(f.outbox, "record");
    const response = await f.post(constraint);
    expect(response.status).toBe(404);
    expect(await response.json()).not.toHaveProperty("outcome", "recorded");
    expect(record).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  // Red before: a send that came from another machine (rig send --host, or a relay), whose caller had already chosen this one,
  // was told "If this names another host, pass --host." The whole daemon in-process, with its real advisory; no tmux server.
  it("a send from another machine isn't told to pass --host; a local one still is", async () => {
    const daemon = await createDaemon({ cmuxFactory: async () => { throw Object.assign(new Error("no socket"), { code: "ENOENT" }); }, tmuxExec: async () => "" });
    const { app, deps } = daemon;
    try {
      const send = async (extra: Record<string, unknown>) => {
        const res = await app.request("/api/transport/send", { method: "POST",
          headers: { "content-type": "application/json", "x-openrig-session": "sender@status-source" },
          body: JSON.stringify({ session: "reader@absent-rig", text: "keep this message", ...extra }) });
        expect(res.status).toBe(200);
        return await res.json() as { outcome?: string; sent?: boolean; destinationStatus?: { status?: string; message?: string } };
      };
      const relayed = await send({ fromAnotherHost: true });
      expect(relayed).toMatchObject({ outcome: "recorded", sent: false, destinationStatus: { status: "missing" } });
      expect(relayed.destinationStatus?.message).toContain("No local rig absent-rig; no live seat by this name on this daemon. The row keeps the exact destination.");
      expect(relayed.destinationStatus?.message).not.toContain("--host");
      const local = await send({});
      expect(local.destinationStatus?.message).toContain("The row keeps the exact destination. If this names another host, pass --host.");
    } finally {
      vi.restoreAllMocks(); daemon.eventLoopMonitor.stop(); daemon.contextMonitor.stop();
      deps.seatActivityService?.stop(); daemon.db.close();
    }
  });

  it.each(["hosted", "unknown"] as const)("does not block supported %s delivery", async status => {
    const f = fixture(status, true);
    const response = await f.post(); const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ok: true, sent: true });
    expect(body).not.toHaveProperty("destinationStatus");
    expect(f.destinationAdvisory).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledWith(f.destination, "keep this message", expect.anything());
  });
});
