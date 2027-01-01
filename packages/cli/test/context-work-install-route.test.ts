import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextCommand } from "../src/commands/context.js";
import { walkCommand } from "../src/commands/walk.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { ContextPackLibraryService } from "../../daemon/src/domain/context-packs/context-pack-library-service.js";
import { contextPacksRoutes } from "../../daemon/src/routes/context-packs.js";
import { jsonBodyErrorHandler } from "../../daemon/src/middleware/json-body-error.js";

const homes: string[] = [];
const WORLD = "# World context\nKeep this even when situated work cannot compose.";
type Run = { logs: string[]; errors: string[]; exitCode: number | undefined };
type World = { profile: string | null; pieces: Array<{ atomId: string; text: string }>; note?: string; error?: string };
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture({ inside = false, complete = false, runtime = "codex", missionFolder = "missions", movedSlicesRoot = false, projectId = "selected", manifestId = JSON.stringify(projectId), reservedAtom = false, responseFault = "", realClient = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "work-install-real-route-")); homes.push(home);
  const workspace = join(home, "workspace"), project = inside ? workspace : join(home, "project");
  const mission = join(project, missionFolder, "release"), slice = join(mission, "slices", "01-work");
  const libraryRoot = join(home, "context"), pack = join(libraryRoot, "packs", "world");
  mkdirSync(workspace, { recursive: true }); mkdirSync(slice, { recursive: true }); mkdirSync(pack, { recursive: true });
  writeFileSync(join(workspace, "workspace.yaml"), `projects:\n  - { id: ${JSON.stringify(projectId)}, root: ${project}, rigs: [walk] }\n  - { id: other, root: ${home}, rigs: [other] }\n`);
  writeFileSync(join(project, "project.yaml"), `id: ${manifestId}\nmissions: { root: ${missionFolder} }\n`);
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
${reservedAtom ? "  - { id: profile-project-spec, address: world.md, taxonomy: world, situations: [fresh], purpose: depth, order: 2, priority: core }" : ""}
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
    OPENRIG_WORKSPACE_CATALOG_PATH: join(workspace, "workspace.yaml"), OPENRIG_WORKSPACE_SLICES_ROOT: join(workspace, movedSlicesRoot ? "moved-missions" : "missions"),
    OPENRIG_CONTEXT_ROOT: libraryRoot, OPENRIG_CONTEXT_SYSTEM_WORLD: "system-world.yaml",
    OPENRIG_TOPOLOGY_ROOT: join(home, "topology"), OPENRIG_SESSION_NAME: "driver@walk", OPENRIG_RUNTIME: runtime,
  })) vi.stubEnv(key, value);
  const library = new ContextPackLibraryService({ roots: [{ path: libraryRoot, sourceType: "user_file" }] });
  library.scan();
  const app = new Hono();
  app.onError(jsonBodyErrorHandler);
  const sent: unknown[] = [];
  app.get("/api/sessions/:seat/generation-record", c => c.json({ error: "fixture_no_record" }, 404));
  app.post("/api/transport/send", async c => { sent.push(await c.req.json()); return c.json({ ok: true }); });
  app.use("/api/context-packs/library/by-ref/profile", async (c, next) => {
    if (responseFault === "work-text500" && c.req.query("project") !== undefined) throw new Error("fixture profile failure");
    if (responseFault === "all-text200") return c.text("fixture unreadable success", 200);
    await next();
  });
  app.use("*", async (c, next) => { c.set("contextPackLibrary" as never, library); await next(); });
  app.route("/api/context-packs", contextPacksRoutes());
  const requests: Array<{ path: string; status: number; data: Record<string, unknown> }> = [];
  const profileCalls: string[] = [];
  const wireReplies: Array<{ status: number; body: string }> = [];
  const client = realClient ? new DaemonClient("http://127.0.0.1:7433", {
    ownerProbe: async () => ({ state: "unknown", reason: "in-process fixture" }),
    fetchImpl: (async (input, init) => {
      const url = new URL(String(input)), path = `${url.pathname}${url.search}`;
      const profileCall = path.startsWith("/api/context-packs/library/by-ref/profile?");
      if (profileCall) profileCalls.push(path);
      const response = await app.request(path, init);
      if (profileCall) wireReplies.push({ status: response.status, body: await response.clone().text() });
      return response;
    }) as typeof fetch,
  }) : {
    baseUrl: "http://127.0.0.1:7433",
    get: async (path: string) => {
      const profileCall = path.startsWith("/api/context-packs/library/by-ref/profile?");
      if (profileCall) profileCalls.push(path);
      const fault = profileCall && (responseFault.startsWith("all") || (responseFault.startsWith("work") && new URL(path, "http://fixture.invalid").searchParams.has("project")));
      if (fault && responseFault.endsWith("throw")) throw new Error("fixture transport unavailable");
      const response = fault ? Response.json({ error: "fixture_server_error", message: "fixture HTTP failure" }, { status: 500 }) : await app.request(path);
      const data = await response.json() as Record<string, unknown>;
      if (profileCall) requests.push({ path, status: response.status, data });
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
  const run = async (args: string[], walk = false): Promise<Run> => {
    const logs: string[] = [], errors: string[] = [], savedExit = process.exitCode;
    const out = vi.spyOn(console, "log").mockImplementation((...values) => { logs.push(values.map(String).join(" ")); });
    const err = vi.spyOn(console, "error").mockImplementation((...values) => { errors.push(values.map(String).join(" ")); });
    process.exitCode = undefined;
    try {
      await (walk ? walkCommand(deps) : contextCommand(deps)).exitOverride().parseAsync(args, { from: "user" });
      return { logs, errors, exitCode: process.exitCode };
    } finally { process.exitCode = savedExit; out.mockRestore(); err.mockRestore(); }
  };
  return {
    app, sent, requests, profileCalls, wireReplies, home, workspace, project, mission, slice, run,
    work: (explicit = false) => run(["work-install", "--mission", "release", "--slice", "01-work", "--deliver", "--json", ...(explicit ? ["--project", projectId] : [])]),
  };
}

const worldOf = (run: Run) => (JSON.parse(run.logs.join("")) as { worldContent: World[] }).worldContent[0]!;

function bindRigElsewhere(f: ReturnType<typeof fixture>, projectId: string, matchingWork: boolean) {
  const other = join(f.home, "other-project"), mission = join(other, "missions", "release");
  const slice = join(mission, "slices", "01-work");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "project.yaml"), "id: other\n");
  writeFileSync(join(other, "SPEC.md"), "# Other project");
  if (matchingWork) {
    mkdirSync(slice, { recursive: true });
    writeFileSync(join(mission, "SPEC.md"), "# Other mission");
    writeFileSync(join(slice, "SPEC.md"), "# Other slice");
    writeFileSync(join(mission, "mission.yaml"), "composition: {}\n");
    writeFileSync(join(mission, "PROGRESS.md"), "# Other mission progress");
    writeFileSync(join(slice, "PROGRESS.md"), "# Other slice progress");
  }
  writeFileSync(join(f.workspace, "workspace.yaml"), `projects:\n  - { id: ${JSON.stringify(projectId)}, root: ${f.project} }\n  - { id: other, root: ${other}, rigs: [walk] }\n`);
  return other;
}

describe("work-install through the real profile route", () => {
  it.each(["not fresh", "moved slices root"])("preserves the project-less library-only profile refusal: %s", async fault => {
    const f = fixture({ inside: true, complete: true, movedSlicesRoot: fault === "moved slices root" });
    writeFileSync(join(f.home, "context", "packs", "world", "manifest.yaml"), `name: route-world
version: "1"
taxonomy: world
files: [{ path: world.md, role: world }]
atoms:
  - { id: world, address: world.md, taxonomy: world, situations: [fresh, handover], purpose: depth, order: 1, priority: core }
profiles:
  - { id: library-only, situations: [fresh, handover], runtimes: [codex], phases: [{ id: world, atoms: [world] }] }
`);
    const response = await f.app.request(`/api/context-packs/library/by-ref/profile?ref=packs/world&situation=${fault === "not fresh" ? "handover" : "fresh"}&runtime=codex&profile=library-only&mission=release&slice=01-work`);
    expect(response.status).toBe(fault === "not fresh" ? 400 : 422);
    expect(await response.json()).toMatchObject({ error: fault === "not fresh" ? "legacy_default_fresh_only" : "legacy_workspace_required" });
  });

  it("gives a named error for malformed workspace project.yaml", async () => {
    const f = fixture({ inside: true, complete: true });
    writeFileSync(join(f.project, "project.yaml"), "install: [\n");
    const response = await f.app.request("/api/context-packs/library/by-ref/profile?ref=packs/world&situation=fresh&runtime=codex&profile=work&mission=release&slice=01-work");
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: "project_source_unavailable" });
  });

  describe.each(["profile", "walk"])("workspace compatibility through %s", caller => {
    const args = caller === "profile"
      ? ["profile", "packs/world", "--situation", "fresh", "--runtime", "codex", "--profile", "work", "--rig", "walk", "--seat", "driver", "--mission", "release", "--slice", "01-work", "--json"]
      : ["recipient@fixture", "--through-profile", "packs/world", "--situation", "fresh", "--runtime", "codex", "--profile", "work", "--rig", "walk", "--seat-grant", "driver", "--mission", "release", "--slice", "01-work", "--pace", "0ms", "--json"];

    it.each(["missing mission", "missing slice", "missing progress"])("preserves workspace-only work with %s in the bound project", async fault => {
      const f = fixture({ inside: true, complete: true, realClient: true });
      const other = bindRigElsewhere(f, "selected", true), otherMission = join(other, "missions", "release");
      const missing = fault === "missing mission" ? otherMission : fault === "missing slice"
        ? join(otherMission, "slices", "01-work") : join(otherMission, "PROGRESS.md");
      rmSync(missing, { recursive: true });
      const result = await f.run(args, caller === "walk");
      expect(result.exitCode, result.errors.join("\n")).toBeUndefined();
      if (caller === "profile") {
        expect(JSON.parse(result.logs.join(""))).toMatchObject({ pieces: expect.arrayContaining([
          expect.objectContaining({ text: "# Selected project", provenance: expect.objectContaining({ realPath: join(f.project, "SPEC.md") }) }),
          expect.objectContaining({ text: "# Selected mission", provenance: expect.objectContaining({ realPath: join(f.mission, "SPEC.md") }) }),
          expect.objectContaining({ text: "# Selected slice", provenance: expect.objectContaining({ realPath: join(f.slice, "SPEC.md") }) }),
        ]) });
      } else {
        expect(f.sent).toEqual(expect.arrayContaining([
          expect.objectContaining({ text: "# Selected project" }), expect.objectContaining({ text: "# Selected mission" }),
          expect.objectContaining({ text: "# Selected slice" }),
        ]));
        expect(JSON.stringify(f.sent)).not.toContain("# Other");
      }
    });

    if (caller === "profile") it("keeps an explicit project strict when its mission is missing", async () => {
      const f = fixture({ inside: true, complete: true, realClient: true });
      const other = bindRigElsewhere(f, "selected", false);
      const explicit = await f.run([...args, "--project", "other"]);
      expect(explicit.exitCode).toBe(1);
      expect(explicit.errors.join("\n")).toContain(other);
      expect(explicit.errors.join("\n")).not.toContain("WARNING Implicit project");
    });

    it("keeps the workspace error even when the rig's project is missing its mission too", async () => {
      const f = fixture({ inside: true, complete: true, realClient: true });
      bindRigElsewhere(f, "selected", false);
      rmSync(join(f.mission, "SPEC.md"));
      const result = await f.run(args, caller === "walk");
      expect(result.exitCode).toBe(1);
      expect(result.errors).toContainEqual(expect.stringContaining(join(f.mission, "SPEC.md")));
      expect(result.errors.join("\n")).not.toContain("Implicit project");
      expect(f.sent).toEqual([]);
      expect(f.wireReplies.at(-1)?.body).toContain(join(f.mission, "SPEC.md"));
    });
  });

  it("keeps the selected workspace error instead of delivering the rig's matching work", async () => {
    const f = fixture({ inside: true, projectId: "2048", manifestId: "2048", realClient: true });
    bindRigElsewhere(f, "2048", true);
    const result = await f.work(true);
    expect(result.exitCode).toBe(1);
    expect(worldOf(result).pieces).toEqual([]);
    expect(worldOf(result).error).toContain("mission.yaml");
    expect(worldOf(result).note).toContain("project.yaml identity");
    expect(f.wireReplies.at(-1)?.status).toBe(422);
  });

  describe.each([
    { path: "legacy retry", projectId: "2048", manifestId: "2048", explicit: true },
    { path: "initial workspace request", projectId: "My Project", manifestId: '"My Project"', explicit: false },
  ])("selected workspace against another rig-bound project: $path", ({ projectId, manifestId, explicit }) => {
    it.each([false, true])("delivers the selected workspace even when the rig project has matching work=%s", async matchingWork => {
      const f = fixture({ inside: true, complete: true, projectId, manifestId, realClient: true });
      bindRigElsewhere(f, projectId, matchingWork);
      // Explicit CLI IDs are bounded. The supported legacy seat env still supplies
      // world seat context while project planning selects this workspace by cwd.
      if (!explicit) {
        vi.stubEnv("OPENRIG_SESSION_NAME", undefined);
        vi.stubEnv("RIGGED_SESSION_NAME", "driver@walk");
      }
      const result = explicit ? await f.work(true) : await f.run([
        "work-install", "--cwd", f.project, "--mission", "release", "--slice", "01-work", "--deliver", "--json",
      ]);
      expect(result.exitCode, result.logs.join("\n")).toBeUndefined();
      expect(JSON.parse(result.logs.join(""))).toMatchObject({ position: { projectId, projectRoot: f.project } });
      expect(worldOf(result).error).toBeUndefined();
      expect(worldOf(result).pieces.map(piece => piece.text)).toEqual(expect.arrayContaining([
        WORLD, "# Selected project", "# Selected mission", "# Selected slice",
      ]));
      expect(worldOf(result).pieces.some(piece => piece.text.startsWith("# Other"))).toBe(false);
      const reply = f.wireReplies.at(-1)!;
      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body)).toMatchObject({ pieces: expect.arrayContaining([
        expect.objectContaining({ atomId: "profile-project-spec", provenance: expect.objectContaining({ realPath: join(f.project, "SPEC.md") }) }),
        expect.objectContaining({ atomId: "profile-mission-spec", provenance: expect.objectContaining({ realPath: join(f.mission, "SPEC.md") }) }),
        expect.objectContaining({ atomId: "profile-slice-spec", provenance: expect.objectContaining({ realPath: join(f.slice, "SPEC.md") }) }),
      ]) });
      for (const call of f.profileCalls) {
        const params = new URL(call, "http://fixture.invalid").searchParams;
        expect(params.get("rig")).toBe("walk"); expect(params.get("seat")).toBe("driver");
      }
    });
  });

  it("direct profile without project always keeps the workspace, including when the rig project has matching work", async () => {
    const f = fixture({ inside: true, complete: true, realClient: true });
    const other = bindRigElsewhere(f, "selected", true);
    const args = ["profile", "packs/world", "--situation", "fresh", "--runtime", "codex", "--profile", "work",
      "--rig", "walk", "--seat", "driver", "--mission", "release", "--slice", "01-work", "--json"];
    const inferred = await f.run(args);
    expect(inferred.exitCode, inferred.errors.join("\n")).toBeUndefined();
    expect(JSON.parse(inferred.logs.join(""))).toMatchObject({ pieces: expect.arrayContaining([
      expect.objectContaining({ text: "# Selected project" }), expect.objectContaining({ text: "# Selected mission" }),
      expect.objectContaining({ text: "# Selected slice" }),
    ]) });
    rmSync(other, { recursive: true });
    const fallback = await f.run(args);
    expect(fallback.exitCode, fallback.errors.join("\n")).toBeUndefined();
    expect(JSON.parse(fallback.logs.join(""))).toMatchObject({
      pieces: expect.arrayContaining([
        expect.objectContaining({ text: "# Selected project" }), expect.objectContaining({ text: "# Selected mission" }),
        expect.objectContaining({ text: "# Selected slice" }),
      ]),
      warnings: [],
    });
  });

  it("delivers the legacy world after the real client's plain-text HTTP 500", async () => {
    const f = fixture({ complete: true, responseFault: "work-text500", realClient: true }), result = await f.work();
    expect(result.exitCode, result.logs.join("\n")).toBeUndefined();
    expect(worldOf(result).error).toBeUndefined();
    expect(worldOf(result).pieces.map(piece => piece.text)).toEqual([WORLD]);
    const enriched = new URL(f.profileCalls[0]!, "http://fixture.invalid").searchParams.has("project");
    expect(f.profileCalls).toHaveLength(enriched ? 3 : 2);
    if (enriched) {
      expect(f.wireReplies[0]).toEqual({ status: 500, body: "Internal Server Error" });
      expect(worldOf(result).note).toContain("HTTP 500");
      expect(new URL(f.profileCalls[1]!, "http://fixture.invalid").searchParams.has("project")).toBe(false);
    }
  });

  it("reports the real client's unreadable HTTP 200 without replay", async () => {
    const f = fixture({ complete: true, responseFault: "all-text200", realClient: true }), result = await f.work();
    expect(result.exitCode).toBe(1);
    expect(worldOf(result).error).toContain("unreadable response (HTTP 200)");
    expect(worldOf(result).pieces).toEqual([]);
    expect(f.profileCalls).toHaveLength(1);
    expect(f.wireReplies).toEqual([{ status: 200, body: "fixture unreadable success" }]);
  });

  it.each([
    { inside: false, explicit: false }, { inside: false, explicit: true },
    { inside: true, explicit: false }, { inside: true, explicit: true },
  ])("preserves main's world delivery for a numeric manifest ID, inside=$inside, explicit=$explicit", async ({ inside, explicit }) => {
    const f = fixture({ inside, complete: true, projectId: "2048", manifestId: "2048" }), result = await f.work(explicit);
    expect(result.exitCode, result.logs.join("\n")).toBeUndefined();
    expect(worldOf(result).error).toBeUndefined();
    expect(worldOf(result).pieces.map(piece => piece.text)).toContain(WORLD);
  });

  it.each([false, true])("keeps main's result for a reserved work atom, inside=%s", async inside => {
    const f = fixture({ inside, complete: true, reservedAtom: true }), result = await f.work();
    if (inside) {
      expect(result.exitCode).toBe(1); expect(worldOf(result).error).toContain("reserved atom");
    } else {
      expect(result.exitCode).toBeUndefined(); expect(worldOf(result).error).toBeUndefined();
      expect(worldOf(result).pieces.map(piece => piece.text)).toContain(WORLD);
    }
  });

  it("uses the legacy result after an HTTP failure of the enriched request", async () => {
    const f = fixture({ complete: true, responseFault: "work-http" }), result = await f.work();
    expect(result.exitCode).toBeUndefined(); expect(worldOf(result).error).toBeUndefined();
    expect(worldOf(result).pieces.map(piece => piece.text)).toEqual([WORLD]);
    const enriched = new URL(f.profileCalls[0]!, "http://fixture.invalid").searchParams.has("project");
    expect(f.profileCalls).toHaveLength(enriched ? 3 : 2);
    if (enriched) expect(worldOf(result).note).toContain("fixture HTTP failure");
  });

  it("keeps the legacy HTTP error when the world itself fails", async () => {
    const f = fixture({ complete: true, responseFault: "all-http" }), result = await f.work();
    expect(result.exitCode).toBe(1); expect(worldOf(result).pieces).toEqual([]);
    expect(worldOf(result).error).toBe("fixture HTTP failure");
    const enriched = new URL(f.profileCalls[0]!, "http://fixture.invalid").searchParams.has("project");
    expect(f.profileCalls).toHaveLength(enriched ? 2 : 1);
    if (enriched) expect(worldOf(result).note).toContain("fixture HTTP failure");
  });

  it("reports a transport failure without a second attempt", async () => {
    const f = fixture({ complete: true, responseFault: "all-throw" }), result = await f.work();
    expect(result.exitCode).toBe(1); expect(worldOf(result).error).toBe("fixture transport unavailable");
    expect(f.profileCalls).toHaveLength(1);
  });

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
    expect(f.requests).toHaveLength(2);
    for (const request of f.requests) expect(request).toMatchObject({ status: 422, data: { error: "profile_compose_failed" } });
    const legacy = new URL(f.requests[1]!.path, "http://fixture.invalid").searchParams;
    expect(legacy.has("project")).toBe(false); expect(legacy.get("mission")).toBe("release"); expect(legacy.get("slice")).toBe("01-work");
  });

  it("keeps world context for explicitly selected outside work without mission.yaml", async () => {
    const f = fixture(), result = await f.work(true);
    expect(result.exitCode, result.logs.join("\n")).toBeUndefined();
    const world = worldOf(result);
    expect(world.error).toBeUndefined(); expect(world.profile).toBeNull();
    expect(world.pieces.map(piece => piece.text)).toEqual([WORLD]);
    expect(world.note).toMatch(/mission.yaml|needs situated project/);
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

  it.each([
    { kind: "custom mission root", explicit: false }, { kind: "moved slices root", explicit: false },
    { kind: "custom mission root", explicit: true }, { kind: "moved slices root", explicit: true },
  ])("keeps root-project world context with a $kind, explicit=$explicit", async ({ kind, explicit }) => {
    const f = fixture({ inside: true, missionFolder: kind === "custom mission root" ? "work" : "missions", movedSlicesRoot: kind === "moved slices root" });
    const result = await f.work(explicit);
    expect(result.exitCode, result.logs.join("\n")).toBeUndefined();
    const world = worldOf(result);
    expect(world.error).toBeUndefined(); expect(world.profile).toBeNull();
    expect(world.pieces.map(piece => piece.text)).toEqual([WORLD]);
    expect(world.note).toMatch(/mission.yaml|needs situated project/);
  });

  describe.each([false, true])("outside work, explicit=%s", explicit => {
    it.each(["unreadable mission.yaml", "missing mission progress"])("retains world context with %s", async fault => {
      const f = fixture({ complete: true });
      if (fault === "unreadable mission.yaml") {
        rmSync(join(f.mission, "mission.yaml")); mkdirSync(join(f.mission, "mission.yaml"));
      } else rmSync(join(f.mission, "PROGRESS.md"));
      const result = await f.work(explicit);
      expect(result.exitCode, result.logs.join("\n")).toBeUndefined();
      const world = worldOf(result);
      expect(world.error).toBeUndefined(); expect(world.profile).toBeNull();
      expect(world.pieces.map(piece => piece.text)).toEqual([WORLD]);
      expect(world.note).toMatch(/mission.yaml|PROGRESS.md|needs situated project/);
    });

    it("still delivers the world when mission.yaml syntax is invalid but readable", async () => {
      const f = fixture({ complete: true });
      writeFileSync(join(f.mission, "mission.yaml"), "composition: [\n");
      const result = await f.work(explicit);
      expect(result.exitCode, result.logs.join("\n")).toBeUndefined();
      expect(worldOf(result).error).toBeUndefined(); expect(worldOf(result).pieces.map(piece => piece.text)).toContain(WORLD);
      expect((JSON.parse(result.logs.join("")) as { warnings: string[] }).warnings).toContainEqual(expect.stringContaining("kept the conventional mission SPEC"));
    });
  });

  it.each(["broken project.yaml", "missing slice", "invalid mission composition"])("stops before world composition for %s", async fault => {
    const f = fixture({ complete: true });
    if (fault === "broken project.yaml") writeFileSync(join(f.project, "project.yaml"), "install: [\n");
    else if (fault === "missing slice") rmSync(f.slice, { recursive: true });
    else writeFileSync(join(f.mission, "mission.yaml"), "composition: { slices: 17 }\n");
    const result = await f.work();
    expect(result.exitCode).toBe(1); expect(f.requests).toEqual([]);
    const code = fault === "broken project.yaml" ? "project_skills_invalid" : fault === "missing slice" ? "slice_not_found" : "mission_composition_invalid";
    expect(JSON.parse(result.logs.join(""))).toMatchObject({ ok: false, error: { code } });
  });

  it.skipIf(process.platform === "win32")("rejects an escaping mission folder before world composition", async () => {
    const f = fixture({ complete: true }), outside = join(f.home, "escaped-mission");
    renameSync(f.mission, outside); symlinkSync(outside, f.mission, "dir");
    const result = await f.work();
    expect(result.exitCode).toBe(1); expect(f.requests).toEqual([]);
    expect(JSON.parse(result.logs.join(""))).toMatchObject({ ok: false, error: { code: "mission_root_escape" } });
  });
});
