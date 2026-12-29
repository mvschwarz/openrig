import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { pack } from "../src/domain/bundle-archive.js";
import { computeIntegrity } from "../src/domain/bundle-integrity.js";

// A .rigbundle gets the same install checks whichever door launches it. `rig bundle install`, `rig bootstrap` and
// `rig up <github link>` post /api/bundles/install; `rig up <file>`, `rig up --host` and MCP rig_up post /api/up.
describe("a .rigbundle is checked the same through both launch routes", () => {
  let root: string;
  let setup: ReturnType<typeof createTestApp>;
  let db: ReturnType<typeof createFullTestDb>;
  const auditPath = () => path.join(root, "home", "bundle-audit.jsonl");

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "launch-doors-"));
    vi.stubEnv("OPENRIG_HOME", path.join(root, "home"));
    fs.mkdirSync(path.join(root, "home"), { recursive: true });
    db = createFullTestDb();
    const tmux = mockTmuxAdapter();
    tmux.probeSession = vi.fn(async () => ({ state: "absent" as const }));
    const disk = { exists: fs.existsSync, readFile: (p: string) => fs.readFileSync(p, "utf8") };
    setup = createTestApp(db, {
      tmux, podInstantiatorFsOps: disk,
      upRouterFsOps: { ...disk, readHead: (p, n) => fs.readFileSync(p).subarray(0, n) },
    });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  async function bundle(name: string, extra: Record<string, unknown> = {}) {
    const stage = fs.mkdtempSync(path.join(root, "stage-"));
    fs.writeFileSync(path.join(stage, "rig.yaml"), stringify({
      version: "0.2", name,
      pods: [{ id: "crew", label: "Crew", members: [{ id: "a", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: "." }], edges: [] }], edges: [],
    }));
    const integrity = computeIntegrity(stage, {
      readFile: p => fs.readFileSync(p, "utf8"), readFileBuffer: p => fs.readFileSync(p),
      writeFile: (p, c) => fs.writeFileSync(p, c), exists: fs.existsSync, walkFiles: () => ["rig.yaml"],
    });
    fs.writeFileSync(path.join(stage, "bundle.yaml"), stringify({
      schema_version: 2, name, version: "1.0.0", created_at: "2026-12-28T00:00:00Z", rig_spec: "rig.yaml", agents: [], integrity, ...extra,
    }));
    const archive = path.join(root, `${name}.rigbundle`);
    await pack(stage, archive);
    return archive;
  }

  const routes = [
    { door: "rig bundle install (POST /api/bundles/install)", route: "/api/bundles/install" },
    { door: "rig up <file> and MCP rig_up (POST /api/up)", route: "/api/up" },
  ];

  async function launch(route: string, archive: string, extra: Record<string, unknown> = {}) {
    const target = path.join(root, `target-${Math.random().toString(36).slice(2)}`);
    const response = await setup.app.request(route, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bundlePath: archive, sourceRef: archive, targetRoot: target, ...extra }) });
    return { status: response.status, body: await response.json() as Record<string, unknown>, target };
  }

  function seedRunning(name: string) {
    const rig = setup.rigRepo.createRig(name);
    const node = setup.rigRepo.addNode(rig.id, "crew.a", { runtime: "terminal", cwd: root });
    const session = setup.sessionRegistry.registerSession(node.id, `crew-a@${name}`);
    setup.sessionRegistry.updateStatus(session.id, "running");
    return rig;
  }

  const auditRecords = () => fs.existsSync(auditPath())
    ? fs.readFileSync(auditPath(), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];

  // The explicit bundle install keeps its stop and override; the doors that launch a bundle directly warn and launch.
  it("rig bundle install (POST /api/bundles/install): a bundle that needs a newer daemon still stops before anything is written", async () => {
    const archive = await bundle("install-stops", { compatibility: { min_daemon_version: "99.0.0" } });
    const res = await launch("/api/bundles/install", archive);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Bundle compatibility check failed");
    expect(JSON.stringify(res.body.resolutions)).toContain("--skip-version-check");
    expect(setup.rigRepo.findRigsByName("install-stops")).toHaveLength(0);
  });

  for (const minimum of ["min_daemon_version", "min_cli_version"] as const) {
    it(`rig up <file>, MCP rig_up (POST /api/up): a bundle above its ${minimum} warns, names both versions and launches`, async () => {
      const name = `up-warns-${minimum.split("_")[1]}`;
      const archive = await bundle(name, { compatibility: { [minimum]: "99.0.0" } });
      const res = await launch("/api/up", archive, { cliVersion: "0.8.5", autoApprove: true });
      expect(res.body.error).toBeUndefined();
      expect(setup.rigRepo.findRigsByName(name)).toHaveLength(1);
      const words = JSON.stringify(res.body.warnings);
      expect(words).toContain(`declares a minimum OpenRig ${minimum === "min_cli_version" ? "CLI" : "daemon"} version of 99.0.0`);
      expect(words).toContain(minimum === "min_cli_version" ? "this CLI is 0.8.5" : "this daemon is ");
      expect(words).toContain("compatibility isn't assured");
      expect(words).not.toMatch(/checked[- ]compatible|compatibility check passed/i);
      // The warning says the shortfall doesn't block the request; whether anything launched is the result's to say.
      expect(words).toContain("This version shortfall does not block this request.");
      expect(words).not.toContain("went ahead");
      expect(auditRecords().some((r) => r["targetRigName"] === name && r["outcome"] === "success")).toBe(true);
    });
  }

  it("a plan-only /api/up request with a version shortfall warns in the same neutral words, and launches nothing", async () => {
    const archive = await bundle("plan-warns", { compatibility: { min_daemon_version: "99.0.0" } });
    const res = await launch("/api/up", archive, { plan: true });
    const words = JSON.stringify(res.body.warnings);
    expect(words).toContain("declares a minimum OpenRig daemon version of 99.0.0");
    expect(words).toContain("This version shortfall does not block this request.");
    expect(words).not.toContain("went ahead");
    expect(setup.rigRepo.findRigsByName("plan-warns")).toHaveLength(0);
  });

  for (const { door, route } of routes) {
    // Only the explicit install refuses a version shortfall; the launch door's warning is covered above.
    const refuses = route === "/api/bundles/install";
    if (refuses) it(`${door}: a bundle that needs a newer daemon is refused before anything is written or launched`, async () => {
      const archive = await bundle("needs-new-daemon", { compatibility: { min_daemon_version: "99.0.0" } });
      const res = await launch(route, archive);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Bundle compatibility check failed");
      expect((res.body.failures as Array<{ reason: string; required: string }>)[0]).toMatchObject({ reason: "daemon_version_mismatch", required: "99.0.0" });
      expect(setup.rigRepo.findRigsByName("needs-new-daemon")).toHaveLength(0);
      expect(fs.existsSync(res.target)).toBe(false);
    });

    if (refuses) it(`${door}: a bundle that needs a newer CLI than the caller's is refused`, async () => {
      const archive = await bundle("needs-new-cli", { compatibility: { min_cli_version: "99.0.0" } });
      const res = await launch(route, archive, { cliVersion: "0.8.5" });
      expect(res.status).toBe(400);
      expect((res.body.failures as Array<{ reason: string }>)[0]?.reason).toBe("cli_version_mismatch");
      expect(setup.rigRepo.findRigsByName("needs-new-cli")).toHaveLength(0);
    });

    it(`${door}: skipVersionCheck is the operator's override, and the launch goes ahead`, async () => {
      const archive = await bundle("override", { compatibility: { min_daemon_version: "99.0.0" } });
      const res = await launch(route, archive, { skipVersionCheck: true, autoApprove: true });
      expect(res.body.error).not.toBe("Bundle compatibility check failed");
      expect(setup.rigRepo.findRigsByName("override")).toHaveLength(1);
    });

    it(`${door}: a running rig of the bundle's name is refused by the same conflict check`, async () => {
      seedRunning("busy");
      const archive = await bundle("busy");
      const res = await launch(route, archive);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Bundle install conflict check failed");
      expect(res.body.status).toBe("not_attempted");
      expect(setup.rigRepo.findRigsByName("busy")).toHaveLength(1);
    });

    it(`${door}: a completed install is recorded in the install audit (rig bundle history)`, async () => {
      const archive = await bundle("audited");
      const res = await launch(route, archive, { autoApprove: true, cliVersion: "0.8.5" });
      expect([200, 201]).toContain(res.status);
      const records = auditRecords();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ bundlePath: archive, outcome: "success", targetRigName: "audited", cliVersion: "0.8.5" });
      const history = await setup.app.request("/api/bundles/history");
      expect(JSON.stringify(await history.json())).toContain("audited");
    });
  }

  it("rig up --name: a running rig with the bundle's own name doesn't block a launch under another name", async () => {
    seedRunning("shared");
    const archive = await bundle("shared");
    const res = await launch("/api/up", archive, { rigName: "shared-two", autoApprove: true });
    expect(res.body.error).not.toBe("Bundle install conflict check failed");
    expect(setup.rigRepo.findRigsByName("shared-two")).toHaveLength(1);
    expect(auditRecords()[0]).toMatchObject({ targetRigName: "shared-two", outcome: "success" });
  });

  it("a rig spec (not a bundle) through /api/up runs no bundle checks and writes no audit record", async () => {
    const spec = path.join(root, "plain.yaml");
    fs.writeFileSync(spec, stringify({
      version: "0.2", name: "plain",
      pods: [{ id: "crew", label: "Crew", members: [{ id: "a", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: root }], edges: [] }], edges: [],
    }));
    const response = await setup.app.request("/api/up", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: spec, autoApprove: true }) });
    expect([200, 201]).toContain(response.status);
    expect(auditRecords()).toHaveLength(0);
  });

  it("a minimum version OpenRig can't read stays fail-open, and the launch says it wasn't checked", async () => {
    const archive = await bundle("odd-version", { compatibility: { min_daemon_version: "v99" } });
    const res = await launch("/api/up", archive);
    expect(res.body.error).not.toBe("Bundle compatibility check failed");
    expect(JSON.stringify(res.body.warnings ?? [])).toContain("compatibility.min_daemon_version 'v99' isn't a version OpenRig can read");
    expect(JSON.stringify(res.body.warnings ?? [])).toContain("It does not block this request.");
    expect(JSON.stringify(res.body.warnings ?? [])).not.toContain("went ahead");
  });

  // POST /api/bootstrap/apply with sourceKind rig_bundle launched an incompatible bundle unchecked (an adversarial review
  // found it); it takes the same shared checks.
  // A person whose spec fails still learns that the bundle's version fell short of its minimum.
  for (const mode of ["plan", "apply"] as const) {
    it(`a failed ${mode} through /api/up still carries the bundle's version warning`, async () => {
      const archive = await bundle(`fail-${mode}`, { compatibility: { min_daemon_version: "99.0.0" } });
      vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockResolvedValue({ runId: "run-x", status: "failed", rigId: undefined, warnings: [],
        stages: [{ stage: "resolve_spec", status: "failed", detail: { code: "validation_failed" } }], errors: ["the spec is invalid"] } as never);
      const res = await launch("/api/up", archive, mode === "plan" ? { plan: true } : {});
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(res.body["warnings"])).toContain("declares a minimum OpenRig daemon version of 99.0.0");
    });
  }

  // A launch already recorded as installed gets no second, failed record when a later step of the answer throws.
  it("a completed /api/up launch whose answer then fails is recorded once, as installed", async () => {
    const archive = await bundle("audit-once");
    const emit = setup.eventBus.emit.bind(setup.eventBus);
    vi.spyOn(setup.eventBus, "emit").mockImplementation((event) => {
      if (event.type === "bootstrap.completed") throw new Error("the event log hiccuped");
      return emit(event);
    });
    const res = await launch("/api/up", archive);
    expect(res.status).toBe(500);
    expect(auditRecords().filter((r) => r["bundlePath"] === archive).map((r) => r["outcome"])).toEqual(["success"]);
  });

  describe("POST /api/bootstrap/apply with a .rigbundle", () => {
    const apply = async (archive: string, extra: Record<string, unknown> = {}) => {
      const response = await setup.app.request("/api/bootstrap/apply", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: archive, sourceKind: "rig_bundle", autoApprove: true, ...extra }) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const runs = () => (db.prepare("SELECT COUNT(*) AS n FROM bootstrap_runs").get() as { n: number }).n;

    it("a bundle that needs a newer daemon warns, names both versions and launches, and is audited", async () => {
      const archive = await bundle("boot-new-daemon", { compatibility: { min_daemon_version: "99.0.0" } });
      const res = await apply(archive);
      expect(res.body.error).toBeUndefined();
      expect(setup.rigRepo.findRigsByName("boot-new-daemon")).toHaveLength(1);
      const words = JSON.stringify(res.body.warnings);
      expect(words).toContain("declares a minimum OpenRig daemon version of 99.0.0");
      expect(words).toContain("compatibility isn't assured");
      expect(words).not.toContain("went ahead");
      expect(auditRecords().some((r) => r["bundlePath"] === archive && r["outcome"] === "success")).toBe(true);
    });

    it("skipVersionCheck is the same override here as on the other doors, and the launch is audited", async () => {
      const archive = await bundle("boot-skip", { compatibility: { min_daemon_version: "99.0.0" } });
      const res = await apply(archive, { skipVersionCheck: true });
      expect(res.body.error).not.toBe("Bundle compatibility check failed");
      expect(auditRecords().some((r) => r["bundlePath"] === archive)).toBe(true);
    });

    // The audit keeps a completed launch's routing failures, as /api/up and the install route keep them.
    it("a completed launch's routing failures are kept in its install audit record", async () => {
      const archive = await bundle("boot-routing");
      const orch = setup.bootstrapOrchestrator;
      const real = orch.bootstrap.bind(orch);
      vi.spyOn(orch, "bootstrap").mockImplementation(async (o) => ({ ...(await real(o)),
        bundleRouting: { warnings: [], routingFailures: [{ kind: "skills" as const, error: "skill reviewer couldn't be written" }] } }));
      const res = await apply(archive);
      expect(res.status).toBe(201);
      expect(auditRecords().find((r) => r["bundlePath"] === archive)?.["routingFailures"])
        .toEqual([{ kind: "skills", error: "skill reviewer couldn't be written" }]);
    });

    // A legacy (v1) bundle has no pre-launch routing hook: its contents are routed once it has installed, as /api/up and
    // the install route route them, and what that routing reports reaches the answer and the audit.
    it("a completed legacy bundle's contents are routed after it installs, and the routing is answered and audited", async () => {
      const archive = await bundle("boot-legacy");
      const orch = setup.bootstrapOrchestrator;
      const real = orch.bootstrap.bind(orch);
      // The launch runs for real; it then looks like a legacy launch (no pre-launch routing), and only the route's own
      // routing after the install is counted.
      let routed: ReturnType<typeof vi.spyOn> | undefined;
      vi.spyOn(orch, "bootstrap").mockImplementation(async (o) => {
        const r = await real(o); delete (r as { bundleRouting?: unknown }).bundleRouting;
        routed = vi.spyOn(orch, "routeBundleContents").mockResolvedValue({ warnings: ["routed the legacy contents"],
          routingFailures: [{ kind: "plugins" as const, error: "plugin notes couldn't be copied" }] });
        return r;
      });
      const res = await apply(archive);
      expect(res.status).toBe(201);
      expect(routed).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(res.body["warnings"])).toContain("routed the legacy contents");
      expect(res.body["routingFailures"]).toEqual([{ kind: "plugins", error: "plugin notes couldn't be copied" }]);
      expect(auditRecords().find((r) => r["bundlePath"] === archive)?.["routingFailures"])
        .toEqual([{ kind: "plugins", error: "plugin notes couldn't be copied" }]);
    });

    it("a running rig of the bundle's name is refused by the same conflict check", async () => {
      seedRunning("boot-running");
      const archive = await bundle("boot-running");
      const res = await apply(archive);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Bundle install conflict check failed");
    });
  });
});
