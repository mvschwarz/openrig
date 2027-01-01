import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { scopeAuditRoutes } from "../src/routes/scope-audit.js";
import { isPathInsideRoot } from "../src/domain/cwd-resolution.js";

function buildApp(indexer: SliceIndexer): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("sliceIndexer" as never, indexer);
    await next();
  });
  app.route("/api/scope/audit", scopeAuditRoutes());
  return app;
}

const VALID_MISSION_BRIEF = [
  "# test mission — Brief",
  "",
  "## What & why",
  "## Building",
  "## Progress",
  "## Proven",
  "## Needs you",
  "## Pointers",
].join("\n");

function validSliceReadme(frontmatter: string, title = "slice"): string {
  return `${frontmatter}
# ${title}

## Intent

Prove the slice shape projects through the SDLC convention fields.

## Mini-requirements

1. The slice carries a proportional requirements list.

## Proof contract

- [ ] The proof artifact maps to the declared requirement.
`;
}

let db: Database.Database;
let cleanupRoot: string;
let missionsRoot: string;
let indexer: SliceIndexer;
let app: Hono;

beforeEach(() => {
  db = createDb();
  migrate(db, [coreSchema, eventsSchema, streamItemsSchema, queueItemsSchema]);
  cleanupRoot = fs.mkdtempSync(path.join(os.tmpdir(), "scope-audit-routes-"));
  missionsRoot = path.join(cleanupRoot, "missions");
  fs.mkdirSync(missionsRoot, { recursive: true });
  indexer = new SliceIndexer({ slicesRoot: missionsRoot, dogfoodEvidenceRoot: null, db });
  app = buildApp(indexer);
});

afterEach(() => {
  db.close();
  fs.rmSync(cleanupRoot, { recursive: true, force: true });
});

describe("GET /api/scope/audit", () => {
  it("returns 400 when mission param is missing", async () => {
    const res = await app.request("/api/scope/audit");
    expect(res.status).toBe(400);
  });

  it("returns 404 when mission does not exist", async () => {
    const res = await app.request("/api/scope/audit?mission=nonexistent");
    expect(res.status).toBe(404);
  });

  // Content-surfaces discipline: a `?mission=` value must never leave the
  // configured slices root. scope-approve.ts enforces the same containment for
  // writes; the audit route must match it for reads. The check is lexical: the
  // name is joined onto the root the way main already does, and only a target
  // that lands outside the root is refused.
  it("refuses a mission that escapes the slices root via .. traversal", async () => {
    // A real, readable directory ONE level above the missions root, with an
    // authored node file — exactly what a `../` value would reach.
    const outside = path.join(cleanupRoot, "outside");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "SPEC.md"), "---\nid: OPR.1.2.3\n---\n# outside\n", "utf8");
    fs.writeFileSync(path.join(outside, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=..%2Foutside");
    expect(res.status).toBe(404);
    const body = await res.json() as { error?: string; mission?: unknown; slices?: unknown };
    expect(body.error).toBe("mission_not_found");
    // No audit data from the escaped directory leaks back.
    expect(body.slices).toBeUndefined();
  });

  it("still audits a legitimate mission after the containment guard (no over-blocking)", async () => {
    const missionDir = path.join(missionsRoot, "legit-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "SPEC.md"), "---\nid: OPR.1.2.5\n---\n# legit\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=legit-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as { mission: { name: string } };
    expect(body.mission.name).toBe("legit-mission");
  });

  // A leading-slash name keeps its current meaning: `path.join(root, "/x")`
  // stays under the root, so the mission named `x` is still audited.
  it("keeps today's meaning for a leading-slash name that stays inside the root", async () => {
    const missionDir = path.join(missionsRoot, "slash-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "SPEC.md"), "---\nid: OPR.1.2.6\n---\n# slash\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=%2Fslash-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as { mission: { name: string; railStatus: string } };
    expect(body.mission.railStatus).toBe("present");
  });

  // A nested name under the root is a legitimate descendant and must audit.
  it("audits a nested mission name that stays inside the root", async () => {
    const missionDir = path.join(missionsRoot, "group", "nested-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "SPEC.md"), "---\nid: OPR.1.2.7\n---\n# nested\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=group%2Fnested-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as { mission: { railStatus: string } };
    expect(body.mission.railStatus).toBe("present");
  });

  // A name with an inner `..` that stays inside the root keeps working.
  it("audits a name whose inner .. still lands inside the root", async () => {
    const missionDir = path.join(missionsRoot, "keep-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "SPEC.md"), "---\nid: OPR.1.2.8\n---\n# keep\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=inner%2F..%2Fkeep-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as { mission: { railStatus: string } };
    expect(body.mission.railStatus).toBe("present");
  });

  // The separator-safe comparison must not over-refuse when the configured root
  // is the filesystem root: every child under it is still inside the root. A
  // naive `startsWith(root + path.sep)` refuses them all, because the root
  // already ends in a separator. Driving the whole route with the root at `/`
  // would enumerate the filesystem, so this checks the comparison directly.
  it("does not over-refuse a child when the root is the filesystem root", () => {
    const fsRoot = path.parse(process.cwd()).root;
    expect(isPathInsideRoot(fsRoot, fsRoot)).toBe(true);
    expect(isPathInsideRoot(path.join(fsRoot, "some", "nested", "child"), fsRoot)).toBe(true);
    expect(isPathInsideRoot(path.join(fsRoot, "x"), fsRoot)).toBe(true);
  });

  // The same comparison still refuses a sibling that leaves an ordinary root.
  it("refuses a sibling outside an ordinary root", () => {
    const base = path.join(cleanupRoot, "contain-root");
    const inside = path.join(base, "mission");
    const sibling = path.join(cleanupRoot, "contain-root-neighbor");
    expect(isPathInsideRoot(inside, base)).toBe(true);
    expect(isPathInsideRoot(base, base)).toBe(true);
    expect(isPathInsideRoot(sibling, base)).toBe(false);
    expect(isPathInsideRoot(path.join(base, ".."), base)).toBe(false);
  });

  it("uses one notes precedence across current-only, legacy-only, both, and neither", async () => {
    for (const [name, files, missing] of [
      ["current", ["NOTES.md"], false],
      ["legacy", ["MISSION_NOTES.md"], false],
      ["both", ["NOTES.md", "MISSION_NOTES.md"], false],
      ["neither", [], true],
    ] as const) {
      const missionName = `notes-${name}`;
      const missionDir = path.join(missionsRoot, missionName);
      fs.mkdirSync(missionDir, { recursive: true });
      fs.writeFileSync(path.join(missionDir, "SPEC.md"), `---\nid: OPR.8.9.${name.length}\nintent: notes\n---\n# notes\n`, "utf8");
      fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
      for (const file of files) fs.writeFileSync(path.join(missionDir, file), file, "utf8");

      const response = await app.request(`/api/scope/audit?mission=${missionName}`);
      const body = await response.json() as { mission: { findings: Array<{ kind: string; message: string }> } };
      const finding = body.mission.findings.find((item) => item.kind === "missing_mission_notes");
      expect(Boolean(finding), name).toBe(missing);
      if (finding) expect(finding.message).toMatch(/NOTES\.md.*MISSION_NOTES\.md/);
    }
  });

  // SPEC.md compatibility — a node carrying BOTH authored files is invisible without this. Advisory
  // by construction: low severity, and `ok` must stay true so it can never gate a build.
  it("advises (never blocks) when a mission AND a slice each carry both SPEC.md and README.md", async () => {
    const missionDir = path.join(missionsRoot, "both-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "SPEC.md"), "---\nid: OPR.99.0.2\n---\n# live\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "README.md"), "---\nid: OPR.99.0.2\n---\n# stale\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    const sliceDir = path.join(missionDir, "slices", "01-both");
    fs.mkdirSync(sliceDir, { recursive: true });
    fs.writeFileSync(path.join(sliceDir, "SPEC.md"), "---\nid: OPR.99.0.2.1\n---\n# live\n", "utf8");
    fs.writeFileSync(path.join(sliceDir, "README.md"), "---\nid: OPR.99.0.2.1\n---\n# stale\n", "utf8");
    fs.writeFileSync(path.join(sliceDir, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=both-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as {
      mission: { findings: Array<{ kind: string; severity: string; message: string }> };
      slices: Array<{ name: string; findings: Array<{ kind: string; severity: string }> }>;
    };

    const m = body.mission.findings.find((f) => f.kind === "shadowed_node_file");
    expect(m).toBeDefined();
    expect(m!.severity).toBe("low");
    expect(m!.message).toContain("SPEC.md");
    const sl = body.slices.find((s) => s.name === "01-both")!.findings.find((f) => f.kind === "shadowed_node_file");
    expect(sl).toBeDefined();
    expect(sl!.severity).toBe("low");
  });

  it("says when another mission has a slice of the same name, which the slice list would hide", async () => {
    for (const mission of ["alpha", "beta"]) {
      const sliceDir = path.join(missionsRoot, mission, "slices", "01-login");
      fs.mkdirSync(sliceDir, { recursive: true });
      fs.writeFileSync(path.join(missionsRoot, mission, "SPEC.md"), "# mission\n", "utf8");
      fs.writeFileSync(path.join(sliceDir, "SPEC.md"), "# login\n", "utf8");
    }
    fs.mkdirSync(path.join(missionsRoot, "alpha", "slices", "02-only-here"), { recursive: true });
    const res = await app.request("/api/scope/audit?mission=alpha");
    const body = await res.json() as { ok: boolean; slices: Array<{ name: string; findings: Array<{ kind: string; severity: string; message: string }> }> };
    const shared = body.slices.find((s) => s.name === "01-login")!.findings.find((f) => f.kind === "slice_name_shared");
    expect(shared).toMatchObject({ severity: "low", message: expect.stringContaining("beta") });
    expect(body.slices.find((s) => s.name === "02-only-here")!.findings.some((f) => f.kind === "slice_name_shared")).toBe(false);
  });

  it("names the slices of one mission that share an ID, closed/ included", async () => {
    const missionDir = path.join(missionsRoot, "alpha");
    // A valid ID and a PROGRESS.md each, so the audit succeeds apart from the shared ID.
    for (const [folder, id] of [
      [".", "OPR.0.3.2"],
      ["slices/01-login", "OPR.0.3.2.1"],
      ["slices/02-logout", "OPR.0.3.2.2"],
      ["closed/03-signup", "OPR.0.3.2.1"],
    ]) {
      fs.mkdirSync(path.join(missionDir, folder!), { recursive: true });
      fs.writeFileSync(path.join(missionDir, folder!, "SPEC.md"), `---\nid: ${id}\n---\n# node\n`, "utf8");
      fs.writeFileSync(path.join(missionDir, folder!, "PROGRESS.md"), "# progress\n", "utf8");
    }
    const res = await app.request("/api/scope/audit?mission=alpha");
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; mission: { findings: Array<{ kind: string; severity: string; message: string }> } };
    expect(body.ok).toBe(true);
    expect(body.mission.findings.filter((f) => f.kind === "slice_id_shared")).toEqual([expect.objectContaining({
      severity: "low",
      message: 'Slices closed/03-signup, slices/01-login share the ID "OPR.0.3.2.1".',
    })]);
  });

  it("says nothing about a node that has only ONE authored file", async () => {
    const missionDir = path.join(missionsRoot, "single-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "SPEC.md"), "---\nid: OPR.99.0.3\n---\n# only\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=single-mission");
    const body = await res.json() as { mission: { findings: Array<{ kind: string }> } };
    expect(body.mission.findings.some((f) => f.kind === "shadowed_node_file")).toBe(false);
  });

  it("README-less NN-slug slice dir with no PROGRESS emits missing_id + missing_progress", async () => {
    const missionDir = path.join(missionsRoot, "test-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "README.md"), "---\nid: OPR.99.0.1\n---\n# test\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    const sliceDir = path.join(missionDir, "slices", "02-bare");
    fs.mkdirSync(sliceDir, { recursive: true });

    const res = await app.request("/api/scope/audit?mission=test-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; slices: Array<{ name: string; findings: Array<{ kind: string }> }> };
    expect(body.ok).toBe(false);
    const bare = body.slices.find((s) => s.name === "02-bare");
    expect(bare).toBeDefined();
    expect(bare!.findings.some((f) => f.kind === "missing_id")).toBe(true);
    expect(bare!.findings.some((f) => f.kind === "missing_progress")).toBe(true);
  });

  // Parity with the CLI audit (#1016): `rig scope slice create` numbers past 99, so the route accepts the 100-… and
  // 1000-… directories it makes. A single-digit or non-numeric name is still flagged.
  async function directoryNamingFinding(name: string): Promise<boolean> {
    const missionDir = path.join(missionsRoot, "numbered-mission");
    fs.mkdirSync(path.join(missionDir, "slices", name), { recursive: true });
    fs.writeFileSync(path.join(missionDir, "README.md"), "---\nid: OPR.99.0.1\n---\n# numbered\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "slices", name, "README.md"),
      "---\nid: OPR.99.0.1.100\nprogress_rail: readme-only\n---\n# numbered slice\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=numbered-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as { slices: Array<{ name: string; findings: Array<{ kind: string; message: string }> }> };
    const slice = body.slices.find((s) => s.name === name);
    expect(slice).toBeDefined();
    return slice!.findings.some((f) => f.kind === "id_convention_violation" && f.message.startsWith("Directory "));
  }

  it.each(["99-last-two-digit", "100-hundredth", "1000-thousandth"])("accepts the generated slice directory %s", async (name) => {
    expect(await directoryNamingFinding(name)).toBe(false);
  });

  it.each(["9-single", "bad-name"])("still flags a malformed slice directory %s", async (name) => {
    expect(await directoryNamingFinding(name)).toBe(true);
  });

  it("orphan_progress: slice with PROGRESS.md but no README.md", async () => {
    const missionDir = path.join(missionsRoot, "test-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "README.md"), "---\nid: OPR.99.0.1\n---\n# test\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    const sliceDir = path.join(missionDir, "slices", "03-orphan");
    fs.mkdirSync(sliceDir, { recursive: true });
    fs.writeFileSync(path.join(sliceDir, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=test-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; slices: Array<{ name: string; railStatus: string; findings: Array<{ kind: string }> }> };
    expect(body.ok).toBe(false);
    const orphan = body.slices.find((s) => s.name === "03-orphan");
    expect(orphan).toBeDefined();
    expect(orphan!.railStatus).toBe("malformed");
    expect(orphan!.findings.some((f) => f.kind === "orphan_progress")).toBe(true);
  });

  it("clean mission with valid slice returns ok:true", async () => {
    const missionDir = path.join(missionsRoot, "clean-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "README.md"), "---\nid: OPR.99.0.2\n---\n# clean\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "MISSION_BRIEF.md"), VALID_MISSION_BRIEF, "utf8");
    fs.writeFileSync(path.join(missionDir, "MISSION_NOTES.md"), "# Notes\n", "utf8");
    const sliceDir = path.join(missionDir, "slices", "01-good");
    fs.mkdirSync(sliceDir, { recursive: true });
    fs.writeFileSync(path.join(sliceDir, "README.md"), validSliceReadme("---\nid: OPR.99.0.2.1\n---", "good"), "utf8");
    fs.writeFileSync(path.join(sliceDir, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=clean-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; totalFindings: number };
    expect(body.ok).toBe(true);
    expect(body.totalFindings).toBe(0);
  });

  it("surfaces the advisory dependency graph with ready, waiting, and malformed-edge honesty", async () => {
    const missionName = "graph-mission";
    const missionDir = path.join(missionsRoot, missionName);
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "SPEC.md"), "---\nid: OPR.9.8.6\nintent: graph\ndepends_on: []\n---\n# graph\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "NOTES.md"), "# Notes\n", "utf8");

    const writeSlice = (bucket: "slices" | "closed", name: string, id: string, dependsOn: string): void => {
      const sliceDir = path.join(missionDir, bucket, name);
      fs.mkdirSync(sliceDir, { recursive: true });
      fs.writeFileSync(
        path.join(sliceDir, "SPEC.md"),
        validSliceReadme(`---\nid: ${id}\nstatus: active\ndepends_on: ${dependsOn}\n---`, name),
        "utf8",
      );
      if (bucket === "slices") fs.writeFileSync(path.join(sliceDir, "PROGRESS.md"), "# Progress\n", "utf8");
    };
    writeSlice("closed", "01-foundation", "OPR.9.8.6.1", "[]");
    writeSlice("slices", "02-ready", "OPR.9.8.6.2", "[OPR.9.8.6.1]");
    writeSlice("slices", "03-waiting", "OPR.9.8.6.3", "[OPR.9.8.6.4]");
    writeSlice("slices", "04-active-dependency", "OPR.9.8.6.4", "[]");
    writeSlice("slices", "05-stale-edge", "OPR.9.8.6.5", "[OPR.9.8.6.999, OPR.9.9.1.1]");
    writeSlice("slices", "06-malformed-edge", "OPR.9.8.6.6", "not-a-list");

    const res = await app.request(`/api/scope/audit?mission=${missionName}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; graph?: Record<string, unknown> };
    expect(body.ok).toBe(true);
    expect(body.graph).toEqual({
      mission: { id: "OPR.9.8.6", name: missionName, dependsOn: [] },
      nodes: [
        { id: "OPR.9.8.6.2", name: "02-ready", dependsOn: ["OPR.9.8.6.1"] },
        { id: "OPR.9.8.6.3", name: "03-waiting", dependsOn: ["OPR.9.8.6.4"] },
        { id: "OPR.9.8.6.4", name: "04-active-dependency", dependsOn: [] },
        { id: "OPR.9.8.6.5", name: "05-stale-edge", dependsOn: [] },
        { id: "OPR.9.8.6.6", name: "06-malformed-edge", dependsOn: [] },
      ],
      ready: ["OPR.9.8.6.2", "OPR.9.8.6.4", "OPR.9.8.6.5", "OPR.9.8.6.6"],
      waiting: [{ id: "OPR.9.8.6.3", on: ["OPR.9.8.6.4"] }],
      advisories: [
        { id: "OPR.9.8.6.5", dependency: "OPR.9.8.6.999", kind: "missing_sibling", message: "Dependency does not resolve to a sibling and was ignored." },
        { id: "OPR.9.8.6.5", dependency: "OPR.9.9.1.1", kind: "outside_parent", message: "Dependency is outside this mission and was ignored." },
        { id: "OPR.9.8.6.6", kind: "invalid_field", message: "depends_on must be a list of sibling dot-IDs; the value was ignored." },
      ],
    });
  });

  it("mission missing NOTES returns one advisory without reviving the retired brief gate", async () => {
    const missionDir = path.join(missionsRoot, "briefless-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "README.md"), "---\nid: OPR.99.0.3\n---\n# briefless\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=briefless-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      mission: { findings: Array<{ kind: string; severity: string; path: string; remediation: string }> };
      totalFindings: number;
    };
    expect(body.ok).toBe(true);
    expect(body.totalFindings).toBe(1);
    expect(body.mission.findings.some((f) => f.kind === "missing_mission_brief")).toBe(false);
    expect(body.mission.findings.find((f) => f.kind === "missing_mission_notes")).toMatchObject({
      severity: "low",
      path: path.join(missionDir, "NOTES.md"),
    });
  });

  it("done slice without PROOF.md or proof packet returns missing_proof guidance", async () => {
    const missionDir = path.join(missionsRoot, "proof-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "README.md"), "---\nid: OPR.99.0.4\n---\n# proof\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "MISSION_BRIEF.md"), VALID_MISSION_BRIEF, "utf8");
    fs.writeFileSync(path.join(missionDir, "MISSION_NOTES.md"), "# Notes\n", "utf8");
    const doneSlice = path.join(missionDir, "slices", "01-done");
    fs.mkdirSync(path.join(doneSlice, "proof"), { recursive: true });
    fs.writeFileSync(path.join(doneSlice, "README.md"), validSliceReadme("---\nid: OPR.99.0.4.1\nstatus: done\n---", "done"), "utf8");
    fs.writeFileSync(path.join(doneSlice, "PROGRESS.md"), "# Progress\n", "utf8");
    const wipSlice = path.join(missionDir, "slices", "02-wip");
    fs.mkdirSync(wipSlice, { recursive: true });
    fs.writeFileSync(path.join(wipSlice, "README.md"), validSliceReadme("---\nid: OPR.99.0.4.2\nstatus: wip\n---", "wip"), "utf8");
    fs.writeFileSync(path.join(wipSlice, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=proof-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      slices: Array<{ name: string; findings: Array<{ kind: string; severity: string; path: string; remediation: string }> }>;
      totalFindings: number;
    };
    expect(body.ok).toBe(true);
    const done = body.slices.find((s) => s.name === "01-done");
    const wip = body.slices.find((s) => s.name === "02-wip");
    expect(done?.findings.find((f) => f.kind === "missing_proof")).toMatchObject({
      severity: "medium",
      path: path.join(doneSlice, "PROOF.md"),
    });
    expect(done?.findings.find((f) => f.kind === "missing_proof")?.remediation).toMatch(/proof\//);
    expect(done?.findings.some((f) => f.kind === "missing_impl_prd")).toBe(false);
    expect(wip?.findings.some((f) => f.kind === "missing_proof")).toBe(false);
    expect(body.totalFindings).toBe(1);
  });

  it("proof-packet-backed proven slice without root proof returns missing_proof", async () => {
    const dogfoodRoot = path.join(cleanupRoot, "dogfood-evidence");
    fs.mkdirSync(dogfoodRoot, { recursive: true });
    indexer = new SliceIndexer({ slicesRoot: missionsRoot, dogfoodEvidenceRoot: dogfoodRoot, db });
    app = buildApp(indexer);

    const missionDir = path.join(missionsRoot, "proof-packet-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "README.md"), "---\nid: OPR.99.0.5\n---\n# proof packet\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "MISSION_BRIEF.md"), VALID_MISSION_BRIEF, "utf8");
    fs.writeFileSync(path.join(missionDir, "MISSION_NOTES.md"), "# Notes\n", "utf8");
    const sliceDir = path.join(missionDir, "slices", "03-proof-backed");
    fs.mkdirSync(sliceDir, { recursive: true });
    fs.writeFileSync(path.join(sliceDir, "README.md"), validSliceReadme("---\nid: OPR.99.0.5.3\nstatus: active\n---", "proof backed"), "utf8");
    fs.writeFileSync(path.join(sliceDir, "PROGRESS.md"), "# Progress\n", "utf8");
    const packetDir = path.join(dogfoodRoot, "03-proof-backed-20260625");
    fs.mkdirSync(packetDir, { recursive: true });
    fs.writeFileSync(path.join(packetDir, "capture.md"), "proof packet exists\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=proof-packet-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      slices: Array<{ name: string; findings: Array<{ kind: string; severity: string; path: string; remediation: string }> }>;
      totalFindings: number;
    };
    expect(body.ok).toBe(true);
    const slice = body.slices.find((s) => s.name === "03-proof-backed");
    expect(slice?.findings.find((f) => f.kind === "missing_proof")).toMatchObject({
      severity: "medium",
      path: path.join(sliceDir, "PROOF.md"),
    });
    expect(body.totalFindings).toBe(1);
  });

  it("counts dot-prefixed markdown proof artifacts toward populated proof/ while still ignoring hidden non-markdown metadata", async () => {
    const missionDir = path.join(missionsRoot, "dotdot-proof-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "SPEC.md"), "---\nid: OPR.99.0.6\n---\n# mission\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "NOTES.md"), "# Notes\n", "utf8");

    const dotdotSlice = path.join(missionDir, "slices", "01-dotdot-proof");
    fs.mkdirSync(path.join(dotdotSlice, "proof"), { recursive: true });
    fs.writeFileSync(path.join(dotdotSlice, "SPEC.md"), validSliceReadme("---\nid: OPR.99.0.6.1\nstatus: done\n---", "dotdot"), "utf8");
    fs.writeFileSync(path.join(dotdotSlice, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(dotdotSlice, "PROOF.md"), "# Proof\n", "utf8");
    fs.writeFileSync(
      path.join(dotdotSlice, "proof", "..notes.md"),
      "---\nslice: OPR.99.0.6.1\ncandidate_sha: abc1234\nartifact_type: qa\nverdict: CLEAR\nmoney_evidence: verified\n---\nbody\n",
      "utf8",
    );

    const dsStoreSlice = path.join(missionDir, "slices", "02-hidden-only");
    fs.mkdirSync(path.join(dsStoreSlice, "proof"), { recursive: true });
    fs.writeFileSync(path.join(dsStoreSlice, "SPEC.md"), validSliceReadme("---\nid: OPR.99.0.6.2\nstatus: done\n---", "hidden"), "utf8");
    fs.writeFileSync(path.join(dsStoreSlice, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(dsStoreSlice, "PROOF.md"), "# Proof\n", "utf8");
    fs.writeFileSync(path.join(dsStoreSlice, "proof", ".DS_Store"), "finder metadata", "utf8");

    const res = await app.request("/api/scope/audit?mission=dotdot-proof-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as {
      slices: Array<{ name: string; findings: Array<{ kind: string }> }>;
    };
    const dotdot = body.slices.find((s) => s.name === "01-dotdot-proof");
    const hidden = body.slices.find((s) => s.name === "02-hidden-only");
    expect(dotdot?.findings.some((f) => f.kind === "missing_proof")).toBe(false);
    expect(dotdot?.findings.some((f) => f.kind === "proof_artifact_c1_invalid")).toBe(false);
    expect(hidden?.findings.some((f) => f.kind === "missing_proof")).toBe(true);
  });

  it("counts readable '..notes.md' toward populated proof/ even beside a dangling hidden markdown sibling", async () => {
    const missionDir = path.join(missionsRoot, "dotdot-dangling-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "SPEC.md"), "---\nid: OPR.99.0.7\n---\n# mission\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "NOTES.md"), "# Notes\n", "utf8");

    const dotdotSlice = path.join(missionDir, "slices", "01-dotdot-dangling");
    fs.mkdirSync(path.join(dotdotSlice, "proof"), { recursive: true });
    fs.writeFileSync(path.join(dotdotSlice, "SPEC.md"), validSliceReadme("---\nid: OPR.99.0.7.1\nstatus: done\n---", "dotdot"), "utf8");
    fs.writeFileSync(path.join(dotdotSlice, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(dotdotSlice, "PROOF.md"), "# Proof\n", "utf8");
    fs.writeFileSync(
      path.join(dotdotSlice, "proof", "..notes.md"),
      "---\nslice: OPR.99.0.7.1\ncandidate_sha: abc1234\nartifact_type: qa\nverdict: CLEAR\nmoney_evidence: verified\n---\nbody\n",
      "utf8",
    );
    fs.symlinkSync(
      path.join(missionDir, "does-not-exist.md"),
      path.join(dotdotSlice, "proof", "..dangling.md"),
    );

    const dsStoreSlice = path.join(missionDir, "slices", "02-hidden-only");
    fs.mkdirSync(path.join(dsStoreSlice, "proof"), { recursive: true });
    fs.writeFileSync(path.join(dsStoreSlice, "SPEC.md"), validSliceReadme("---\nid: OPR.99.0.7.2\nstatus: done\n---", "hidden"), "utf8");
    fs.writeFileSync(path.join(dsStoreSlice, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(dsStoreSlice, "PROOF.md"), "# Proof\n", "utf8");
    fs.writeFileSync(path.join(dsStoreSlice, "proof", ".DS_Store"), "finder metadata", "utf8");

    const res = await app.request("/api/scope/audit?mission=dotdot-dangling-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as {
      slices: Array<{ name: string; findings: Array<{ kind: string }> }>;
    };
    const dotdot = body.slices.find((s) => s.name === "01-dotdot-dangling");
    const hidden = body.slices.find((s) => s.name === "02-hidden-only");
    expect(dotdot?.findings.some((f) => f.kind === "missing_proof")).toBe(false);
    expect(hidden?.findings.some((f) => f.kind === "missing_proof")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// qitem-43d69e17 — /api/scope/audit composite-operation load contract. The
// route loops mission slice dirs calling indexer.get(entry) per slice
// (routes/scope-audit.ts:148) with NO prior list(): on 5c95a8ee each
// uncached get builds its own membership batch — 2N scans (80 at 40
// slices, guard-measured). Contract: one audit request = a CONSTANT number
// of queue_items scan executions. This route performs no other queue reads
// (verified by source grep), so the count-EVERYTHING rule applies cleanly
// (LIKE and non-LIKE; INSERTs and PK point lookups WHERE qitem_id IN
// excluded).
// ---------------------------------------------------------------------------

describe("qitem-43d69e17 — audit route total queue-scan load contract", () => {
  function instrumentQueueScans(target: Database.Database): () => number {
    let n = 0;
    const origPrepare = target.prepare.bind(target);
    (target as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      const stmt = origPrepare(sql) as unknown as Record<string, (...a: unknown[]) => unknown>;
      const isScan = /from\s+queue_items/i.test(sql)
        && !/^\s*insert/i.test(sql)
        && !/where\s+qitem_id\s+in/i.test(sql);
      if (!isScan) return stmt;
      return {
        all: (...a: unknown[]) => { n++; return stmt.all!(...a); },
        iterate: (...a: unknown[]) => { n++; return stmt.iterate!(...a); },
        get: (...a: unknown[]) => { n++; return stmt.get!(...a); },
        run: (...a: unknown[]) => stmt.run!(...a),
      };
    };
    return () => n;
  }

  it("one GET /api/scope/audit over 40 valid slices executes <= 4 total queue_items scans; response semantics fully retained", async () => {
    const missionDir = path.join(missionsRoot, "load-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "README.md"), "---\nid: OPR.99.0.9\n---\n# load mission\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "MISSION_BRIEF.md"), VALID_MISSION_BRIEF, "utf8");
    fs.writeFileSync(path.join(missionDir, "MISSION_NOTES.md"), "# Notes\n", "utf8");
    const sliceNames: string[] = [];
    for (let i = 0; i < 40; i++) {
      const name = `${String(i + 1).padStart(2, "0")}-load-topic`;
      sliceNames.push(name);
      const sliceDir = path.join(missionDir, "slices", name);
      fs.mkdirSync(sliceDir, { recursive: true });
      fs.writeFileSync(
        path.join(sliceDir, "README.md"),
        validSliceReadme(`---\nid: OPR.99.0.9.${i + 1}\nstatus: active\n---`, name),
        "utf8",
      );
      fs.writeFileSync(path.join(sliceDir, "PROGRESS.md"), "# Progress\n", "utf8");
    }
    // One queue row matching nothing: membership scans dominate; no
    // per-slice IN lookups fire.
    db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body)
       VALUES ('q-lone', '2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z', 'a@r', 'b@r', 'done', 'routine', 'fixture')`,
    ).run();

    const scans = instrumentQueueScans(db);
    const res = await app.request("/api/scope/audit?mission=load-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      mission: { name: string; railStatus: string };
      slices: Array<{ name: string; railStatus: string; findings: Array<{ kind: string }> }>;
      totalFindings: number;
    };
    // Semantic parity: every slice audited and retained, shapes intact.
    expect(body.mission.name).toBe("load-mission");
    expect(body.slices.map((s) => s.name).sort()).toEqual([...sliceNames].sort());
    expect(body.slices).toHaveLength(40);
    for (const s of body.slices) {
      expect(s.railStatus).toBe("present"); // README + PROGRESS both exist
    }
    // Valid convention slices + populated mission files: no findings at all.
    expect(body.totalFindings).toBe(0);
    expect(body.ok).toBe(true);
    // Pre-fix on 5c95a8ee: 40 uncached gets x 2 membership scans = 80.
    // Contract: constant.
    expect(scans()).toBeLessThanOrEqual(4);
  });

  it("#2727 treats an in-place status: done slice as satisfied in dependencyGraph.ready", async () => {
    const missionDir = path.join(missionsRoot, "inplace-done-mission");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "SPEC.md"), `---\nid: OPR.99.0.10\n---\n${VALID_MISSION_BRIEF}`, "utf8");
    fs.writeFileSync(path.join(missionDir, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(missionDir, "NOTES.md"), "# Notes\n", "utf8");

    const s1 = path.join(missionDir, "slices", "01-delivered");
    fs.mkdirSync(path.join(s1, "proof"), { recursive: true });
    fs.writeFileSync(path.join(s1, "SPEC.md"), validSliceReadme("---\nid: OPR.99.0.10.1\nstatus: done\n---", "01-delivered"), "utf8");
    fs.writeFileSync(path.join(s1, "PROGRESS.md"), "# Progress\n", "utf8");
    fs.writeFileSync(path.join(s1, "proof", "qa.md"), "QA pass\n", "utf8");

    const s2 = path.join(missionDir, "slices", "02-next");
    fs.mkdirSync(s2, { recursive: true });
    fs.writeFileSync(path.join(s2, "SPEC.md"), validSliceReadme("---\nid: OPR.99.0.10.2\nstatus: active\ndepends_on: [OPR.99.0.10.1]\n---", "02-next"), "utf8");
    fs.writeFileSync(path.join(s2, "PROGRESS.md"), "# Progress\n", "utf8");

    const res = await app.request("/api/scope/audit?mission=inplace-done-mission");
    expect(res.status).toBe(200);
    const body = await res.json() as {
      graph: { ready: string[]; waiting: Array<{ slice: string; waitingOn: string[] }> };
    };
    expect(body.graph.ready).toEqual(["OPR.99.0.10.2"]);
    expect(body.graph.waiting).toEqual([]);
  });
});
