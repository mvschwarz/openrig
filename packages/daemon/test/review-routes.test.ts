// Living Notes Packet 2 — /api/review route family e2e (OPR.0.4.4.20).
//
// Drives the gatherer -> pure composer -> routes path against REAL on-disk
// fixtures (C1-headed proof artifacts, C7 pinned names) + a real migrated
// SQLite DB, mirroring how server.ts wires deps through context middleware.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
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
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { reviewRoutes } from "../src/routes/review.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { makeFixtureWorkspace, writeFixtureSlice, writeFullGateSet, writeProofArtifact, type FixtureWorkspace } from "./review-fixtures.js";
const NOW = "2026-07-04T12:00:00.000Z";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeLineageRepo(root: string): { repo: string; oldSha: string; newSha: string } {
  const repo = path.join(root, "lineage-repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "review-test@example.test"]);
  git(repo, ["config", "user.name", "Review Test"]);
  let oldSha = "";
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(path.join(repo, "state.txt"), `state-${i}\n`);
    git(repo, ["add", "state.txt"]);
    git(repo, ["commit", "-q", "-m", `state ${i}`]);
    if (i === 0) {
      oldSha = git(repo, ["rev-parse", "HEAD"]);
    }
  }
  const newSha = git(repo, ["rev-parse", "HEAD"]);
  return { repo, oldSha, newSha };
}

describe("GET /api/review/*", () => {
  let ws: FixtureWorkspace;
  let db: Database.Database;
  let app: Hono;

  beforeEach(() => {
    ws = makeFixtureWorkspace();
    db = createDb(":memory:");
    migrate(db, [
      coreSchema,
      bindingsSessionsSchema, rigArchiveSchema,
      eventsSchema,
      streamItemsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      missionControlActionsSchema,
      queueItemSummarySchema,
    ]);
    const indexer = new SliceIndexer({ slicesRoot: ws.root, additionalSliceRoots: [], dogfoodEvidenceRoot: null, db });
    const gatherer = new ReviewGatherer({ db, indexer, gitRepoPath: null, now: () => NOW });
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("reviewGatherer" as never, gatherer);
      await next();
    });
    app.route("/api/review", reviewRoutes());
  });

  afterEach(() => {
    db.close();
    fs.rmSync(ws.root, { recursive: true, force: true });
  });

  function insertQitem(opts: { id: string; dest: string; state?: string; tags?: string[]; summary?: string | null; tier?: string | null }) {
    db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, tags, body, summary)
       VALUES (?, ?, ?, 'src@r', ?, ?, 'high', ?, ?, 'body', ?)`,
    ).run(opts.id, NOW, NOW, opts.dest, opts.state ?? "in-progress", opts.tier ?? null, JSON.stringify(opts.tags ?? []), opts.summary ?? null);
  }

  it("a slice with SPEC.md and an older README.md: the README's authored checkbox contract stays DELIVERED's promises", async () => {
    const dir = writeFixtureSlice(ws, "release-t", "21-both", { id: "OPR.T.21" });
    fs.writeFileSync(path.join(dir, "README.md"), "# 21-both\n\n## Proof contract\n\n- [ ] The form saves a booking.\n");
    fs.writeFileSync(path.join(dir, "SPEC.md"), "---\nid: OPR.T.21\n---\n# 21-both\n\n## Requirements\n\n- R1. Book a class. Observable: it shows.\n");
    const body = await (await app.request("/api/review/slice/21-both")).json();
    expect(body.delivered.items.map((i: { promised: { text: string } }) => i.promised.text)).toEqual(["The form saves a booking."]);
  });

  it("composes the ONE structure on the wire: intent verbatim, DELIVERED verified from the recorded QA comparison, no superseded keys", async () => {
    const dir = writeFixtureSlice(ws, "release-t", "20-green", {
      id: "OPR.T.20",
      intent: "Exactly these words.",
      prd: {
        miniReqs: ["one surface", "verified from recorded QA comparisons"],
        prdCheckboxes: [{ text: "the range probe", done: true }],
        proofContract: ["phone video"],
      },
      progressCheckboxes: [{ text: "the range probe", done: false }],
    });
    writeFullGateSet(dir, "20-green", "cand1234");
    writeProofArtifact(dir, {
      slice: "20-green",
      candidateSha: "cand1234",
      artifactType: "qa",
      verdict: "PASS",
      evidences: ["1"],
      selfCheck: "watched it against the mockup",
      fileName: "qa-2.md",
      mtime: new Date(Date.now() + 1000), // comparison deliberately later than the captured gate set
      body: "Comparison record.\n\n![phone journey](phone-journey.png)\n",
    });

    const res = await app.request("/api/review/slice/20-green");
    expect(res.status).toBe(200);
    const body = await res.json();
    for (const dead of ["sections", "acceptance", "compare", "join", "green", "locked"]) {
      expect(body, `superseded structure '${dead}' must not survive on the wire`).not.toHaveProperty(dead);
    }
    expect(body.intent.text).toBe("Exactly these words.");
    expect(body.intent.ssotPath).toBe("release-t/slices/20-green/README.md");
    expect(body.plan.concise.text).toContain("one surface");
    expect(body.phase).toBe("review");
    expect(body.lineage.mergeSha).toBeNull(); // UNMERGED lineage fact — explicit, never hidden
    expect(body.lineage.mainTip).toBe("unknown"); // honest degrade with no git repo bound
    expect(body.delivered.items).toHaveLength(1);
    expect(body.delivered.items[0]).toMatchObject({
      promised: { text: "phone video" },
      verified: "verified",
      note: "Legacy recorded verification (item revision unbound). watched it against the mockup",
    });
    expect(body.delivered.items[0].proof).toEqual([
      { kind: "image", src: "proof/phone-journey.png", caption: "phone-journey.png" },
    ]);
    expect(body.delivered.proofDirPath).toBe("release-t/slices/20-green/proof");
  });

  it("reads a CRLF-saved slice README frontmatter like its LF twin (the slice id survives Windows line endings)", async () => {
    const dir = writeFixtureSlice(ws, "release-t", "22-crlf", { id: "OPR.T.22", intent: "Words." });
    const readme = `${dir}/README.md`;
    fs.writeFileSync(readme, fs.readFileSync(readme, "utf8").replace(/\n/g, "\r\n"));

    const slice = await (await app.request("/api/review/slice/22-crlf")).json();
    expect(slice.sliceId).toBe("OPR.T.22");
  });

  it("reads a CRLF-saved mission README frontmatter like its LF twin (mission id and title survive Windows line endings)", async () => {
    const dir = writeFixtureSlice(ws, "release-t", "23-in-crlf-mission", {});
    const missionDir = path.dirname(path.dirname(dir));
    fs.writeFileSync(`${missionDir}/README.md`, "---\r\nid: OPR.M.T\r\ntitle: Crlf mission\r\n---\r\n\r\n# M\r\n");

    const mission = await (await app.request("/api/review/mission/release-t")).json();
    expect(mission.missionId).toBe("OPR.M.T");
    expect(mission.title).toBe("Crlf mission");
  });

  it.each(["----", "---suffix"])("preserves slice id and delivery approval when frontmatter closes with %s", async (closing) => {
    const slug = `22-fence-${closing.length}`;
    const dir = writeFixtureSlice(ws, "release-t", slug, {
      id: "OPR.T.FENCE",
      intent: "Words.",
      approvedBy: "human@host",
      approvedAt: "2026-07-04T00:00:00.000Z",
    });
    const readme = `${dir}/README.md`;
    fs.writeFileSync(readme, fs.readFileSync(readme, "utf8").replace(/\n---\n/, `\n${closing}\n`));

    const body = await (await app.request(`/api/review/slice/${slug}`)).json();
    expect(body.sliceId).toBe("OPR.T.FENCE");
    expect(body.delivered.lock).toEqual({ by: "human@host", at: "2026-07-04T00:00:00.000Z", auditVerified: false });
  });

  it("routes a claimed-PASS ungated slice into confirm-faithful (regime 2), items stay missing", async () => {
    const dir = writeFixtureSlice(ws, "release-t", "21-claimed", {
      intent: "i",
      prd: { miniReqs: ["m"], proofContract: ["the thing"] },
    });
    fs.writeFileSync(`${dir}/PROOF.md`, "# Proof\n\nResult: PASS\n");

    const res = await app.request("/api/review/slice/21-claimed");
    const body = await res.json();
    expect(body.needsYou.items.some((i: { leg: string }) => i.leg === "confirm-faithful")).toBe(true);
    expect(body.delivered.items[0].verified).toBe("missing"); // a self-claim never verifies a deliverable
  });

  it("locks bind to the staged-approval stamps + the pinned audit shape; a rowless stamp renders UNVERIFIED", async () => {
    writeFixtureSlice(ws, "release-t", "26-locks", {
      id: "OPR.T.26",
      intent: "i",
      prd: { miniReqs: ["m"] },
      specApprovedBy: "planner@rig",
      specApprovedAt: "2026-07-03T00:00:00.000Z",
      approvedBy: "human@host",
      approvedAt: "2026-07-04T00:00:00.000Z",
      lockedArtifacts: [
        { name: "the PRD", path: "IMPLEMENTATION-PRD.md", kind: "spec" },
        { name: "drawer mockup", path: "mockups/drawer.png", kind: "mockup" },
      ],
    });
    // Only the SPEC approval has a matching audit row (the pinned
    // scope-approval audit_notes_json shape) -> plan.lock verified,
    // delivered.lock UNVERIFIED — visible, never a block.
    db.prepare(
      `INSERT INTO mission_control_actions (action_id, action_verb, actor_session, acted_at, audit_notes_json)
       VALUES ('act-1', 'approve', 'planner@rig', '2026-07-03T00:00:00.000Z', ?)`,
    ).run(JSON.stringify({ kind: "scope-approval", scope_tier: "slice", scope_id: "OPR.T.26", scope_path: "release-t/slices/26-locks", approval_scope: "spec", on_behalf_of: null }));

    const body = await (await app.request("/api/review/slice/26-locks")).json();
    expect(body.plan.lock).toEqual({ by: "planner@rig", at: "2026-07-03T00:00:00.000Z", auditVerified: true });
    expect(body.delivered.lock).toEqual({ by: "human@host", at: "2026-07-04T00:00:00.000Z", auditVerified: false });
    expect(body.phase).toBe("locked");
    expect(body.plan.lockedArtifacts).toEqual([
      { name: "the PRD", path: "IMPLEMENTATION-PRD.md", kind: "spec" },
      { name: "drawer mockup", path: "mockups/drawer.png", kind: "mockup" },
    ]);
    expect(body.plan.concise.media).toContainEqual({ kind: "image", src: "mockups/drawer.png", caption: "mockups/drawer.png" });
  });

  it("serves byte-identical responses on repeat composition (idempotence e2e)", async () => {
    writeFixtureSlice(ws, "release-t", "22-idem", { intent: "i", prd: { miniReqs: ["m"] } });
    const a = await (await app.request("/api/review/slice/22-idem")).text();
    const b = await (await app.request("/api/review/slice/22-idem")).text();
    expect(a).toBe(b);
  });

  it("closed historical qitems do not make a slice look actively building", async () => {
    writeFixtureSlice(ws, "release-t", "22-closed-qitem", { intent: "i", prd: { miniReqs: ["m"] } });
    insertQitem({ id: "q-closed", dest: "dev-a@rig", tags: ["slice:22-closed-qitem"], summary: "old handoff", state: "closed" });

    const body = await (await app.request("/api/review/slice/22-closed-qitem")).json();
    expect(body.phase).toBe("spec");
    expect(body.agents.rows).toHaveLength(0);
  });

  it("mission ledger replays the tracking-gap scenario omission-proof", async () => {
    for (const n of ["s1", "s2", "s3"]) {
      const dir = writeFixtureSlice(ws, "release-gap", n, { intent: "i", prd: { miniReqs: ["m"] } });
      writeFullGateSet(dir, n, `cand-${n}`);
    }
    writeFixtureSlice(ws, "release-gap", "s4-inflight", { intent: "i", prd: { miniReqs: ["m"] } });

    const res = await app.request("/api/review/mission/release-gap");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ledger).toHaveLength(4);
    expect(body.ledger.filter((r: { green: boolean }) => r.green)).toHaveLength(3);
    expect(body.cutComplete).toBe(false); // green-but-unmerged is never cut-complete
    expect(body.cutCompleteBasis).toContain("not cut-complete");
    expect(body.board).toHaveLength(4);
  });

  it("composes a slice-less mission (empty slices dir) with metadata, brief intent, mission attention, and mission agents", async () => {
    const missionDir = ws.missionDir("sliceless-m");
    fs.mkdirSync(path.join(missionDir, "slices"), { recursive: true });
    fs.writeFileSync(path.join(missionDir, "README.md"), "---\nid: OPR.M.EMPTY\ntitle: Sliceless Mission\n---\n\n# Sliceless Mission\n");
    fs.writeFileSync(path.join(missionDir, "MISSION_BRIEF.md"), "# Brief\n\n## What & why\n\nShip the slice-less board.\n");
    insertQitem({ id: "q-m-agent", dest: "dev-a@rig", tags: ["mission:sliceless-m"], summary: "scoping slices" });
    insertQitem({ id: "q-m-human", dest: "human@kernel", tags: ["mission:sliceless-m"], summary: "approve direction", tier: "human-gate", state: "pending" });

    const res = await app.request("/api/review/mission/sliceless-m");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.mission).toBe("sliceless-m");
    expect(body.missionId).toBe("OPR.M.EMPTY");
    expect(body.title).toBe("Sliceless Mission");
    expect(body.intent).toBe("Ship the slice-less board.");
    expect(body.board).toEqual([]);
    expect(body.ledger).toEqual([]);
    expect(body.cutComplete).toBe(false);
    expect(body.needsYou.items.map((i: { qitemId: string | null }) => i.qitemId)).toEqual(["q-m-human"]);
    expect(body.agents.rows.map((r: { sessionName: string }) => r.sessionName)).toEqual(["dev-a@rig"]);

    const agentsRes = await app.request("/api/review/agents?scope=mission:sliceless-m");
    expect(agentsRes.status).toBe(200);
    const band = await agentsRes.json();
    expect(band.rows.map((r: { sessionName: string }) => r.sessionName)).toEqual(["dev-a@rig"]);
  });

  it("composes slice-less missions declared by isolated markers (slices/, mission.yaml, legacy parent, dot-prefixed, additionalSliceRoots) and 404s non-missions, flat slices, case mismatches, and unresolved roots", async () => {
    // Isolated slices/-only mission (no MISSION_BRIEF.md, no mission.yaml).
    const slicesOnlyDir = ws.missionDir("slices-only");
    fs.mkdirSync(path.join(slicesOnlyDir, "slices"), { recursive: true });
    fs.writeFileSync(path.join(slicesOnlyDir, "README.md"), "---\nid: OPR.M.SL\ntitle: Slices Only\n---\n");

    // Isolated mission.yaml-only mission (no MISSION_BRIEF.md, no slices/), verifying readiness is read.
    const manifestDir = ws.missionDir("manifest-only");
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(path.join(manifestDir, "mission.yaml"), "metadata:\n  status: active\n");
    fs.writeFileSync(path.join(manifestDir, "SPEC.md"), "---\nid: OPR.M.MAN\ntitle: Manifest Mission\n---\n");

    // Dot-prefixed slice-less mission (permitted by rig scope mission create & /api/missions/.draft).
    const dotDir = ws.missionDir(".draft");
    fs.mkdirSync(dotDir, { recursive: true });
    fs.writeFileSync(path.join(dotDir, "mission.yaml"), "metadata:\n  status: draft\n");
    fs.writeFileSync(path.join(dotDir, "SPEC.md"), "---\nid: OPR.M.DOT\ntitle: Draft Mission\n---\n");

    // Legacy parent-linked mission with trailing space on opening frontmatter fence (`--- `).
    const legacyDir = ws.missionDir("legacy-linked");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "README.md"), "--- \nid: OPR.M.LEG\ntitle: Legacy Linked\nparent: OPR.M.MAN\n---\n");

    // Legacy parent-linked mission with CRLF line endings and trailing spaces on both fences.
    const legacyCrlfDir = ws.missionDir("legacy-crlf");
    fs.mkdirSync(legacyCrlfDir, { recursive: true });
    fs.writeFileSync(path.join(legacyCrlfDir, "README.md"), "--- \r\nid: OPR.M.CRLF\r\ntitle: Legacy CRLF\r\nparent: OPR.M.MAN\r\n--- \r\n");

    // Legacy parent-linked mission with trailing-space opener and extended `----` closing fence.
    const legacyFenceDir = ws.missionDir("legacy-fence");
    fs.mkdirSync(legacyFenceDir, { recursive: true });
    fs.writeFileSync(path.join(legacyFenceDir, "README.md"), "--- \nid: OPR.M.FENCE\ntitle: Legacy Fence\nparent: OPR.M.MAN\n----\n");

    // Isolated MISSION_BRIEF.md-only mission (no slices/, no mission.yaml).
    const briefOnlyDir = ws.missionDir("brief-only");
    fs.mkdirSync(briefOnlyDir, { recursive: true });
    fs.writeFileSync(path.join(briefOnlyDir, "MISSION_BRIEF.md"), "# Brief\n\n## What & why\n\nBrief-only intent.\n");

    // Mixed-case mission to verify case-sensitive matching even on case-insensitive filesystems.
    const casedDir = ws.missionDir("CaseMission");
    fs.mkdirSync(path.join(casedDir, "slices"), { recursive: true });

    // Non-mission directories and flat slice directories must stay 404.
    fs.mkdirSync(path.join(ws.root, "not-a-mission"), { recursive: true });
    fs.writeFileSync(path.join(ws.root, "not-a-mission", "notes.txt"), "plain folder");
    fs.mkdirSync(path.join(ws.root, "closed-only", "closed"), { recursive: true });
    fs.mkdirSync(path.join(ws.root, "flat-slice"), { recursive: true });
    fs.writeFileSync(path.join(ws.root, "flat-slice", "README.md"), "---\nid: OPR.S.1\ntitle: Flat Slice\n---\n");
    fs.mkdirSync(path.join(ws.root, "flat-with-closed", "closed"), { recursive: true });
    fs.writeFileSync(path.join(ws.root, "flat-with-closed", "slice.yaml"), "kind: slice\n");
    fs.writeFileSync(path.join(ws.root, "flat-with-closed", "SPEC.md"), "---\nid: OPR.S.2\n---\n");
    fs.mkdirSync(path.join(ws.root, "flat-with-brief"), { recursive: true });
    fs.writeFileSync(path.join(ws.root, "flat-with-brief", "slice.yaml"), "kind: slice\n");
    fs.writeFileSync(path.join(ws.root, "flat-with-brief", "MISSION_BRIEF.md"), "# Leftover\n");

    const slicesOnlyRes = await app.request("/api/review/mission/slices-only");
    expect(slicesOnlyRes.status).toBe(200);
    expect(await slicesOnlyRes.json()).toMatchObject({ missionId: "OPR.M.SL", title: "Slices Only", intent: null, board: [] });

    const manifestRes = await app.request("/api/review/mission/manifest-only");
    expect(manifestRes.status).toBe(200);
    expect(await manifestRes.json()).toMatchObject({
      missionId: "OPR.M.MAN",
      title: "Manifest Mission",
      intent: null,
      readiness: { historicalStatus: "active" },
    });

    const dotRes = await app.request("/api/review/mission/.draft");
    expect(dotRes.status).toBe(200);
    expect(await dotRes.json()).toMatchObject({ missionId: "OPR.M.DOT", title: "Draft Mission" });

    const legacyRes = await app.request("/api/review/mission/legacy-linked");
    expect(legacyRes.status).toBe(200);
    expect(await legacyRes.json()).toMatchObject({
      mission: "legacy-linked",
      missionId: "OPR.M.LEG",
      title: "Legacy Linked",
      board: [],
    });

    const legacyCrlfRes = await app.request("/api/review/mission/legacy-crlf");
    expect(legacyCrlfRes.status).toBe(200);
    expect(await legacyCrlfRes.json()).toMatchObject({
      mission: "legacy-crlf",
      missionId: "OPR.M.CRLF",
      title: "Legacy CRLF",
      board: [],
    });

    const legacyFenceRes = await app.request("/api/review/mission/legacy-fence");
    expect(legacyFenceRes.status).toBe(200);
    expect(await legacyFenceRes.json()).toMatchObject({
      mission: "legacy-fence",
      missionId: "OPR.M.FENCE",
      title: "Legacy Fence",
      board: [],
    });

    const briefOnlyRes = await app.request("/api/review/mission/brief-only");
    expect(briefOnlyRes.status).toBe(200);
    expect(await briefOnlyRes.json()).toMatchObject({ mission: "brief-only", intent: "Brief-only intent.", board: [] });

    expect((await app.request("/api/review/mission/CaseMission")).status).toBe(200);
    expect((await app.request("/api/review/mission/casemission")).status).toBe(404);
    expect((await app.request("/api/review/mission/missing-mission")).status).toBe(404);
    expect((await app.request("/api/review/mission/not-a-mission")).status).toBe(404);
    expect((await app.request("/api/review/mission/closed-only")).status).toBe(404);
    expect((await app.request("/api/review/mission/flat-slice")).status).toBe(404);
    expect((await app.request("/api/review/mission/flat-with-closed")).status).toBe(404);
    expect((await app.request("/api/review/mission/flat-with-brief")).status).toBe(404);
    expect((await app.request("/api/review/agents?scope=mission:not-a-mission")).status).toBe(404);
    expect((await app.request("/api/review/agents?scope=mission:..")).status).toBe(404);
    expect((await app.request("/api/review/agents?scope=mission:../escape")).status).toBe(404);

    // Additional slice root, unresolved `..` root, and mission-scoped indexer boundaries.
    const extraWs = makeFixtureWorkspace();
    try {
      const extraMission = extraWs.missionDir("extra-sliceless");
      fs.mkdirSync(path.join(extraMission, "slices"), { recursive: true });
      fs.writeFileSync(path.join(extraMission, "README.md"), "---\nid: OPR.M.EXT\ntitle: Extra Root Mission\n---\n");
      fs.writeFileSync(path.join(extraMission, "MISSION_BRIEF.md"), "# Brief\n\n## What & why\n\nExtra intent.\n");

      const multiIndexer = new SliceIndexer({ slicesRoot: ws.root, additionalSliceRoots: [extraWs.root], dogfoodEvidenceRoot: null, db });
      const multiGatherer = new ReviewGatherer({ db, indexer: multiIndexer, gitRepoPath: null, now: () => NOW });
      expect(multiGatherer.composeMission("extra-sliceless")).toMatchObject({
        missionId: "OPR.M.EXT",
        title: "Extra Root Mission",
        intent: "Extra intent.",
      });
      expect(multiGatherer.missionBriefTarget("extra-sliceless")?.briefPath).toBe(
        path.join(fs.realpathSync.native(extraMission), "MISSION_BRIEF.md"),
      );

      // A dangling `missing-link/..` primary root alongside a valid additional root keeps
      // indexer.isReady() true while configuredRootResolutions() still skips the dangling root.
      const danglingRoot = `${extraWs.root}${path.sep}missing-link${path.sep}..`;
      const danglingIndexer = new SliceIndexer({ slicesRoot: danglingRoot, additionalSliceRoots: [ws.root], dogfoodEvidenceRoot: null, db });
      const danglingGatherer = new ReviewGatherer({ db, indexer: danglingIndexer, gitRepoPath: null, now: () => NOW });
      expect(danglingIndexer.isReady()).toBe(true);
      expect(danglingGatherer.composeMission("extra-sliceless")).toBeNull();
      expect(danglingGatherer.composeMission("manifest-only")).not.toBeNull();

      const scopedIndexer = new SliceIndexer({ slicesRoot: ws.root, missionId: "manifest-only", dogfoodEvidenceRoot: null, db });
      const scopedGatherer = new ReviewGatherer({ db, indexer: scopedIndexer, gitRepoPath: null, now: () => NOW });
      expect(scopedGatherer.composeMission("manifest-only")).not.toBeNull();
      expect(scopedGatherer.composeMission("legacy-linked")).toBeNull();
    } finally {
      fs.rmSync(extraWs.root, { recursive: true, force: true });
    }
  });

  it("agents scope projection: slice-scoped membership, never rig co-residency", async () => {
    writeFixtureSlice(ws, "release-t", "23-agents", { intent: "i", prd: { miniReqs: ["m"] } });
    insertQitem({ id: "q1", dest: "dev-a@rig", tags: ["slice:23-agents"], summary: "building the thing" });
    insertQitem({ id: "q2", dest: "dev-b@rig", tags: ["slice:other-slice"], summary: "other work" });

    const res = await app.request("/api/review/agents?scope=slice:23-agents");
    expect(res.status).toBe(200);
    const band = await res.json();
    expect(band.rows).toHaveLength(1);
    expect(band.rows[0]).toMatchObject({ sessionName: "dev-a@rig", doing: "building the thing", holdsCount: 1, stateGlyph: "unknown" });

    const rig = await (await app.request("/api/review/agents?scope=rig")).json();
    expect(rig.rows.map((r: { sessionName: string }) => r.sessionName).sort()).toEqual(["dev-a@rig", "dev-b@rig"]);
  });

  it("validates the three-valued scope parameter", async () => {
    expect((await app.request("/api/review/agents?scope=pod:x")).status).toBe(400);
    expect((await app.request("/api/review/agents")).status).toBe(400);
    expect((await app.request("/api/review/agents?scope=slice:nope")).status).toBe(404);
  });

  it("human-routed slice-tagged qitems land in NEEDS YOU with the #6 actor/destination member", async () => {
    writeFixtureSlice(ws, "release-t", "24-needs", { intent: "i", prd: { miniReqs: ["m"] } });
    insertQitem({ id: "q-h", dest: "human-review@kernel", tags: ["slice:24-needs"], summary: "approve the cut", tier: "human-gate", state: "pending" });

    const body = await (await app.request("/api/review/slice/24-needs")).json();
    const item = body.needsYou.items.find((i: { qitemId: string | null }) => i.qitemId === "q-h");
    expect(item).toMatchObject({ summary: "approve the cut", destinationSession: "human-review@kernel", source: "agent" });
    expect(body.needsYou.provenance).toContain("computed from");
  });

  it("uses the latest-dropped candidate for both displayed lineage and git freshness facts", async () => {
    const { repo, oldSha, newSha } = makeLineageRepo(ws.root);
    const dir = writeFixtureSlice(ws, "release-t", "24-lineage", { intent: "i", prd: { miniReqs: ["m"] } });
    writeProofArtifact(dir, {
      slice: "24-lineage",
      candidateSha: oldSha,
      artifactType: "qa",
      verdict: "PASS",
      fileName: "a-old.md",
      mtime: new Date("2026-07-04T10:00:00Z"),
    });
    writeProofArtifact(dir, {
      slice: "24-lineage",
      candidateSha: newSha,
      artifactType: "qa",
      verdict: "PASS",
      fileName: "z-new.md",
      mtime: new Date(Date.now() + 1000), // comparison deliberately later than the captured gate set
    });

    const indexer = new SliceIndexer({ slicesRoot: ws.root, additionalSliceRoots: [], dogfoodEvidenceRoot: null, db });
    const gatherer = new ReviewGatherer({ db, indexer, gitRepoPath: repo, now: () => NOW });
    const gitApp = new Hono();
    gitApp.use("*", async (c, next) => {
      c.set("reviewGatherer" as never, gatherer);
      await next();
    });
    gitApp.route("/api/review", reviewRoutes());

    const body = await (await gitApp.request("/api/review/slice/24-lineage")).json();
    expect(body.lineage.candidateSha).toBe(newSha);
    expect(body.lineage.freshness).toBe("fresh");
    expect(body.lineage.staleBehind).toBeNull();
  });

  it("404s unknown slices and missions; proven-empty NEEDS YOU carries provenance", async () => {
    expect((await app.request("/api/review/slice/none")).status).toBe(404);
    expect((await app.request("/api/review/mission/none")).status).toBe(404);
    writeFixtureSlice(ws, "release-t", "25-empty", { intent: "i", prd: false });
    const body = await (await app.request("/api/review/slice/25-empty")).json();
    expect(body.phase).toBe("intent");
    expect(body.plan.concise.text).toBeNull(); // not specced — degrades, never synthesized
    expect(body.plan.ssotPath).toBeNull();
    expect(body.needsYou.provenance).toContain("0 attention items");
  });
});

// OPR.0.4.4.22 — GET /api/review/rig (the rig-scope standalone altitude root).
describe("GET /api/review/rig (OPR.0.4.4.22)", () => {
  let ws: FixtureWorkspace;
  let db: Database.Database;
  let app: Hono;

  beforeEach(() => {
    ws = makeFixtureWorkspace();
    db = createDb(":memory:");
    migrate(db, [
      coreSchema,
      bindingsSessionsSchema, rigArchiveSchema,
      eventsSchema,
      streamItemsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      missionControlActionsSchema,
      queueItemSummarySchema,
    ]);
    const indexer = new SliceIndexer({ slicesRoot: ws.root, additionalSliceRoots: [], dogfoodEvidenceRoot: null, db });
    const gatherer = new ReviewGatherer({ db, indexer, gitRepoPath: null, now: () => NOW });
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("reviewGatherer" as never, gatherer);
      await next();
    });
    app.route("/api/review", reviewRoutes());
  });

  afterEach(() => {
    db.close();
    fs.rmSync(ws.root, { recursive: true, force: true });
  });

  function insert(opts: {
    id: string;
    dest: string;
    state?: string;
    tags?: string[];
    summary?: string | null;
    tier?: string | null;
    tsUpdated?: string;
    closureRequiredAt?: string | null;
  }) {
    db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, tags, body, summary, closure_required_at)
       VALUES (?, ?, ?, 'src@r', ?, ?, 'high', ?, ?, 'body', ?, ?)`,
    ).run(
      opts.id,
      NOW,
      opts.tsUpdated ?? NOW,
      opts.dest,
      opts.state ?? "in-progress",
      opts.tier ?? null,
      JSON.stringify(opts.tags ?? []),
      opts.summary ?? null,
      opts.closureRequiredAt ?? null,
    );
  }

  function insertTransition(opts: { qitemId: string; ts: string; actor: string; closureReason?: string; closureTarget?: string }) {
    db.prepare(
      `INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, closure_reason, closure_target)
       VALUES (?, ?, 'handed-off', ?, ?, ?)`,
    ).run(opts.qitemId, opts.ts, opts.actor, opts.closureReason ?? null, opts.closureTarget ?? null);
  }

  it("composes roster + park + health + settled in one root; C6 summaries as labels", async () => {
    insert({ id: "q-hold", dest: "driver@r", tags: ["slice:20-x"], summary: "building the follow-mode half" });
    insert({ id: "q-park", dest: "planner@r", state: "blocked", tags: ["slice:20-x"], summary: "waiting on your call", tier: "human-gate" });
    db.prepare("UPDATE queue_items SET blocked_on = 'human-review@kernel' WHERE qitem_id = 'q-park'").run();
    insertTransition({ qitemId: "q-done", ts: NOW, actor: "driver@r", closureReason: "handed_off_to", closureTarget: "qa@r" });

    const res = await app.request("/api/review/rig");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scope).toBe("rig");
    const sessions = body.agents.rows.map((r: { sessionName: string }) => r.sessionName);
    expect(sessions).toContain("driver@r");
    const driverRow = body.agents.rows.find((r: { sessionName: string }) => r.sessionName === "driver@r");
    expect(driverRow.doing).toBe("building the follow-mode half");
    // No activity relay in this fixture -> honest unknown, never guessed.
    expect(driverRow.stateGlyph).toBe("unknown");
    // The park lands in NEEDS YOU.
    expect(body.needsYou.items.some((i: { summary: string }) => i.summary === "waiting on your call")).toBe(true);
    const parkedRow = body.agents.rows.find((r: { sessionName: string }) => r.sessionName === "planner@r");
    expect(parkedRow).toMatchObject({ stateGlyph: "parked", doing: "waiting on your call" });
    // Health + SETTLED agree (same transitions query).
    expect(body.agents.coordinationHealth).toContain("1 handoffs today");
    expect(body.settled).toHaveLength(1);
    expect(body.settled[0]).toMatchObject({ fromSession: "driver@r", toSession: "qa@r" });
  });

  it("counts only open rows as held, and in-progress work decides doing over a newer park (#2129)", async () => {
    // The issue's repro: R1 blocked on another row, R2 claimed and in progress, R3 handed off to the next seat.
    insert({ id: "q-r1", dest: "worker@r", state: "blocked", tags: ["slice:20-x"], summary: "R1 waiting on R0" });
    db.prepare("UPDATE queue_items SET blocked_on = 'q-r0' WHERE qitem_id = 'q-r1'").run();
    insert({ id: "q-r2", dest: "worker@r", tags: ["slice:20-x"], summary: "R2 being built", tsUpdated: "2026-07-04T11:00:00.000Z" });
    insert({ id: "q-r3", dest: "worker@r", state: "handed-off", tags: ["slice:20-x"], summary: "R3 now with the next seat" });

    const body = await (await app.request("/api/review/rig")).json();
    const row = body.agents.rows.find((r: { sessionName: string }) => r.sessionName === "worker@r");
    expect(row).toMatchObject({ doing: "R2 being built", holdsCount: 2 });
    expect(row.stateGlyph).not.toBe("parked");
  });

  it("a seat whose only slice row today was handed off holds nothing and isn't parked on that row (#2129)", async () => {
    // A closed row can keep its old blocked_on; it is neither held work nor a park.
    insert({ id: "q-gone", dest: "passer@r", state: "handed-off", tags: ["slice:20-x"], summary: "handed to qa" });
    db.prepare("UPDATE queue_items SET blocked_on = 'external:old-gate' WHERE qitem_id = 'q-gone'").run();

    const body = await (await app.request("/api/review/rig")).json();
    const row = body.agents.rows.find((r: { sessionName: string }) => r.sessionName === "passer@r");
    expect(row).toMatchObject({ holdsCount: 0, doing: "no tracked work item" });
    expect(row.stateGlyph).not.toBe("parked");
  });

  it("keeps human-routed qitems in NEEDS YOU without turning the human seat into an AGENTS row", async () => {
    insert({ id: "q-human", dest: "human-review@kernel", tags: ["slice:20-x"], summary: "approve the demo", tier: "human-gate", state: "pending" });

    const body = await (await app.request("/api/review/rig")).json();
    expect(body.needsYou.items.some((i: { qitemId: string | null }) => i.qitemId === "q-human")).toBe(true);
    expect(body.agents.rows.some((r: { sessionName: string }) => r.sessionName === "human-review@kernel")).toBe(false);
  });

  it("keeps asks to and parks on a person in NEEDS YOU, and never a shared channel's row", async () => {
    // The production wiring: the queue's own person and shared-channel facts.
    const queueDb = createAllMigrationsTestDb();
    const sarah = { entityId: "sarah", class: "human" as const, displayName: "Sarah", address: "sarah@external",
      connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "USARAH" }],
      prefs: { deliveryClass: "A" as const } };
    const queue = new QueueRepository(queueDb, new EventBus(queueDb), { validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [sarah] }), sharedChannels: () => [{ address: "support@external" }] });
    const gatherer = new ReviewGatherer({ db, indexer: new SliceIndexer({ slicesRoot: ws.root, additionalSliceRoots: [], dogfoodEvidenceRoot: null, db }),
      gitRepoPath: null, now: () => NOW,
      participants: { isPerson: (a) => queue.isPersonAddress(a), isSharedChannel: (a) => queue.isSharedChannel(a) } });
    const people = new Hono();
    people.use("*", async (c, next) => { c.set("reviewGatherer" as never, gatherer); await next(); });
    people.route("/api/review", reviewRoutes());

    insert({ id: "q-ask", dest: "sarah@external", tags: ["slice:20-x"], summary: "approve the demo", state: "pending" });
    insert({ id: "q-park", dest: "planner@r", state: "blocked", tags: ["slice:20-x"], summary: "waiting on sarah" });
    db.prepare("UPDATE queue_items SET blocked_on = 'sarah@host' WHERE qitem_id = 'q-park'").run(); // a registered alias
    insert({ id: "q-channel", dest: "support@external", tags: ["slice:20-x"], summary: "release notes posted", state: "pending" });
    insert({ id: "q-channel-park", dest: "writer@r", state: "blocked", tags: ["slice:20-x"], summary: "waiting on the channel" });
    db.prepare("UPDATE queue_items SET blocked_on = 'support@external' WHERE qitem_id = 'q-channel-park'").run();
    // A human-gate tier doesn't make a channel's row a decision either.
    insert({ id: "q-channel-gate", dest: "support@external", tags: ["slice:20-x"], summary: "post the cut", tier: "human-gate", state: "pending" });
    insert({ id: "q-channel-gate-park", dest: "editor@r", state: "blocked", tags: ["slice:20-x"], summary: "waiting on the channel", tier: "human-gate" });
    db.prepare("UPDATE queue_items SET blocked_on = 'support@external' WHERE qitem_id = 'q-channel-gate-park'").run();
    insert({ id: "q-gate", dest: "qa@r", state: "blocked", tags: ["slice:20-x"], summary: "waiting on the external gate" });
    db.prepare("UPDATE queue_items SET blocked_on = 'external:qa-pass' WHERE qitem_id = 'q-gate'").run();
    insert({ id: "q-legacy", dest: "human-review@kernel", tags: ["slice:20-x"], summary: "approve the cut", state: "pending" });

    const body = await (await people.request("/api/review/rig")).json();
    const needs = body.needsYou.items.map((i: { qitemId: string | null; leg?: string }) => [i.qitemId, i.leg]);
    expect(needs).toEqual(expect.arrayContaining([["q-ask", "human-routed"], ["q-park", "park-on-human"], ["q-legacy", "human-routed"]]));
    // A shared channel takes correspondence; a typed external: gate is not a person.
    for (const id of ["q-channel", "q-channel-park", "q-channel-gate", "q-channel-gate-park", "q-gate"]) expect(needs.some(([needed]: [string]) => needed === id)).toBe(false);
    const sessions = body.agents.rows.map((r: { sessionName: string }) => r.sessionName);
    for (const address of ["sarah@external", "support@external", "human-review@kernel"]) expect(sessions).not.toContain(address);
    expect(sessions).toEqual(expect.arrayContaining(["planner@r", "writer@r", "qa@r"]));

    writeFixtureSlice(ws, "release-t", "20-x", { intent: "i", prd: false });
    const slice = await (await people.request("/api/review/slice/20-x")).json();
    expect(slice.needsYou.items.map((i: { qitemId: string | null }) => i.qitemId).sort()).toEqual(["q-ask", "q-legacy", "q-park"]);
    queueDb.close();
  });

  it("recently-holding: an agent whose slice-tagged item closed TODAY appears with 'no tracked work item'", async () => {
    insert({ id: "q-closed", dest: "qa1@r", state: "done", tags: ["slice:20-x"], summary: "done work", tsUpdated: NOW });
    const res = await app.request("/api/review/rig");
    const body = await res.json();
    const row = body.agents.rows.find((r: { sessionName: string }) => r.sessionName === "qa1@r");
    expect(row).toBeDefined();
    expect(row.doing).toBe("no tracked work item");
    expect(row.holdsCount).toBe(0);
  });

  it("non-human overdue in-progress slice work appears as a derived NEEDS YOU exception and the health count", async () => {
    insert({
      id: "q-overdue",
      dest: "driver@r",
      tags: ["slice:20-x"],
      summary: "late handoff",
      closureRequiredAt: "2026-07-04T11:00:00.000Z",
    });

    const res = await app.request("/api/review/rig");
    const body = await res.json();
    expect(body.agents.coordinationHealth).toContain("1 overdue");
    const overdue = body.needsYou.items.find((i: { derived?: { kind: string } | null; qitemId: string | null }) => i.qitemId === null && i.derived?.kind === "overdue");
    expect(overdue).toMatchObject({ summary: "late handoff is overdue", where: "rig" });
  });

  it("activity telemetry uses the composer clock + event time so idle-with-work proof is stable", async () => {
    insert({ id: "q-idle", dest: "driver@r", tags: ["slice:20-x"], summary: "holding work while idle" });
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig-one')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-1', 'driver', 'codex')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-1', 'node-1', 'driver@r', 'running', ?)").run(NOW);
    const eventBus = new EventBus(db);
    eventBus.emit({
      type: "agent.activity",
      rigId: "rig-1",
      nodeId: "node-1",
      sessionName: "driver@r",
      runtime: "codex",
      activity: {
        state: "idle",
        reason: "idle_prompt",
        evidenceSource: "runtime_hook",
        sampledAt: "2026-07-04T11:13:00.000Z",
        evidence: "idle_prompt",
        eventAt: "2026-07-04T11:13:00.000Z",
        fallback: false,
        stale: false,
      },
    });
    const indexer = new SliceIndexer({ slicesRoot: ws.root, additionalSliceRoots: [], dogfoodEvidenceRoot: null, db });
    const activityStore = new AgentActivityStore({
      db,
      eventBus,
      now: () => new Date("2030-01-01T00:00:00.000Z"),
      freshnessMs: 10 * 365 * 24 * 60 * 60 * 1000,
    });
    const gatherer = new ReviewGatherer({ db, indexer, gitRepoPath: null, activityStore, now: () => NOW });
    const activityApp = new Hono();
    activityApp.use("*", async (c, next) => {
      c.set("reviewGatherer" as never, gatherer);
      await next();
    });
    activityApp.route("/api/review", reviewRoutes());

    const a = await (await activityApp.request("/api/review/rig")).json();
    const b = await (await activityApp.request("/api/review/rig")).json();
    const row = a.agents.rows.find((r: { sessionName: string }) => r.sessionName === "driver@r");
    expect(row).toMatchObject({ stateGlyph: "idle", runtime: "codex" });
    expect(row.exception).toMatchObject({ kind: "stuck", evidence: "idle 47m >= 30m default · holds 1" });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("proven-empty rig renders provenance with the display window, never blank", async () => {
    const res = await app.request("/api/review/rig");
    const body = await res.json();
    expect(body.agents.rows).toHaveLength(0);
    expect(body.agents.provenance).toContain("window: today");
    expect(body.settledProvenance).toContain("0 handoffs today");
  });

  it.each([
    { runtime: "claude-code", newer: "running", older: "unknown", glyph: "active" },
    { runtime: "claude-code", newer: "unknown", older: "idle", glyph: "unknown" },
    { runtime: "codex", newer: "running", older: "idle", glyph: "idle" },
  ] as const)("review telemetry keeps $runtime ordering when $older arrives after newer $newer", async ({ runtime, newer, older, glyph }) => {
    insert({ id: "q-order", dest: "driver@r", tags: ["slice:20-x"], summary: "tracked work" });
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-order', 'rig-order')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-order', 'rig-order', 'driver', ?)").run(runtime);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('sess-order', 'node-order', 'driver@r', 'running')").run();
    const eventBus = new EventBus(db);
    for (const [index, state] of [newer, older].entries()) {
      eventBus.emit({ type: "agent.activity", rigId: "rig-order", nodeId: "node-order", sessionName: "driver@r", runtime,
        activity: { state, reason: state === "unknown" ? "usage_limit" : state, evidenceSource: "runtime_hook", evidence: null,
          rawEvent: state === "unknown" ? "StopFailure" : state === "running" ? "UserPromptSubmit" : "Stop",
          sampledAt: NOW, eventAt: new Date(Date.parse(NOW) - (index + 1) * 1000).toISOString() } });
    }
    const indexer = new SliceIndexer({ slicesRoot: ws.root, additionalSliceRoots: [], dogfoodEvidenceRoot: null, db });
    const activityStore = new AgentActivityStore({ db, eventBus, now: () => new Date(NOW) });
    const gatherer = new ReviewGatherer({ db, indexer, gitRepoPath: null, activityStore, now: () => NOW });
    const activityApp = new Hono();
    activityApp.use("*", async (c, next) => { c.set("reviewGatherer" as never, gatherer); await next(); });
    activityApp.route("/api/review", reviewRoutes());
    const body = await (await activityApp.request("/api/review/rig")).json();
    expect(body.agents.rows.find((row: { sessionName: string }) => row.sessionName === "driver@r"))
      .toMatchObject({ runtime, stateGlyph: glyph });
  });

  it("idempotent: two requests over unchanged inputs return byte-identical bodies", async () => {
    insert({ id: "q-1", dest: "a@r", tags: ["slice:s"], summary: "s" });
    const a = await (await app.request("/api/review/rig")).text();
    const b = await (await app.request("/api/review/rig")).text();
    expect(a).toBe(b);
  });

  it("503 when the composer is unwired (honest error, not empty)", async () => {
    const bare = new Hono();
    bare.route("/api/review", reviewRoutes());
    const res = await bare.request("/api/review/rig");
    expect(res.status).toBe(503);
  });
});

// ---------------------------------------------------------------------------
// qitem-ccf87c0d amended gate — composeMission composite-operation load
// contract. On 75245ed6, composeMission runs a cold list() (one 2-scan
// batch) then gatherSlice()->indexer.get() once per uncached mission slice
// (one MORE 2-scan batch each): 2 + 2N MEMBERSHIP scans — 82 at 40 slices
// (guard-reproduced; the exact inventory is 204 total queue reads, of which
// 82 are membership — see the matcher doc below). The contract: one mission
// compose = a CONSTANT number of membership-scan executions.
// ---------------------------------------------------------------------------

describe("qitem-ccf87c0d — composeMission MEMBERSHIP-scan load contract", () => {
  /** Count EXECUTIONS (.all/.iterate/.get) of the MEMBERSHIP-SCAN shapes —
   *  the statement class the batch/scope fix owns, counted by NAMED shape
   *  (guard audit trail; inventory at 40 slices/1 row: these two shapes are
   *  41+41=82 pre-fix, exactly the 2+2N regression; the OTHER 122 queue
   *  reads are pre-existing Review projections — 82x attention/agent
   *  projection reads, 40x hasActiveQitem `state IN … AND tags LIKE ?` —
   *  present on parent 7b19b73e and untouched by the locked fix, so
   *  counting them would make the constant-scan contract unsatisfiable
   *  in scope):
   *    (a) typed membership scan  — tags LIKE '%slice:%'
   *    (b) batch fallback scan    — FROM queue_items with NO WHERE clause
   *    (c) legacy per-slice tiers — WHERE tags LIKE ? ORDER BY / body LIKE ?
   *  INSERT seeding and PK point lookups (WHERE qitem_id IN) pass through. */
  function instrumentMembershipScans(target: Database.Database): () => number {
    let n = 0;
    const origPrepare = target.prepare.bind(target);
    (target as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      const stmt = origPrepare(sql) as unknown as Record<string, (...a: unknown[]) => unknown>;
      const flat = sql.replace(/\s+/g, " ");
      const isMembershipScan = /from queue_items/i.test(flat)
        && !/^\s*insert/i.test(flat)
        && (
          /tags LIKE '%slice:%'/i.test(flat)
          || !/ where /i.test(flat)
          || /where tags like \? order by/i.test(flat)
          || /where body like \?/i.test(flat)
        );
      if (!isMembershipScan) return stmt;
      return {
        all: (...a: unknown[]) => { n++; return stmt.all!(...a); },
        iterate: (...a: unknown[]) => { n++; return stmt.iterate!(...a); },
        get: (...a: unknown[]) => { n++; return stmt.get!(...a); },
        run: (...a: unknown[]) => stmt.run!(...a),
      };
    };
    return () => n;
  }

  it("one composeMission over 40 indexed slices executes <= 4 membership queue scans AND composes all 40 ledger entries", () => {
    const db = createDb();
    migrate(db, [
      coreSchema, bindingsSessionsSchema, rigArchiveSchema, eventsSchema, streamItemsSchema,
      queueItemsSchema, queueTransitionsSchema, missionControlActionsSchema,
      queueItemSummarySchema,
    ]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-load', 'rig')`).run();
    // Guard repro shape: exactly one queue row (matches no slice, so no
    // per-slice IN lookups fire — the count isolates the scan class).
    db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body)
       VALUES ('q-lone', '2026-07-04T00:00:00.000Z', '2026-07-04T00:00:00.000Z', 'a@r', 'b@r', 'done', 'routine', 'fixture')`,
    ).run();
    const ws = makeFixtureWorkspace();
    for (let i = 0; i < 40; i++) {
      writeFixtureSlice(ws, "load-mission", `ld-${String(i).padStart(2, "0")}-topic`, {});
    }
    const indexer = new SliceIndexer({ slicesRoot: ws.root, dogfoodEvidenceRoot: null, db });
    const scans = instrumentMembershipScans(db);
    const gatherer = new ReviewGatherer({ db, indexer, gitRepoPath: null, now: () => NOW });
    const composed = gatherer.composeMission("load-mission");
    expect(composed).toBeTruthy();
    expect(composed!.ledger).toHaveLength(40); // semantic: every slice composed
    // Pre-fix on 75245ed6: 2 (cold list batch) + 40x2 (one batch per
    // uncached gatherSlice get) = 82 membership scans. Contract: constant.
    expect(scans()).toBeLessThanOrEqual(4);
    db.close();
    fs.rmSync(ws.root, { recursive: true, force: true });
  });
});
