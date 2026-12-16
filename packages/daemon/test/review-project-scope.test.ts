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
import { ReviewGatherer } from "../src/domain/review/gather.js";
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

describe("GET /api/review/slice|mission/:name — catalog-project resolution", () => {
  it("resolves ?project=<id> against the catalog project's own missions root, not just the daemon's default workspace", async () => {
    // Legacy/default project — this is what the single startup-time SliceIndexer is wired to.
    const legacyWs = makeFixtureWorkspace();
    fixtures.push(legacyWs.root);
    writeFixtureSlice(legacyWs, "legacy-m", "01-legacy", { id: "OPR.LEGACY.1", intent: "Legacy default workspace slice." });

    // Catalog project "beta" — lives entirely outside the default workspace.
    const catalogRoot = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "review-catalog-")));
    fixtures.push(catalogRoot);
    const betaMissionsRoot = join(catalogRoot, "beta", "missions");
    fs.mkdirSync(betaMissionsRoot, { recursive: true });
    // A project root needs a recognized work-source file (README.md here) to
    // be usable, same as proof-project-scope.test.ts's project() fixture.
    fs.writeFileSync(join(catalogRoot, "beta", "README.md"), "# beta\n");
    const betaWs: FixtureWorkspace = {
      root: betaMissionsRoot,
      missionDir: (mission) => join(betaMissionsRoot, mission),
      sliceDir: (mission, slice) => join(betaMissionsRoot, mission, "slices", slice),
    };
    writeFixtureSlice(betaWs, "beta-m", "01-beta-only", { id: "OPR.BETA.1", intent: "Only exists in the beta catalog project." });
    fs.writeFileSync(join(catalogRoot, "workspace.yaml"), YAML.stringify({ projects: [{ id: "beta", root: "beta" }] }));

    const db = makeSchemaDb();
    const indexer = new SliceIndexer({ slicesRoot: legacyWs.root, additionalSliceRoots: [], dogfoodEvidenceRoot: null, db });
    const gatherer = new ReviewGatherer({ db, indexer, gitRepoPath: null, now: () => NOW });

    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("reviewGatherer" as never, gatherer);
      c.set("db" as never, db as never);
      c.set("settingsStore" as never, {
        resolveOne: (key: string) => ({ value: key === "workspace.root" ? catalogRoot : join(catalogRoot, "workspace.yaml") }),
      } as never);
      await next();
    });
    app.route("/api/review", reviewRoutes());

    // The default (unqualified) gatherer correctly has no knowledge of the beta-only slice.
    const unqualified = await app.request("/api/review/slice/01-beta-only");
    expect(unqualified.status).toBe(404);

    // ?project=beta must resolve against beta's own missions root; the route previously
    // consulted only the default-workspace indexer and 404'd instead of applying
    // proof.ts's selectedProject()/projectById() catalog resolution as /api/proof does.
    const qualified = await app.request("/api/review/slice/01-beta-only?project=beta");
    expect(qualified.status).toBe(200);
    const body = await qualified.json();
    expect(body.sliceId).toBe("OPR.BETA.1");
    expect(body.intent.text).toBe("Only exists in the beta catalog project.");

    db.close();
  });
});
