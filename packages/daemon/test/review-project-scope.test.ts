// Regression test for the Mission Control dashboard catalog-project gap:
// /api/review/slice/:name and /api/review/mission/:name only read the daemon's single default
// SliceIndexer/ReviewGatherer; they ignore ?project=<id> entirely, unlike
// proof.ts's selectedProject()/projectById() catalog resolution.
import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import YAML from "yaml";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { rigArchiveSchema } from "../src/db/migrations/042_rig_archive.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { ReviewGatherer, type ReviewParticipants } from "../src/domain/review/gather.js";
import { reviewRoutes } from "../src/routes/review.js";
import { makeFixtureWorkspace, writeFixtureSlice, type FixtureWorkspace } from "./review-fixtures.js";

const NOW = "2026-07-04T12:00:00.000Z";
const fixtures: string[] = [];
afterEach(() => { for (const p of fixtures.splice(0)) fs.rmSync(p, { recursive: true, force: true }); });

function makeSchemaDb(): Database.Database {
  const db = createDb(":memory:");
  migrate(db, [
    coreSchema, bindingsSessionsSchema, rigArchiveSchema, eventsSchema,
    streamItemsSchema, queueItemsSchema, queueTransitionsSchema,
    missionControlActionsSchema, queueItemSummarySchema,
  ]);
  return db;
}

type ProjectScopeFixtureOptions = {
  participants?: ReviewParticipants;
  now?: () => string;
  includeAlias?: boolean;
  mirrorBetaInDefault?: boolean;
};

function makeApp(opts: ProjectScopeFixtureOptions = {}) {
  const legacyWs = makeFixtureWorkspace();
  fixtures.push(legacyWs.root);
  writeFixtureSlice(legacyWs, "legacy-m", "01-legacy", { id: "OPR.LEGACY.1", intent: "Legacy default workspace slice." });
  if (opts.mirrorBetaInDefault) {
    writeFixtureSlice(legacyWs, "beta-m", "01-beta-only", { id: "OPR.BETA.1", intent: "Only exists in the beta catalog project." });
  }

  const catalogRoot = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "review-catalog-")));
  fixtures.push(catalogRoot);
  const betaMissionsRoot = join(catalogRoot, "beta", "missions");
  fs.mkdirSync(betaMissionsRoot, { recursive: true });
  fs.writeFileSync(join(catalogRoot, "beta", "README.md"), "# beta\n");
  const betaWs: FixtureWorkspace = {
    root: betaMissionsRoot,
    missionDir: (mission) => join(betaMissionsRoot, mission),
    sliceDir: (mission, slice) => join(betaMissionsRoot, mission, "slices", slice),
  };
  writeFixtureSlice(betaWs, "beta-m", "01-beta-only", { id: "OPR.BETA.1", intent: "Only exists in the beta catalog project." });
  const projects = [
    { id: "beta", root: "beta" },
    ...(opts.includeAlias ? [{ id: "beta-alias", root: "beta" }] : []),
  ];
  fs.writeFileSync(join(catalogRoot, "workspace.yaml"), YAML.stringify({ projects }));

  const db = makeSchemaDb();
  const indexer = new SliceIndexer({ slicesRoot: legacyWs.root, additionalSliceRoots: [], dogfoodEvidenceRoot: null, db });
  const gatherer = new ReviewGatherer({
    db,
    indexer,
    gitRepoPath: null,
    now: opts.now ?? (() => NOW),
    participants: opts.participants,
  });

  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("reviewGatherer" as never, gatherer);
    c.set("db" as never, db as never);
    c.set("settingsStore" as never, {
      resolveOne: (key: string) => ({ value: key === "workspace.root" ? catalogRoot : join(catalogRoot, "workspace.yaml") }),
    } as never);
    c.set("proofSourceWatch" as never, {
      observation: () => ({ state: "watching", revision: "default-watch" }),
    } as never);
    await next();
  });
  app.route("/api/review", reviewRoutes());

  function insertQitem(row: {
    id: string;
    dest: string;
    tags: string[];
    state?: string;
    summary?: string;
    tier?: string | null;
  }) {
    db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, tags, body, summary)
       VALUES (?, ?, ?, 'src@test', ?, ?, 'routine', ?, ?, 'body', ?)`,
    ).run(row.id, NOW, NOW, row.dest, row.state ?? "in-progress", row.tier ?? null, JSON.stringify(row.tags), row.summary ?? row.id);
  }

  return { app, db, insertQitem };
}

function needIds(body: any): string[] {
  return body.needsYou.items.map((i: { qitemId: string }) => i.qitemId).sort();
}

function agentSessions(body: any): string[] {
  return body.agents.rows.map((r: { sessionName: string }) => r.sessionName).sort();
}

describe("GET /api/review/slice|mission/:name — catalog-project resolution", () => {
  it("resolves ?project=<id> against the catalog project's own missions root, not just the daemon's default workspace", async () => {
    const { app, db } = makeApp();
    const unqualified = await app.request("/api/review/slice/01-beta-only");
    expect(unqualified.status).toBe(404);

    const qualified = await app.request("/api/review/slice/01-beta-only?project=beta");
    expect(qualified.status).toBe(200);
    const body = await qualified.json();
    expect(body.sliceId).toBe("OPR.BETA.1");
    expect(body.intent.text).toBe("Only exists in the beta catalog project.");

    db.close();
  });

  it("drops only different-project rows from NEEDS YOU and agents, preserving untagged and default reads", async () => {
    const { app, db, insertQitem } = makeApp({
      mirrorBetaInDefault: true,
      participants: { isPerson: (address) => address.endsWith("@human"), isSharedChannel: () => false },
    });
    insertQitem({ id: "q-other-human", dest: "other@human", tags: ["project:alpha", "slice:01-beta-only"] });
    insertQitem({ id: "q-same-human", dest: "same@human", tags: ["project:beta", "slice:01-beta-only"] });
    insertQitem({ id: "q-untagged-human", dest: "untagged@human", tags: ["slice:01-beta-only"] });
    insertQitem({ id: "q-other-agent", dest: "other-agent@seat", tags: ["project:alpha", "slice:01-beta-only"] });
    insertQitem({ id: "q-same-agent", dest: "same-agent@seat", tags: ["project:beta", "slice:01-beta-only"] });
    insertQitem({ id: "q-untagged-agent", dest: "untagged-agent@seat", tags: ["slice:01-beta-only"] });

    const defaultBody = await (await app.request("/api/review/slice/01-beta-only")).json();
    expect(needIds(defaultBody)).toEqual(["q-other-human", "q-same-human", "q-untagged-human"]);
    expect(agentSessions(defaultBody)).toEqual(["other-agent@seat", "same-agent@seat", "untagged-agent@seat"]);

    const scopedBody = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(needIds(scopedBody)).toEqual(["q-same-human", "q-untagged-human"]);
    expect(agentSessions(scopedBody)).toEqual(["same-agent@seat", "untagged-agent@seat"]);

    db.close();
  });

  it("preserves participants, default-only source observation, and the live now function across reads", async () => {
    const peopleSeen: string[] = [];
    let tick = 0;
    const { app, db, insertQitem } = makeApp({
      mirrorBetaInDefault: true,
      now: () => new Date(Date.UTC(2026, 6, 4, 12, 0, tick++)).toISOString(),
      participants: {
        isPerson: (address) => { peopleSeen.push(address); return address === "sarah@host"; },
        isSharedChannel: () => false,
      },
    });
    insertQitem({ id: "q-participant", dest: "sarah@host", tags: ["project:beta", "slice:01-beta-only"] });

    const first = await (await app.request("/api/review/slice/01-beta-only")).json();
    const defaultParticipantCalls = peopleSeen.length;
    const scoped = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    const scopedParticipantCalls = peopleSeen.length;
    const second = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();

    expect(first.sourceObservation).toEqual({ state: "watching", revision: "default-watch" });
    expect(scoped.sourceObservation).toEqual({ state: "unavailable", revision: "unverified" });
    expect(scopedParticipantCalls).toBeGreaterThan(defaultParticipantCalls);
    expect(peopleSeen).toContain("sarah@host");
    expect(scoped.composedAt).not.toBe(second.composedAt);
    expect(second.composedAt).toMatch(/^2026-07-04T12:00:/);

    db.close();
  });

  it("keeps project ids distinct in the gatherer cache when they share a missions root", async () => {
    const { app, db, insertQitem } = makeApp({ includeAlias: true });
    insertQitem({ id: "q-beta", dest: "beta-agent@seat", tags: ["project:beta", "slice:01-beta-only"] });
    insertQitem({ id: "q-beta-alias", dest: "alias-agent@seat", tags: ["project:beta-alias", "slice:01-beta-only"] });

    const betaBody = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    const aliasBody = await (await app.request("/api/review/slice/01-beta-only?project=beta-alias")).json();
    expect(agentSessions(betaBody)).toEqual(["beta-agent@seat"]);
    expect(agentSessions(aliasBody)).toEqual(["alias-agent@seat"]);

    db.close();
  });
});
