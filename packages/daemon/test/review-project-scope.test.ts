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
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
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
    missionControlActionsSchema, queueItemSummarySchema, workflowInstancesSchema,
  ]);
  return db;
}

type ProjectScopeFixtureOptions = {
  participants?: ReviewParticipants;
  now?: () => string;
  includeAlias?: boolean;
  mirrorBetaInDefault?: boolean;
  betaAliases?: string[];
  additionalProjects?: Array<{ id: string; aliases?: string[] }>;
};

function makeApp(opts: ProjectScopeFixtureOptions = {}) {
  const legacyWs = makeFixtureWorkspace();
  fixtures.push(legacyWs.root);
  writeFixtureSlice(legacyWs, "legacy-m", "01-legacy", { id: "OPR.LEGACY.1", intent: "Legacy default workspace slice." });
  if (opts.mirrorBetaInDefault) {
    writeFixtureSlice(legacyWs, "beta-m", "01-beta-only", {
      id: "OPR.BETA.1",
      intent: "Only exists in the beta catalog project.",
      specApprovedBy: "lead@rig",
      specApprovedAt: NOW,
      prd: { prdBody: "Beta PRD body." },
    });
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
  writeFixtureSlice(betaWs, "beta-m", "01-beta-only", {
    id: "OPR.BETA.1",
    intent: "Only exists in the beta catalog project.",
    specApprovedBy: "lead@rig",
    specApprovedAt: NOW,
    prd: { prdBody: "Beta PRD body." },
  });
  const setBetaAliases = (aliases: string[]) => {
    fs.writeFileSync(join(catalogRoot, "beta", "project.yaml"), YAML.stringify({ id: "beta", aliases }));
  };
  if (opts.betaAliases) setBetaAliases(opts.betaAliases);
  const projects = [
    { id: "beta", root: "beta", aliases: opts.betaAliases },
    ...(opts.includeAlias ? [{ id: "beta-alias", root: "beta", aliases: undefined as string[] | undefined }] : []),
    ...(opts.additionalProjects ?? []).map((project) => {
      const root = join(catalogRoot, project.id);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(join(root, "README.md"), `# ${project.id}\n`);
      if (project.aliases) {
        fs.writeFileSync(join(root, "project.yaml"), YAML.stringify({ id: project.id, aliases: project.aliases }));
      }
      return { id: project.id, root: project.id, aliases: project.aliases };
    }),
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

  return { app, db, insertQitem, setBetaAliases, catalogRoot };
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

  it("includes resolved former-id aliases in both scoped queue reads", async () => {
    const { app, db, insertQitem } = makeApp({ betaAliases: ["legacy-beta"] });
    insertQitem({ id: "q-legacy-human", dest: "human@external", tags: ["project:legacy-beta", "slice:01-beta-only"] });
    insertQitem({ id: "q-legacy-agent", dest: "legacy-agent@seat", tags: ["project:legacy-beta", "slice:01-beta-only"] });

    const body = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(needIds(body)).toEqual(["q-legacy-human"]);
    expect(agentSessions(body)).toEqual(["legacy-agent@seat"]);

    db.close();
  });

  it("does not accept a declared alias that is another project's current id", async () => {
    const { app, db, insertQitem } = makeApp({ betaAliases: ["alpha"], additionalProjects: [{ id: "alpha" }] });
    insertQitem({ id: "q-current-owner-human", dest: "human@external", tags: ["project:alpha", "slice:01-beta-only"] });
    insertQitem({ id: "q-current-owner-agent", dest: "current-agent@seat", tags: ["project:alpha", "slice:01-beta-only"] });

    const body = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(needIds(body)).toEqual([]);
    expect(agentSessions(body)).toEqual([]);

    db.close();
  });

  it("does not accept an alias declared by two catalog projects", async () => {
    const { app, db, insertQitem } = makeApp({ betaAliases: ["shared"], additionalProjects: [{ id: "gamma", aliases: ["shared"] }] });
    insertQitem({ id: "q-ambiguous-human", dest: "human@external", tags: ["project:shared", "slice:01-beta-only"] });
    insertQitem({ id: "q-ambiguous-agent", dest: "ambiguous-agent@seat", tags: ["project:shared", "slice:01-beta-only"] });

    const body = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(needIds(body)).toEqual([]);
    expect(agentSessions(body)).toEqual([]);

    db.close();
  });

  it("includes a row when any project token is in the accepted set", async () => {
    const { app, db, insertQitem } = makeApp({ betaAliases: ["previous-beta"] });
    insertQitem({ id: "q-mixed-human", dest: "human@external", tags: ["project:unrelated", "project:previous-beta", "slice:01-beta-only"] });
    insertQitem({ id: "q-mixed-agent", dest: "mixed-agent@seat", tags: ["project:unrelated", "project:previous-beta", "slice:01-beta-only"] });

    const body = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(needIds(body)).toEqual(["q-mixed-human"]);
    expect(agentSessions(body)).toEqual(["mixed-agent@seat"]);

    db.close();
  });

  it("refreshes scoped aliases when the project manifest changes", async () => {
    const { app, db, insertQitem, setBetaAliases } = makeApp({ betaAliases: ["legacy-beta"] });
    insertQitem({ id: "q-new-alias-human", dest: "human@external", tags: ["project:fresh-beta", "slice:01-beta-only"] });
    insertQitem({ id: "q-new-alias-agent", dest: "fresh-agent@seat", tags: ["project:fresh-beta", "slice:01-beta-only"] });

    const before = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(needIds(before)).toEqual([]);
    expect(agentSessions(before)).toEqual([]);

    setBetaAliases(["legacy-beta", "fresh-beta"]);
    const after = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(needIds(after)).toEqual(["q-new-alias-human"]);
    expect(agentSessions(after)).toEqual(["fresh-agent@seat"]);

    db.close();
  });
});

describe("GET /api/review/slice?project= — scoped predicate isolation (workflow exceptions, active rows, approval audits)", () => {
  it("excludes a foreign project's workflow exception from a scoped slice read; keeps same-project, untagged and unscoped reads", async () => {
    const { app, db, insertQitem } = makeApp({ mirrorBetaInDefault: true });
    const insertInstance = (id: string, frontier: string[]) =>
      db.prepare(
        `INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, current_frontier_json)
         VALUES (?, 'review-flow', '1', 'src@test', ?, 'failed', ?)`,
      ).run(id, NOW, JSON.stringify(frontier));
    insertInstance("wf-alpha", []);
    insertInstance("wf-beta", ["qp-beta-packet"]);
    insertInstance("wf-untagged", []);
    insertQitem({ id: "qp-beta-packet", dest: "worker@seat", tags: ["project:beta", "slice:01-beta-only"] });
    insertQitem({ id: "wx-alpha", dest: "lead@rig", tags: ["workflow-exception", "instance:wf-alpha", "project:alpha"], state: "pending" });
    insertQitem({ id: "wx-beta", dest: "lead@rig", tags: ["workflow-exception", "instance:wf-beta", "project:beta"], state: "pending" });
    insertQitem({ id: "wx-untagged", dest: "lead@rig", tags: ["workflow-exception", "instance:wf-untagged"], state: "pending" });

    const instanceIds = (body: any): string[] =>
      body.needsYou.items
        .map((i: { workflow?: { instanceId?: string } }) => i.workflow?.instanceId)
        .filter((v: unknown): v is string => typeof v === "string")
        .sort();

    const scoped = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(instanceIds(scoped)).toEqual(["wf-beta", "wf-untagged"]);

    const unscoped = await (await app.request("/api/review/slice/01-beta-only")).json();
    expect(instanceIds(unscoped)).toEqual(["wf-alpha", "wf-beta", "wf-untagged"]);

    db.close();
  });

  it("uses a failed workflow's stored scope when its exception item is closed and its frontier is empty", async () => {
    const { app, db, insertQitem } = makeApp({ mirrorBetaInDefault: true });
    db.prepare("ALTER TABLE workflow_instances ADD COLUMN scope_json TEXT").run();
    const insertInstance = (id: string, project: string) =>
      db.prepare(
        `INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, current_frontier_json, scope_json)
         VALUES (?, 'review-flow', '1', 'src@test', ?, 'failed', '[]', ?)`,
      ).run(id, NOW, JSON.stringify({ project }));
    insertInstance("wf-alpha-stale", "alpha");
    insertInstance("wf-beta-stale", "beta");
    insertQitem({ id: "wx-alpha-closed", dest: "lead@rig", tags: ["workflow-exception", "instance:wf-alpha-stale", "project:alpha"], state: "done" });

    const scoped = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    const instanceIds = scoped.needsYou.items
      .map((i: { workflow?: { instanceId?: string } }) => i.workflow?.instanceId)
      .filter((v: unknown): v is string => typeof v === "string");
    expect(instanceIds).toEqual(["wf-beta-stale"]);

    db.close();
  });

  it("does not let a foreign project's active row on a colliding slice name flip the scoped phase to building", async () => {
    const { app, db, insertQitem } = makeApp({ mirrorBetaInDefault: true });
    insertQitem({ id: "q-alpha-collide", dest: "worker@seat", tags: ["project:alpha", "slice:01-beta-only"] });

    const scoped = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(scoped.phase).toBe("spec");

    const unscoped = await (await app.request("/api/review/slice/01-beta-only")).json();
    expect(unscoped.phase).toBe("building");

    db.close();
  });

  it("verifies a scoped slice's approval stamp only against audit rows from the same missions root; unscoped keeps matching by scope identity", async () => {
    const { app, db, catalogRoot } = makeApp({ mirrorBetaInDefault: true });
    const insertAudit = (id: string, missionsRoot: string) =>
      db.prepare(
        `INSERT INTO mission_control_actions (action_id, action_verb, actor_session, acted_at, audit_notes_json)
         VALUES (?, 'approve', 'lead@rig', ?, ?)`,
      ).run(
        id,
        NOW,
        JSON.stringify({
          kind: "scope-approval",
          scope_tier: "slice",
          approval_scope: "spec",
          scope_id: "OPR.BETA.1",
          scope_path: "beta-m/slices/01-beta-only",
          missions_root: missionsRoot,
        }),
      );
    insertAudit("audit-alpha", join(catalogRoot, "alpha", "missions"));

    const scopedForeign = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(scopedForeign.plan.lock.auditVerified).toBe(false);

    const unscoped = await (await app.request("/api/review/slice/01-beta-only")).json();
    expect(unscoped.plan.lock.auditVerified).toBe(true);

    insertAudit("audit-beta", join(catalogRoot, "beta", "missions"));
    const scopedSame = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(scopedSame.plan.lock.auditVerified).toBe(true);

    db.close();
  });
});

describe("scoped approval audit — exact decoded identity match", () => {
  let seatDb: Database.Database | undefined;
  afterEach(() => { seatDb?.close(); seatDb = undefined; });

  function auditJson(over: Record<string, unknown>): string {
    return JSON.stringify({ kind: "scope-approval", scope_tier: "slice", approval_scope: "spec", ...over });
  }

  function insertAudit(db: Database.Database, id: string, notes: string): void {
    db.prepare(
      `INSERT INTO mission_control_actions (action_id, action_verb, actor_session, acted_at, audit_notes_json)
       VALUES (?, 'approve', 'lead@rig', ?, ?)`,
    ).run(id, NOW, notes);
  }

  function clearAudits(db: Database.Database): void {
    db.prepare("DELETE FROM mission_control_actions").run();
  }

  it("does not verify when the audit root differs only by a LIKE-wildcard character from the selected root", async () => {
    const { app, db, catalogRoot } = makeApp({ additionalProjects: [{ id: "te_am" }] });
    const teamRoot = join(catalogRoot, "te_am", "missions");
    writeFixtureSlice(
      { root: teamRoot, missionDir: (m) => join(teamRoot, m), sliceDir: (m, s) => join(teamRoot, m, "slices", s) },
      "m",
      "01-x",
      { id: "OPR.TEAM.1", specApprovedBy: "lead@rig", specApprovedAt: NOW, prd: { prdBody: "team body." } },
    );
    // `_` in the selected root is a single-char wildcard in SQL LIKE: with the old LIKE
    // comparison this audit (from teXam) would stand in for te_am's own.
    insertAudit(db, "audit-wild", auditJson({ scope_id: "OPR.TEAM.1", scope_path: "m/slices/01-x", missions_root: join(catalogRoot, "teXam", "missions") }));

    const body = await (await app.request("/api/review/slice/01-x?project=te_am")).json();
    expect(body.plan.lock.auditVerified).toBe(false);

    db.close();
  });

  it("does not verify a same-root audit for a different scope whose path merely contains the slice name", async () => {
    const { app, db, catalogRoot } = makeApp({ mirrorBetaInDefault: true });
    insertAudit(db, "audit-sub", auditJson({
      scope_id: "OPR.OTHER.9",
      scope_path: "beta-m/slices/01-beta-only-extra",
      missions_root: join(catalogRoot, "beta", "missions"),
    }));

    const body = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(body.plan.lock.auditVerified).toBe(false);

    db.close();
  });

  it("verifies on exact scope_id plus exact missions_root", async () => {
    const { app, db, catalogRoot } = makeApp({ mirrorBetaInDefault: true });
    insertAudit(db, "audit-exact", auditJson({
      scope_id: "OPR.BETA.1",
      scope_path: "beta-m/slices/01-beta-only",
      missions_root: join(catalogRoot, "beta", "missions"),
    }));

    const body = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(body.plan.lock.auditVerified).toBe(true);

    db.close();
  });

  it("falls back to exact scope_path when the slice has no frontmatter id, accepting slices/ and closed/ and rejecting another mission's same name", async () => {
    const { app, db, catalogRoot } = makeApp({ mirrorBetaInDefault: true });
    const betaRoot = join(catalogRoot, "beta", "missions");
    writeFixtureSlice(
      { root: betaRoot, missionDir: (m) => join(betaRoot, m), sliceDir: (m, s) => join(betaRoot, m, "slices", s) },
      "m2",
      "01-y",
      { specApprovedBy: "lead@rig", specApprovedAt: NOW, prd: { prdBody: "no-id body." } },
    );

    insertAudit(db, "audit-path", auditJson({ scope_id: "OPR.UNRELATED.1", scope_path: "m2/slices/01-y", missions_root: betaRoot }));
    const withSlices = await (await app.request("/api/review/slice/01-y?project=beta")).json();
    expect(withSlices.plan.lock.auditVerified).toBe(true);

    clearAudits(db);
    insertAudit(db, "audit-closed", auditJson({ scope_path: "m2/closed/01-y", missions_root: betaRoot }));
    const withClosed = await (await app.request("/api/review/slice/01-y?project=beta")).json();
    expect(withClosed.plan.lock.auditVerified).toBe(true);

    clearAudits(db);
    insertAudit(db, "audit-other-mission", auditJson({ scope_path: "other-m/slices/01-y", missions_root: betaRoot }));
    const otherMission = await (await app.request("/api/review/slice/01-y?project=beta")).json();
    expect(otherMission.plan.lock.auditVerified).toBe(false);

    db.close();
  });

  it("skips an unparseable audit row instead of throwing, and still verifies on a valid row", async () => {
    const { app, db, catalogRoot } = makeApp({ mirrorBetaInDefault: true });
    const betaRoot = join(catalogRoot, "beta", "missions");

    insertAudit(db, "audit-broken", "this is not json {{{");
    const brokenOnly = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(brokenOnly.plan.lock.auditVerified).toBe(false);

    insertAudit(db, "audit-good", auditJson({ scope_id: "OPR.BETA.1", scope_path: "beta-m/slices/01-beta-only", missions_root: betaRoot }));
    const withGood = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(withGood.plan.lock.auditVerified).toBe(true);

    db.close();
  });

  it("rejects a prior attestation for the same subject in both scoped and legacy reads", async () => {
    const { app, db, catalogRoot } = makeApp({ mirrorBetaInDefault: true });
    insertAudit(db, "audit-prior", auditJson({
      scope_id: "OPR.BETA.1",
      scope_path: "beta-m/slices/01-beta-only",
      missions_root: join(catalogRoot, "beta", "missions"),
    }));
    const setAttestation = (actor: string, at: string) =>
      db.prepare("UPDATE mission_control_actions SET actor_session = ?, acted_at = ? WHERE action_id = 'audit-prior'").run(actor, at);

    for (const [actor, at] of [["replacement@rig", NOW], ["lead@rig", "2026-07-04T12:00:01.000Z"]]) {
      setAttestation(actor, at);
      const scoped = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
      expect(scoped.plan.lock.auditVerified).toBe(false);
      const legacy = await (await app.request("/api/review/slice/01-beta-only")).json();
      expect(legacy.plan.lock.auditVerified).toBe(false);
    }

    setAttestation("lead@rig", NOW);
    const scopedCurrent = await (await app.request("/api/review/slice/01-beta-only?project=beta")).json();
    expect(scopedCurrent.plan.lock.auditVerified).toBe(true);
    const legacyCurrent = await (await app.request("/api/review/slice/01-beta-only")).json();
    expect(legacyCurrent.plan.lock.auditVerified).toBe(true);

    db.close();
  });

  it("leaves the unscoped read on the legacy loose match, unchanged", async () => {
    const { app, db, catalogRoot } = makeApp({ mirrorBetaInDefault: true });
    // An audit that only the legacy name-substring alternative could match: foreign root,
    // foreign scope_id, but the slice name appears in the JSON.
    insertAudit(db, "audit-legacy", auditJson({
      scope_id: "OPR.OTHER.9",
      scope_path: "somewhere-else/01-beta-only",
      missions_root: join(catalogRoot, "alpha", "missions"),
    }));

    const body = await (await app.request("/api/review/slice/01-beta-only")).json();
    expect(body.plan.lock.auditVerified).toBe(true);

    db.close();
  });

  it("verifies an audit stamped under the canonical root when the selected project's missions dir is reached through a symlink", async () => {
    const { app, db, catalogRoot } = makeApp({ additionalProjects: [{ id: "symproj" }] });
    const projectRoot = join(catalogRoot, "symproj");
    const realMissions = join(projectRoot, "real-missions");
    fs.mkdirSync(realMissions, { recursive: true });
    fs.symlinkSync(realMissions, join(projectRoot, "missions"), "dir");
    writeFixtureSlice(
      { root: realMissions, missionDir: (m) => join(realMissions, m), sliceDir: (m, s) => join(realMissions, m, "slices", s) },
      "m",
      "01-sym",
      { id: "OPR.SYM.1", specApprovedBy: "lead@rig", specApprovedAt: NOW, prd: { prdBody: "sym body." } },
    );
    // The writer stores realpathSync of the root; the read side sees the configured symlink spelling.
    insertAudit(db, "audit-sym", auditJson({
      scope_id: "OPR.SYM.1",
      scope_path: "m/slices/01-sym",
      missions_root: fs.realpathSync(realMissions),
    }));

    const body = await (await app.request("/api/review/slice/01-sym?project=symproj")).json();
    expect(body.plan.lock.auditVerified).toBe(true);

    db.close();
  });

  it("does not verify when the stamped root is a different real directory carrying the same slice id", async () => {
    const { app, db, catalogRoot } = makeApp({ additionalProjects: [{ id: "symproj" }] });
    const projectRoot = join(catalogRoot, "symproj");
    const realMissions = join(projectRoot, "real-missions");
    const otherMissions = join(catalogRoot, "other-symproj", "missions");
    for (const root of [realMissions, otherMissions]) {
      fs.mkdirSync(root, { recursive: true });
      writeFixtureSlice(
        { root, missionDir: (m) => join(root, m), sliceDir: (m, s) => join(root, m, "slices", s) },
        "m",
        "01-sym",
        { id: "OPR.SYM.2", specApprovedBy: "lead@rig", specApprovedAt: NOW, prd: { prdBody: "two roots, one id." } },
      );
    }
    fs.symlinkSync(realMissions, join(projectRoot, "missions"), "dir");
    insertAudit(db, "audit-sym-other", auditJson({
      scope_id: "OPR.SYM.2",
      scope_path: "m/slices/01-sym",
      missions_root: fs.realpathSync(otherMissions),
    }));

    const body = await (await app.request("/api/review/slice/01-sym?project=symproj")).json();
    expect(body.plan.lock.auditVerified).toBe(false);

    db.close();
  });
});
