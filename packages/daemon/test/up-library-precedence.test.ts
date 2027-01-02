// A bare name that names a library rig spec launches that spec fresh, through every door (MCP rig_up and the raw API as
// rig up does): an archived rig of that name is named in the answer with the way back, never restored or unarchived.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import type { SpecLibraryEntry } from "../src/domain/spec-library-service.js";

describe("/api/up: a library name launches the library, and names an archived namesake", () => {
  let root: string;
  let db: ReturnType<typeof createFullTestDb>;
  let setup: ReturnType<typeof createTestApp>;
  let entries: SpecLibraryEntry[];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "up-library-"));
    vi.stubEnv("OPENRIG_HOME", path.join(root, "home"));
    fs.mkdirSync(path.join(root, "home"), { recursive: true });
    const spec = path.join(root, "starter.yaml");
    fs.writeFileSync(spec, stringify({ version: "0.2", name: "starter",
      pods: [{ id: "crew", label: "Crew", members: [{ id: "a", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: "." }], edges: [] }], edges: [] }));
    entries = [{ id: "builtin:starter", kind: "rig", name: "starter", version: "0.2", sourceType: "builtin", sourcePath: spec, relativePath: "starter.yaml", updatedAt: "2026-12-28T00:00:00Z" }];
    db = createFullTestDb();
    const tmux = mockTmuxAdapter();
    tmux.probeSession = vi.fn(async () => ({ state: "absent" as const }));
    const disk = { exists: fs.existsSync, readFile: (p: string) => fs.readFileSync(p, "utf8") };
    setup = createTestApp(db, { tmux, podInstantiatorFsOps: disk, upRouterFsOps: { ...disk, readHead: (p, n) => fs.readFileSync(p).subarray(0, n) },
      appDeps: { specLibraryService: { list: (f?: { kind?: string }) => entries.filter((e) => !f?.kind || e.kind === f.kind) } } } as never);
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  const up = async (body: Record<string, unknown>) => {
    const res = await setup.app.request("/api/up", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const archivedStarter = () => { const r = setup.rigRepo.createRig("starter"); setup.rigRepo.archiveRig(r.id); return r; };
  const isArchived = (id: string) => (db.prepare("SELECT archived_at FROM rigs WHERE id = ?").get(id) as { archived_at: string | null }).archived_at !== null;

  it("an archived starter against the library starter: the library launches, the archived rig is named and stays archived", async () => {
    const archived = archivedStarter();
    const res = await up({ sourceRef: "starter", cwdOverride: root, autoApprove: true });
    expect(res.body.unarchived).toBeUndefined();
    expect(res.body.rigId).not.toBe(archived.id);
    expect(isArchived(archived.id)).toBe(true);
    expect(JSON.stringify(res.body.warnings)).toContain(`an archived rig named \\"starter\\" exists (${archived.id}); this launches the library's starter fresh. To bring the archived one back too: rig unarchive ${archived.id}, then restore it by its id (rig snapshot list ${archived.id}, then rig restore <snapshotId> --rig ${archived.id}); rig up starter --existing would now find two.`);
  });

  it("first-project, the starter's alias, takes the same answer and names the archived starter", async () => {
    const archived = archivedStarter();
    const res = await up({ sourceRef: "first-project", cwdOverride: root, autoApprove: true });
    expect(res.body.unarchived).toBeUndefined();
    expect(isArchived(archived.id)).toBe(true);
    expect(JSON.stringify(res.body.warnings)).toContain(`archived rig named \\"starter\\" exists (${archived.id})`);
  });

  it("a built-in with no working directory says so, names the archived rig, and restores nothing", async () => {
    const archived = archivedStarter();
    const res = await up({ sourceRef: "starter" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "library_cwd_required" });
    expect(JSON.stringify(res.body.warnings)).toContain(archived.id);
    expect(isArchived(archived.id)).toBe(true);
  });

  it("existing: true (rig up --existing) still means the rig's name: the archived rig is restored and unarchived", async () => {
    const archived = archivedStarter();
    const res = await up({ sourceRef: "starter", existing: true, plan: true });
    expect(res.body).toMatchObject({ unarchived: { rigId: archived.id, applied: false } });
  });

  it("a name that isn't a library spec still restores its archived rig, as before", async () => {
    const r = setup.rigRepo.createRig("not-a-spec"); setup.rigRepo.archiveRig(r.id);
    const res = await up({ sourceRef: "not-a-spec", plan: true });
    expect(res.body).toMatchObject({ unarchived: { rigId: r.id, applied: false } });
  });
});
