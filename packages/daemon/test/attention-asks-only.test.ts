// A cheap attention read for a polled needs-you badge: `kind=action` reads only the queue's asks and parks, and gives
// exactly the asks the full Feed gives for the same view; a view is applied before a row's further reads; a view naming
// no registered person answers at once. Real SQLite (all migrations), people registered in a temporary home, the real
// queue and the real attention route.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { setDefaultPerson } from "../src/domain/gateway/participants.js";
import { attentionRoutes } from "../src/routes/attention.js";
import type { AttentionRead } from "../src/attention-surface.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("the Feed's asks, read on their own for a badge", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let workspace: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "attention-asks-only-"));
    workspace = mkdtempSync(join(tmpdir(), "attention-asks-only-ws-"));
    vi.stubEnv("OPENRIG_HOME", home);
    mkdirSync(join(workspace, "a"), { recursive: true });
    writeFileSync(join(workspace, "workspace.yaml"), YAML.stringify({ projects: [{ id: "a", root: "./a" }] }));
    writeFileSync(join(workspace, "a", "project.yaml"), YAML.stringify({ metadata: { id: "a" } }));
    db = createAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    for (const entityId of ["nadia", "tomas"]) expect(addHumanFragment({
      entityId, class: "human", displayName: entityId, address: `${entityId}@external`,
      connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: `vault://slack/${entityId}`, role: "primary", handle: `U${entityId.toUpperCase()}` }],
      prefs: { deliveryClass: "B" },
    }, home)).toMatchObject({ ok: true });
    expect(setDefaultPerson("nadia", home).ok).toBe(true);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); db.close(); rmSync(home, { recursive: true, force: true }); rmSync(workspace, { recursive: true, force: true }); });

  const read = async (query = ""): Promise<AttentionRead> => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("queueRepo" as never, repo as never);
      c.set("settingsStore" as never, { resolveOne: (key: string) => ({ value: key === "workspace.root" ? workspace : join(workspace, "workspace.yaml") }) } as never);
      await next();
    });
    app.route("/api/attention", attentionRoutes());
    return await (await app.request(`/api/attention${query}`)).json() as AttentionRead;
  };
  const askTo = (destinationSession: string, summary: string) =>
    repo.create({ sourceSession: "orch-lead@r", destinationSession, body: `${summary} body`, summary, evidenceRef: "/fixture/ask", tags: ["project:a"], nudge: false });
  const parkOn = async (blockedOn: string, summary: string) => {
    const work = await repo.create({ sourceSession: "orch-lead@r", destinationSession: "designer@r", body: summary, summary, nudge: false });
    await repo.update({ qitemId: work.qitemId, actorSession: "designer@r", state: "blocked", blockedOn, summary, evidenceRef: "/fixture/park" } as never);
    return work;
  };
  const seed = async () => {
    await askTo("nadia@external", "Nadia's ask");
    await askTo("tomas@external", "Tomas's ask");
    // A registered person addressed as a seat: an ask to them by its classification.
    await askTo("tomas@kernel", "Tomas's ask at a seat");
    await askTo("human@host", "A bare human seat's ask");
    await parkOn("tomas@external", "Parked on Tomas");
    await parkOn("nadia@external", "Parked on Nadia");
    db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,body,summary,human_intent) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run("tomas-open-update", "2026-10-25T10:00:00Z", "2026-10-25T10:00:00Z", "worker@rig", "tomas@external", "pending", "routine", "Update", "Tomas's update", "update");
  };

  it("each ask carries its Needs you reference, the row's own ref: tag, also for a person addressed at a seat or parked on", async () => {
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, refCode: () => "NWX" });
    await seed();
    const asks = (await read("?kind=action&view=all")).items.filter((i) => i.kind === "action");
    // Every ask seeded: two to people, one to a person at a seat, two parked on people (the bare human seat's is the Feed's, not a person's).
    expect(asks.filter((i) => /^NWX-\d{4}$/.test(i.ref ?? "")).length).toBeGreaterThanOrEqual(5);
    expect(new Set(asks.map((i) => i.ref).filter(Boolean)).size).toBe(asks.filter((i) => i.ref).length);
  });

  it("kind=action gives exactly the full Feed's asks and perspective, in every view", async () => {
    await seed();
    for (const view of ["", "view=all", "view=default", "view=nadia", "view=tomas", "view=tomas%40external"]) {
      const full = await read(view ? `?${view}` : "");
      const asks = await read(`?kind=action${view ? `&${view}` : ""}`);
      expect(full.items.filter((i) => i.kind === "action").length).toBeGreaterThan(0);
      expect(asks.items).toEqual(full.items.filter((i) => i.kind === "action"));
      expect(asks.perspective).toEqual(full.perspective);
      // It says what it didn't read, and reads none of it.
      expect(asks.sources).toContainEqual(expect.objectContaining({ source: "kind", state: "partial" }));
      expect(asks.sources.map((s) => s.source)).not.toContain("queue updates");
      // kind=update gives the rest.
      const updates = await read(`?kind=update${view ? `&${view}` : ""}`);
      expect(updates.items).toEqual(full.items.filter((i) => i.kind === "update"));
    }
    // Tomas's view counts her seat-addressed ask and the row parked on her.
    const tomas = (await read("?kind=action&view=tomas")).items.map((i) => i.summary).sort();
    expect(tomas).toEqual(["Parked on Tomas", "Tomas's ask", "Tomas's ask at a seat"]);
  });

  it("any other kind reads the whole Feed, as no kind does", async () => {
    await seed();
    const full = await read();
    const other = await read("?kind=everything");
    expect(other.items).toEqual(full.items);
    expect(other.sources.map((s) => s.source)).toEqual(full.sources.map((s) => s.source));
  });

  it("a view reads no further into a row outside it", async () => {
    await seed();
    const revisions = vi.spyOn(repo, "decisionRevision");
    const tomas = await read("?kind=action&view=tomas");
    expect(revisions).toHaveBeenCalledTimes(tomas.items.length);
    // A row outside the view, opened by id, is still read in full.
    const nadia = (await read("?kind=action")).items.find((i) => i.summary === "Nadia's ask")!;
    const opened = await read(`?kind=action&view=tomas&item=${encodeURIComponent(nadia.id)}`);
    expect(opened.detail?.item).toEqual(nadia);
    expect(opened.items.map((i) => i.id)).not.toContain(nadia.id);
  });

  it("a view naming no registered person answers at once, with its perspective and no items", async () => {
    await seed();
    const listed = vi.spyOn(repo, "listAttention");
    const r = await read("?view=ana");
    expect(listed).not.toHaveBeenCalled();
    expect(r.items).toEqual([]);
    expect(r.perspective).toEqual({ viewing: null, basis: "unknown", requested: "ana", defaultSource: "chosen",
      actingAs: { person: "nadia@external", authority: "primary-user" } });
    expect(r.sources).toEqual([expect.objectContaining({ source: "view", state: "available" })]);
    expect(await read("?kind=action&view=ana")).toMatchObject({ items: [], perspective: r.perspective });
    // An item opened by id is shown in full whatever the view, so that read still happens.
    const nadia = (await read()).items.find((i) => i.summary === "Nadia's ask")!;
    expect((await read(`?view=ana&item=${encodeURIComponent(nadia.id)}`)).detail?.item).toEqual(nadia);
  });
});
