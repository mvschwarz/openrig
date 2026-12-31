// Core reads the owner's real studio.json and writes the real UI config. Helper launch/preparation are boundary fakes;
// no installed daemon, model, Files socket or owner data is used. The Files request handler below is the shipped server's.
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startManagedStudio, type ManagedStudioOptions } from "../src/domain/studio-startup.js";
import { startStudioRuntime } from "../src/domain/studio-runtime.js";

vi.mock("../src/domain/studio-workspace.js", () => ({ prepareStudioWorkspace: async () => ({ outcome: "done" }) }));
vi.mock("../src/domain/studio-team-terminal.js", () => ({ studioTeamPlan: async () => ({ absent: "fixture" }) }));
vi.mock("../src/domain/studio-runtime.js", () => ({
  startStudioRuntime: vi.fn(async () => ({ uiUrl: "http://127.0.0.1:9440", sdkUrl: "http://127.0.0.1:9450",
    close: async () => {}, restartUi: async () => {} })),
}));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); vi.clearAllMocks(); });

function fixture(config: Record<string, unknown>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-files-roots-")); dirs.push(root);
  const studioDir = path.join(root, "studio"), project = path.join(root, "project"), team = path.join(root, "team");
  for (const folder of [project, team, path.join(studioDir, ".studio-release/current/studioSdk")]) fs.mkdirSync(folder, { recursive: true });
  const file = path.join(studioDir, "studio.json");
  fs.writeFileSync(file, JSON.stringify({ appsRoot: path.join(studioDir, "apps"), roots: { project }, ...config }));
  const options: ManagedStudioOptions = {
    payload: { sdkRoot: path.join(root, "payload"), uiEntry: path.join(root, "host.mjs"), releaseDescriptor: path.join(root, "release.json") },
    studioDir, roots: { seed: path.join(root, "seed") }, coreVersion: "0.0.0-fixture", environment: {},
    daemonUrl: "http://127.0.0.1:1", workspaceName: "fixture", ownerName: "Owner", teamRoots: [{ folder: team, team: "first" }],
    bearerToken: null, terminalBearerToken: null,
    signIn: { home: root, box: "fixture", agentHome: root, codexHome: root, claudeConfigDir: root, tmuxSocket: "fixture",
      claude: "/fixture/claude", codex: "/fixture/codex", gh: "/fixture/gh", vercel: "/fixture/vercel", ghConfigDir: root, vercelDir: root },
    onError: () => {},
  };
  return { root, project, team, file, options,
    ui: () => JSON.parse(fs.readFileSync(path.join(studioDir, ".runtime/core/studio-ui.json"), "utf8")) };
}

it.each([undefined, true])("keeps automatic team folders by default or when explicitly on: %s", async autoTeamRoots => {
  const f = fixture(autoTeamRoots === undefined ? {} : { autoTeamRoots });
  await startManagedStudio(f.options);
  expect(f.ui().roots).toEqual({ project: f.project, team: f.team });
});

it("keeps only explicit roots at start and after another start with a newly registered team", async () => {
  const f = fixture({ autoTeamRoots: false }), original = fs.readFileSync(f.file, "utf8");
  const first = await startManagedStudio(f.options);
  expect(f.ui().filesRoots).toEqual({ project: f.project });
  await first.close();
  await startManagedStudio({ ...f.options, teamRoots: [...(f.options.teamRoots ?? []), { folder: path.join(f.root, "new-team"), team: "later" }] });
  expect(f.ui().filesRoots).toEqual({ project: f.project });
  expect(fs.readFileSync(f.file, "utf8")).toBe(original);
  expect(startStudioRuntime).toHaveBeenCalledTimes(2);
});

it.each([{}, { roots: {} }])("with automatic roots off, an absent or empty explicit map exposes no seed folders: %j", async extra => {
  const f = fixture({ autoTeamRoots: false, roots: undefined, ...extra });
  await startManagedStudio(f.options);
  expect(f.ui().filesRoots).toEqual({});
});

it.each(["false", null])("a malformed switch limits Files and reports how to fix it while the rest of Studio starts: %j", async autoTeamRoots => {
  const f = fixture({ autoTeamRoots });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const runtime = await startManagedStudio(f.options);
    expect(f.ui().filesRoots).toEqual({ project: f.project });
    expect(f.ui()).toMatchObject({ daemon: "http://127.0.0.1:1", writes: true });
    expect(f.ui().sdkRuntime).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(startStudioRuntime).toHaveBeenCalledTimes(1);
    expect(runtime.notice).toMatch(/autoTeamRoots.*true or false/);
    expect(warning).toHaveBeenCalledWith("[studio]", runtime.notice);
  } finally { warning.mockRestore(); }
});

it("keeps existing Press content readable with no Files roots and automatic team folders off", async () => {
  const f = fixture({ roots: {}, autoTeamRoots: true });
  const press = path.join(f.team, "project", "press");
  fs.cpSync(path.resolve(import.meta.dirname, "../../studio/test/fixtures/press/project/press"), press, { recursive: true });
  const { readPress } = await import("../../studio/server/places/lib/press-read.mjs");
  const { loadConfig, filesBridge } = await import("../../studio/server/host.mjs");
  expect(readPress({ roots: { team: f.team } }, { today: "2026-12-03" }).has.front).toBe(true);
  expect(readPress({ roots: {} }, { today: "2026-12-03" }).empty).toBe(true);
  const before = await startManagedStudio(f.options);
  expect(f.ui().roots).toEqual({ team: f.team });
  expect(readPress(f.ui(), { today: "2026-12-03" }).has.front).toBe(true);
  await before.close();
  const saved = JSON.parse(fs.readFileSync(f.file, "utf8"));
  fs.writeFileSync(f.file, JSON.stringify({ ...saved, autoTeamRoots: false }));
  await startManagedStudio(f.options);
  const ui = loadConfig(path.join(f.options.studioDir, ".runtime/core/studio-ui.json"));
  expect(ui.filesRoots).toEqual({});
  const result = readPress(ui, { today: "2026-12-03" });
  expect(result.empty).toBe(false);
  expect(result.has.front).toBe(true);
  expect(result.opening).toBeTruthy();
  const backend = vi.fn();
  const bridge = filesBridge(ui, 1, backend);
  let status = 0;
  await bridge({ method: "GET", headers: {} }, { writeHead(code: number) { status = code; }, setHeader() {}, end() {} },
    new URL("http://fixture/api/studio/files/read?root=team&path=project/press/2026-12-03/front-page.html"));
  expect(status).toBe(404);
  expect(backend).not.toHaveBeenCalled();
});

it("the Files server rejects an omitted team root before any backend request, while explicit roots still work", async () => {
  const f = fixture({ autoTeamRoots: false }); await startManagedStudio(f.options);
  const { filesBridge } = await import("../../studio/server/host.mjs");
  const backend = vi.fn(async () => new Response(JSON.stringify({ ok: true, content: "fixture" })));
  const bridge = filesBridge(f.ui(), 1, backend);
  const call = async (root: string) => {
    let status = 0;
    const response = { writeHead(code: number) { status = code; }, setHeader() {}, end() {} };
    await bridge({ method: "GET", headers: {} }, response, new URL(`http://fixture/api/studio/files/read?root=${root}&path=note.txt`));
    return status;
  };
  expect(await call("team")).toBe(404); expect(backend).not.toHaveBeenCalled();
  expect(await call("project")).toBe(200); expect(backend).toHaveBeenCalledTimes(1);
});


it("keeps a team project and its plan discoverable while its Files link is unavailable", async () => {
  const f = fixture({ roots: {}, autoTeamRoots: false });
  const project = path.join(f.team, "projects", "bakery");
  fs.mkdirSync(path.join(project, "missions", "first", "slices"), { recursive: true });
  fs.writeFileSync(path.join(project, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: bakery\n  name: Bakery\n");
  fs.writeFileSync(path.join(project, "missions", "first", "SPEC.md"), "---\nid: B.1\nintent: Bake bread.\n---\n# First bread\n");
  await startManagedStudio(f.options);
  const { handle } = await import("../../studio/server/places/work.mjs");
  const { filesBridge } = await import("../../studio/server/host.mjs");
  const cfg = { ...f.ui(), dataDir: path.join(f.root, "data"), daemonId: "fixture-bakery" };
  const get = async (route: string, query = "") => {
    let body;
    await handle({ method: "GET", url: `http://fixture/api/places/work${route}${query}` }, {}, {
      path: route, cfg, viewer: { owner: true, entityId: "fixture" },
      json: (_r: unknown, _s: unknown, value: unknown) => { body = value; return true; },
      daemon: async () => ({ status: 200, body: [] }),
    });
    return body;
  };
  expect(await get("/projects")).toMatchObject({ projects: ["bakery"] });
  const plan = await get("/plan", "?project=bakery&mission=first");
  expect(plan, JSON.stringify(plan)).toMatchObject({ ok: true });
  const backend = vi.fn();
  const bridge = filesBridge(cfg, 1, backend);
  let status = 0;
  await bridge({ method: "GET", headers: {} }, { writeHead(code: number) { status = code; }, setHeader() {}, end() {} },
    new URL("http://fixture/api/studio/files/read?root=team&path=projects/bakery/missions/first/SPEC.md"));
  expect(status).toBe(404);
  expect(backend).not.toHaveBeenCalled();
  const { _closeStores } = await import("../../studio/server/places/lib/context.mjs");
  _closeStores();
});

it.each([false, true])("keeps the workspace Press after its roots are emptied and Studio restarts (path-like root name: %s)", async collision => {
  const f = fixture({});
  fs.cpSync(path.resolve(import.meta.dirname, "../../studio/test/fixtures/press/project/press"), path.join(f.project, "project/press"), { recursive: true });
  const { readPress } = await import("../../studio/server/places/lib/press-read.mjs");
  const { loadConfig } = await import("../../studio/server/host.mjs");
  const before = await startManagedStudio(f.options);
  expect(readPress(f.ui(), { today: "2026-12-03" }).has.front).toBe(true);
  await before.close();
  fs.writeFileSync(f.file, JSON.stringify({ appsRoot: path.join(f.options.studioDir, "apps"), roots: collision ? { [f.project]: f.team } : {}, autoTeamRoots: false }));
  const after = await startManagedStudio(f.options);
  const cfgFile = path.join(f.options.studioDir, ".runtime/core/studio-ui.json");
  expect(readPress(loadConfig(cfgFile), { today: "2026-12-03" }).has.front).toBe(true);
  await after.close();
  await startManagedStudio(f.options);
  expect(readPress(loadConfig(cfgFile), { today: "2026-12-03" }).has.front).toBe(true);
});


it("a team Press with no configured roots is readable on the first restricted start", async () => {
  const f = fixture({ roots: {}, autoTeamRoots: false });
  fs.cpSync(path.resolve(import.meta.dirname, "../../studio/test/fixtures/press/project/press"), path.join(f.team, "project/press"), { recursive: true });
  await startManagedStudio(f.options);
  const { readPress } = await import("../../studio/server/places/lib/press-read.mjs");
  expect(f.ui().filesRoots).toEqual({});
  expect(f.ui().roots).toEqual({ team: f.team });
  expect(readPress(f.ui(), { today: "2026-12-03" }).has.front).toBe(true);
});
