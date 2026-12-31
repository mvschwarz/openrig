// An option's then (one line on what happens next if the person picks it) is kept from create to read, through the daemon's routes,
// and a question set without one is stored exactly as before.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("an option's then, from create to read", () => {
  let db: Database.Database;
  let home: string;
  let app: Hono;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "question-then-"));
    vi.stubEnv("OPENRIG_HOME", home);
    db = createAllMigrationsTestDb();
    const bus = new EventBus(db);
    const repo = new QueueRepository(db, bus, { validateRig: () => true });
    app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never); await next(); });
    app.route("/api/queue", queueRoutes());
  });
  afterEach(() => { vi.unstubAllEnvs(); db.close(); rmSync(home, { recursive: true, force: true }); });

  const create = async (qitemId: string, options: unknown[]) => app.request("/api/queue/create", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ qitemId, sourceSession: "support@team", destinationSession: "maya@external", summary: "Refund window", body: "Pick one.",
      humanIntent: "decision", humanQuestions: [{ id: "window", question: "Which refund window?", options }] }),
  });
  const read = async (qitemId: string) => (await (await app.request(`/api/queue/${qitemId}`)).json()) as { humanQuestions?: Array<{ options: Array<Record<string, unknown>> }> };

  it("keeps each option's then, trimmed, after its other fields; an option without one has no then", async () => {
    const res = await create("qitem-then-1", [
      { id: "keep", label: "Keep 30 days", recommended: true, then: " Support keeps answering refunds the way it does now. " },
      { id: "short", label: "Move to 14 days" },
    ]);
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    const options = (await read("qitem-then-1")).humanQuestions?.[0]?.options;
    expect(options).toEqual([
      { id: "keep", label: "Keep 30 days", recommended: true, then: "Support keeps answering refunds the way it does now." },
      { id: "short", label: "Move to 14 days" },
    ]);
    expect(Object.keys(options![0]!)).toEqual(["id", "label", "recommended", "then"]);
  });

  it("refuses a then over one line's length, and writes nothing", async () => {
    const res = await create("qitem-then-2", [{ id: "a", label: "A", then: "x".repeat(161) }, { id: "b", label: "B" }]);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("then is over 160 characters");
    expect((await app.request("/api/queue/qitem-then-2")).status).toBe(404);
  });

  it("a question set without then is stored exactly as before", async () => {
    await create("qitem-then-3", [{ id: "a", label: "A", recommended: true }, { id: "b", label: "B" }]);
    const row = db.prepare("SELECT human_questions FROM queue_items WHERE qitem_id = ?").get("qitem-then-3") as { human_questions: string };
    expect(row.human_questions).toBe('[{"id":"window","question":"Which refund window?","options":[{"id":"a","label":"A","recommended":true},{"id":"b","label":"B"}]}]');
  });
});
