import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SpecLibraryService } from "../src/domain/spec-library-service.js";
import { SpecReviewService } from "../src/domain/spec-review-service.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

describe("GET /api/context/craft-refresh", () => {
  let root: string;
  let db: ReturnType<typeof createFullTestDb>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "openrig-craft-preview-"));
    db = createFullTestDb();
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  function setup(origin: "builtin" | "custom" | "unknown" | "old-install" = "builtin", missionControlBearerToken?: string) {
    const topologyRoot = join(root, "live");
    const installed = join(root, "current", "specs");
    const custom = join(root, "custom", "specs");
    const template = join(installed, "rigs", "launch", "factory");
    const spec = readFileSync(new URL("../specs/rigs/launch/factory/rig.yaml", import.meta.url), "utf8");
    function put(base: string, file: string, content: string) {
      const target = join(base, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    put(template, "rig.yaml", spec);
    put(join(custom, "rigs", "launch", "factory"), "rig.yaml", spec);
    put(template, "topology/instance/CRAFT.md", "same\n");
    put(template, "topology/rig/ORCHESTRATION-CRAFT.md", "intro\nshipped\n");
    put(template, "topology/pods/dev/CRAFT.md", "pod\n");
    put(template, "topology/pods/undeclared/CRAFT.md", "ignore\n");
    put(template, "topology/seats/dev-qa/CRAFT.md", "seat");
    put(template, "topology/rig/LEARNED.md", "ignored\n");
    put(topologyRoot, "CRAFT.md", "same\n");
    put(topologyRoot, "rigs/factory/ORCHESTRATION-CRAFT.md", "intro\nlocal edit\n");
    put(topologyRoot, "rigs/factory/LEARNED.md", "earned\n");
    mkdirSync(join(topologyRoot, "rigs/factory/pods/dev/CRAFT.md"), { recursive: true });

    const specLibraryService = new SpecLibraryService({
      roots: [{ path: installed, sourceType: "builtin" }, { path: custom, sourceType: "user_file" }],
      specReviewService: new SpecReviewService(),
    });
    specLibraryService.scan();
    const settingsStore = new SettingsStore(join(root, "settings.json"));
    settingsStore.set("topology.root", topologyRoot);
    const setup = createTestApp(db, { appDeps: { specLibraryService, settingsStore, missionControlBearerToken } });
    const rig = setup.rigRepo.createRig("factory");
    if (origin !== "unknown") {
      const dir = origin === "builtin" ? template
        : join(origin === "custom" ? custom : join(root, "previous", "specs"), "rigs", "launch", "factory");
      const run = setup.bootstrapRepo.createRun("rig_spec", join(dir, "rig.yaml"));
      setup.bootstrapRepo.updateRunStatus(run.id, "completed", { rigId: rig.id });
      setup.rigRepo.setRigStartupLayers(rig.id, { root: dir });
    }
    return { ...setup, topologyRoot };
  }

  const operator = { headers: { Authorization: "Bearer preview-test" } };

  it.each(["127.0.0.1", "::1"])("shows local diffs without an operator token on %s", async remoteAddress => {
    const { app } = setup();
    const response = await app.request("/api/context/craft-refresh?rig=factory&diff=true", {}, {
      incoming: { socket: { remoteAddress } },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).files[1].diff).toContain("-local edit");
  });

  it("offers only status summaries without a local peer or configured operator authentication", async () => {
    const { app } = setup();
    const url = "/api/context/craft-refresh?rig=factory";
    const summary = await app.request(url);
    expect(summary.status).toBe(200);
    expect((await summary.json()).files.every((file: { diff?: string }) => file.diff === undefined)).toBe(true);
    expect((await app.request(url + "&diff=true")).status).toBe(403);
    expect((await app.request(url + "&diff=true", {}, {
      incoming: { socket: { remoteAddress: "192.0.2.1" } },
    })).status).toBe(403);
  });

  it("uses the configured operator policy for craft previews", async () => {
    const { app } = setup("builtin", "preview-test");
    const url = "/api/context/craft-refresh?rig=factory&diff=true";
    expect((await app.request(url)).status).toBe(401);
    expect((await app.request(url, {}, { incoming: { socket: { remoteAddress: "127.0.0.1" } } })).status).toBe(401);
    const response = await app.request(url, operator);
    expect(response.status).toBe(200);
  });

  it("keeps the byte comparison when a text diff cannot be rendered", async () => {
    const { app, topologyRoot } = setup("builtin", "preview-test");
    writeFileSync(join(topologyRoot, "CRAFT.md"), Buffer.from([0xff]));
    const url = "/api/context/craft-refresh?rig=factory";
    for (const suffix of ["", "&diff=true"]) {
      const response = await app.request(url + suffix, operator);
      expect((await response.json()).files[0]).toEqual({ path: "CRAFT.md", status: "differs" });
    }
  });

  it("compares only shipped craft across all four levels and leaves the topology untouched", async () => {
    const { app, topologyRoot } = setup("builtin", "preview-test");
    const url = "/api/context/craft-refresh?rig=factory";
    const before = readdirSync(topologyRoot, { recursive: true }).sort();
    const response = await app.request(url + "&diff=true", operator);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "comparable", template: "factory",
      files: [
        { path: "CRAFT.md", status: "matches" },
        { path: "rigs/factory/ORCHESTRATION-CRAFT.md", status: "differs", diff:
          "--- local/rigs/factory/ORCHESTRATION-CRAFT.md\n+++ shipped/rigs/factory/ORCHESTRATION-CRAFT.md\n"
          + "@@ -1,2 +1,2 @@\n intro\n-local edit\n+shipped\n" },
        { path: "rigs/factory/pods/dev/CRAFT.md", status: "unreadable" },
        { path: "rigs/factory/seats/dev-qa/CRAFT.md", status: "missing", diff:
          "--- /dev/null\n+++ shipped/rigs/factory/seats/dev-qa/CRAFT.md\n"
          + "@@ -0,0 +1,1 @@\n+seat\n\\ No newline at end of file\n" },
      ],
    });
    const summary = await (await app.request(url, operator)).json();
    expect(summary.files.every((file: { diff?: string }) => file.diff === undefined)).toBe(true);
    expect(readdirSync(topologyRoot, { recursive: true }).sort()).toEqual(before);
    expect(readFileSync(join(topologyRoot, "rigs/factory/ORCHESTRATION-CRAFT.md"), "utf8")).toBe("intro\nlocal edit\n");
    expect(readFileSync(join(topologyRoot, "rigs/factory/LEARNED.md"), "utf8")).toBe("earned\n");
  });

  it.each(["custom", "unknown", "old-install"] as const)("reports %s provenance as incomparable", async (origin) => {
    const { app } = setup(origin);
    const response = await app.request("/api/context/craft-refresh?rig=factory");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "incomparable", reason: expect.stringContaining("built-in template") });
  });
});
