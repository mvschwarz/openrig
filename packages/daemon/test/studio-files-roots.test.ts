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
  expect(f.ui().roots).toEqual({ project: f.project });
  await first.close();
  await startManagedStudio({ ...f.options, teamRoots: [...(f.options.teamRoots ?? []), { folder: path.join(f.root, "new-team"), team: "later" }] });
  expect(f.ui().roots).toEqual({ project: f.project });
  expect(fs.readFileSync(f.file, "utf8")).toBe(original);
  expect(startStudioRuntime).toHaveBeenCalledTimes(2);
});

it.each([{}, { roots: {} }])("with automatic roots off, an absent or empty explicit map exposes no seed folders: %j", async extra => {
  const f = fixture({ autoTeamRoots: false, roots: undefined, ...extra });
  await startManagedStudio(f.options);
  expect(f.ui().roots).toEqual({});
});

it("rejects a malformed switch before launching instead of silently adding folders", async () => {
  const f = fixture({ autoTeamRoots: "false" });
  await expect(startManagedStudio(f.options)).rejects.toThrow(/autoTeamRoots must be true or false/);
  expect(startStudioRuntime).not.toHaveBeenCalled();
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
