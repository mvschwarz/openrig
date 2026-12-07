import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { seatRoutes } from "../src/routes/seat.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// #4490: the seat's wake window setting, off by default: read and set through /api/seat/wake-window/:seatRef, with the
// actor from the transport header (an ordinary terminal is unattributed), the time, and an optional reason.

describe("a seat's wake window setting", () => {
  let db: Database.Database;
  let app: Hono;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    const rigs = new RigRepository(db);
    const node = rigs.addNode(rigs.createRig("demo").id, "writer", { runtime: "claude-code" });
    const registry = new SessionRegistry(db);
    registry.updateStatus(registry.registerSession(node.id, "writer@demo").id, "running");
    const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name), async () => {});
    app = new Hono();
    app.use(async (c, next) => { c.set("tmuxAdapter" as never, { deliveryGuard: guard } as never); await next(); });
    app.route("/api/seat", seatRoutes);
  });
  afterEach(() => db.close());

  const get = async () => (await app.request("/api/seat/wake-window/writer%40demo")).json();
  const post = (body: unknown, sender?: string) => app.request("/api/seat/wake-window/writer%40demo", {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(sender ? { "x-openrig-session": sender } : {}) },
  });

  it("is off by default", async () => {
    expect(await get()).toMatchObject({ ok: true, session: "writer@demo", windowSeconds: 0, actor: null });
  });

  it("is set in whole seconds with a reason, recorded with who set it, and 0 turns it off", async () => {
    const set = await post({ seconds: 3, reason: "bursts of handoffs" });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ ok: true, windowSeconds: 3, reason: "bursts of handoffs", actor: "unattributed (no seat identity)" });
    expect(await get()).toMatchObject({ windowSeconds: 3 });
    expect(db.prepare("SELECT window_ms FROM seat_wake_window").pluck().get()).toBe(3000);
    const off = await post({ seconds: 0, reason: "back to one wake per row" });
    expect(await off.json()).toMatchObject({ ok: true, windowSeconds: 0, reason: "back to one wake per row" });
  });

  it("is set and turned off without a reason, still recording who and when", async () => {
    const set = await post({ seconds: 4 }, "writer@demo");
    expect(set.status).toBe(200);
    const setBody = await set.json();
    expect(setBody).toMatchObject({ ok: true, windowSeconds: 4, actor: "writer@demo", reason: null });
    expect(Number.isNaN(Date.parse(setBody.changedAt))).toBe(false);
    expect(await get()).toMatchObject({ windowSeconds: 4, actor: "writer@demo", reason: null, changedAt: setBody.changedAt });
    const off = await post({ seconds: 0 });
    expect(off.status).toBe(200);
    const offBody = await off.json();
    expect(offBody).toMatchObject({ ok: true, windowSeconds: 0, actor: "unattributed (no seat identity)", reason: null });
    expect(Number.isNaN(Date.parse(offBody.changedAt))).toBe(false);
    expect(db.prepare("SELECT window_ms, actor, reason FROM seat_wake_window").get())
      .toEqual({ window_ms: 0, actor: "unattributed (no seat identity)", reason: null });
  });

  it("records a blank or null reason as no reason", async () => {
    expect(await (await post({ seconds: 2, reason: " " })).json()).toMatchObject({ ok: true, windowSeconds: 2, reason: null });
    expect(await (await post({ seconds: 3, reason: null })).json()).toMatchObject({ ok: true, windowSeconds: 3, reason: null });
  });

  it("records the seat named by the transport's identity header as who set it", async () => {
    const set = await post({ seconds: 5, reason: "my bursts" }, "writer@demo");
    expect(await set.json()).toMatchObject({ ok: true, windowSeconds: 5, actor: "writer@demo" });
    expect(await get()).toMatchObject({ windowSeconds: 5, actor: "writer@demo", reason: "my bursts" });
  });

  it.each([
    [{ seconds: 21, reason: "too long" }, "invalid_wake_window"],
    [{ seconds: 1.5, reason: "not whole" }, "invalid_wake_window"],
    [{ seconds: -1, reason: "negative" }, "invalid_wake_window"],
    [{ seconds: 3, reason: 5 }, "invalid_wake_window"],
    [{ seconds: "3", reason: "a string" }, "invalid_wake_window"],
  ])("refuses %j and leaves the seat off", async (body, code) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, code });
    expect(await get()).toMatchObject({ windowSeconds: 0 });
  });

  it("an unknown seat is refused", async () => {
    const res = await app.request("/api/seat/wake-window/nobody%40demo");
    expect(res.status).toBe(404);
  });
});
