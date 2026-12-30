import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextCommand } from "../src/commands/context.js";
import type { DaemonClient } from "../src/client.js";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { ContextPackLibraryService } from "../../daemon/src/domain/context-packs/context-pack-library-service.js";
import { contextPacksRoutes } from "../../daemon/src/routes/context-packs.js";

const homes: string[] = [];
const WORLD = "# World context\nKeep this even when situated work cannot compose.";
type Run = { logs: string[]; errors: string[]; exitCode: number | undefined };
type World = { profile: string | null; pieces: Array<{ atomId: string; text: string }>; note?: string; error?: string };
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture({ inside = false, complete = false, runtime = "codex" } = {}) {
  const home = mkdtempSync(join(tmpdir(), "work-install-real-route-")); homes.push(home);
  const workspace = join(home, "workspace"), project = inside ? workspace : join(home, "project");
  const mission = join(project, "missions", "release"), slice = join(mission, "slices", "01-work");
  const libraryRoot = join(home, "context"), pack = join(libraryRoot, "packs", "world");
  mkdirSync(workspace, { recursive: true }); mkdirSync(slice, { recursive: true }); mkdirSync(pack, { recursive: true });
  writeFileSync(join(workspace, "workspace.yaml"), `projects:\n  - { id: selected, root: ${project}, rigs: [walk] }\n  - { id: other, root: ${home}, rigs: [other] }\n`);
  writeFileSync(join(project, "project.yaml"), "id: selected\n");
  writeFileSync(join(project, "SPEC.md"), "# Selected project");
  writeFileSync(join(mission, "SPEC.md"), "# Selected mission");
  writeFileSync(join(slice, "SPEC.md"), "# Selected slice");
  writeFileSync(join(mission, "PROGRESS.md"), "# Mission progress");
  writeFileSync(join(slice, "PROGRESS.md"), "# Slice progress");
  if (complete) writeFileSync(join(mission, "mission.yaml"), "composition: {}\n");
  writeFileSync(join(pack, "world.md"), WORLD);
  writeFileSync(join(pack, "manifest.yaml"), `name: route-world
version: "1"
taxonomy: world
files: [{ path: world.md, role: world }]
atoms:
  - { id: world, address: world.md, taxonomy: world, situations: [fresh], purpose: depth, order: 1, priority: core }
profiles:
  - id: work
    situations: [fresh]
    runtimes: [claude, codex]
    phases:
      - { id: world, atoms: [world] }
      - { id: work, context: [project, mission, slice] }
`);
  writeFileSync(join(libraryRoot, "system-world.yaml"), `schema: openrig.system-world/v0alpha1
id: route-fixture
version: "1"
context: [{ ref: packs/world, profiles: { claude: work, codex: work } }]
skills: []
`);
  for (const [key, value] of Object.entries({
    OPENRIG_HOME: join(home, "home"), OPENRIG_WORKSPACE_ROOT: workspace,
    OPENRIG_WORKSPACE_CATALOG_PATH: join(workspace, "workspace.yaml"), OPENRIG_WORKSPACE_SLICES_ROOT: join(workspace, "missions"),
    OPENRIG_CONTEXT_ROOT: libraryRoot, OPENRIG_CONTEXT_SYSTEM_WORLD: "system-world.yaml",
    OPENRIG_TOPOLOGY_ROOT: join(home, "topology"), OPENRIG_SESSION_NAME: "driver@walk", OPENRIG_RUNTIME: runtime,
  })) vi.stubEnv(key, value);
  const library = new ContextPackLibraryService({ roots: [{ path: libraryRoot, sourceType: "user_file" }] });
  library.scan();
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("contextPackLibrary" as never, library); await next(); });
  app.route("/api/context-packs", contextPacksRoutes());
  const requests: Array<{ path: string; status: number; data: Record<string, unknown> }> = [];
  const client = {
    baseUrl: "http://127.0.0.1:7433",
    get: async (path: string) => {
      const response = await app.request(path), data = await response.json() as Record<string, unknown>;
      if (path.startsWith("/api/context-packs/library/by-ref/profile?")) requests.push({ path, status: response.status, data });
      return { status: response.status, data };
    },
  } as unknown as DaemonClient;
  const deps: StatusDeps = {
    lifecycleDeps: {
      fetch: vi.fn(async () => ({ ok: true })), isProcessAlive: vi.fn(() => true),
      readFile: vi.fn((path: string) => path === STATE_FILE
        ? JSON.stringify({ pid: 123, port: 7433, db: "fixture.sqlite", startedAt: "2026-12-30T00:00:00Z" } as DaemonState) : null),
      exists: vi.fn((path: string) => path === STATE_FILE),
    } as unknown as LifecycleDeps,
    clientFactory: () => client,
  };
  const run = async (args: string[]): Promise<Run> => {
    const logs: string[] = [], errors: string[] = [], savedExit = process.exitCode;
    const out = vi.spyOn(console, "log").mockImplementation((...values) => { logs.push(values.map(String).join(" ")); });
    const err = vi.spyOn(console, "error").mockImplementation((...values) => { errors.push(values.map(String).join(" ")); });
    process.exitCode = undefined;
    try {
      await contextCommand(deps).exitOverride().parseAsync(args, { from: "user" });
      return { logs, errors, exitCode: process.exitCode };
    } finally { process.exitCode = savedExit; out.mockRestore(); err.mockRestore(); }
  };
  return {
    requests, project, mission, run,
    work: (explicit = false) => run(["work-install", "--mission", "release", "--slice", "01-work", "--deliver", "--json", ...(explicit ? ["--project", "selected"] : [])]),
  };
}

const worldOf = (run: Run) => (JSON.parse(run.logs.join("")) as { worldContent: World[] }).worldContent[0]!;

describe("work-install through the real profile route", () => {
  it.each(["claude", "codex"])("keeps %s world context for implicit outside work without mission.yaml", async runtime => {
    const f = fixture({ runtime }), result = await f.work();
    expect(result.exitCode, result.logs.join("\n")).toBeUndefined();
    const world = worldOf(result);
    expect(world.error).toBeUndefined(); expect(world.profile).toBeNull();
    expect(world.pieces.map(piece => piece.text)).toEqual([WORLD]);
    expect(world.note).toMatch(/mission.yaml|needs situated project/);
    const last = new URL(f.requests.at(-1)!.path, "http://fixture.invalid").searchParams;
    for (const key of ["profile", "project", "mission", "slice"]) expect(last.has(key)).toBe(false);
  });

  it("keeps an inside-workspace incomplete profile as an error", async () => {
    const f = fixture({ inside: true }), result = await f.work();
    expect(result.exitCode).toBe(1);
    expect(worldOf(result).pieces).toEqual([]); expect(worldOf(result).error).toContain("mission.yaml");
    expect(f.requests).toHaveLength(1); expect(f.requests[0]).toMatchObject({ status: 422, data: { error: "profile_compose_failed" } });
  });

  it("keeps explicitly selected outside work as an error", async () => {
    const f = fixture(), result = await f.work(true);
    expect(result.exitCode).toBe(1); expect(worldOf(result).pieces).toEqual([]);
    expect(worldOf(result).error).toContain("mission.yaml");
    expect(f.requests).toHaveLength(1); expect(f.requests[0]!.status).toBe(422);
  });

  it("keeps direct profile --project as an error", async () => {
    const f = fixture();
    const result = await f.run(["profile", "packs/world", "--situation", "fresh", "--runtime", "codex", "--profile", "work", "--project", "selected", "--mission", "release", "--slice", "01-work", "--json"]);
    expect(result.exitCode).toBe(1);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({ status: 422, data: { error: "profile_compose_failed", message: expect.stringContaining("mission.yaml") } });
  });

  it("keeps a complete implicit outside profile with its selected work", async () => {
    const f = fixture({ complete: true }), result = await f.work();
    expect(result.exitCode, result.logs.join("\n")).toBeUndefined();
    const world = worldOf(result);
    expect(world.profile).toBe("work"); expect(world.note).toBeUndefined(); expect(world.error).toBeUndefined();
    expect(world.pieces.map(piece => piece.text)).toEqual(expect.arrayContaining([WORLD, "# Selected project", "# Selected mission", "# Selected slice", "composition: {}\n"]));
    expect(f.requests).toHaveLength(1); expect(f.requests[0]!.status).toBe(200);
  });
});
