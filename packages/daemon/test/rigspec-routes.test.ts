import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { parse as parseYaml } from "yaml";
import type Database from "better-sqlite3";
import type { Hono } from "hono";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { LegacyRigSpecCodec as RigSpecCodec } from "../src/domain/rigspec-codec.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { RigSpecCodec as PodRigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema as PodRigSpecSchema } from "../src/domain/rigspec-schema.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { migrate } from "../src/db/migrate.js";
import { workspacePrimitiveSchema } from "../src/db/migrations/038_workspace_primitive.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { createDaemon } from "../src/startup.js";
import { RigSpecExporter as RigSpecExporterClass } from "../src/domain/rigspec-exporter.js";
import { RigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { RigSpecPreflight } from "../src/domain/rigspec-preflight.js";
import { RigRepository as RigRepoClass } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createApp } from "../src/server.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import fs from "node:fs";
import nodePath from "node:path";
import os from "node:os";
import { seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { prepareSeatLaunchAdditions } from "../src/domain/seat-launch-additions.js";
import { SeatPoolSlotsRepository } from "../src/domain/seat-pool-slots.js";

const VALID_YAML = `
schema_version: 1
name: r99
version: 1.0.0
nodes:
  - id: worker
    runtime: claude-code
    role: worker
    cwd: /
edges: []
`;

const INVALID_YAML = `
name: ""
version: ""
nodes: bad
`;

describe("Rigspec export routes", () => {
  let db: Database.Database;
  let app: Hono;
  let rigRepo: RigRepository;

  beforeEach(() => {
    db = createFullTestDb();
    migrate(db, [workspacePrimitiveSchema]);
    const setup = createTestApp(db);
    app = setup.app;
    rigRepo = setup.rigRepo;
  });

  afterEach(() => {
    db.close();
  });

  it("names seat-specific startup text omitted from both export formats", async () => {
    const rig = rigRepo.createRig("startup-export");
    const pod = new PodRepository(db).createPod(rig.id, "dev", "Dev");
    rigRepo.addNode(rig.id, "dev.worker", { runtime: "codex", podId: pod.id, agentRef: "local:agents/worker", profile: "default", cwd: ".",
      launchRecipe: { version: 1, rigRoot: "/tmp", startupTextPrivateLayers: ["rig"], rigSpec: { version: "0.2", name: "startup-export", edges: [], pods: [{ id: "dev", label: "Dev", edges: [], members: [{ id: "worker", agentRef: "local:agents/worker", profile: "default", runtime: "codex", cwd: "." }] }] } } });
    for (const path of ["spec", "spec.json"]) {
      const response = await app.request(`/api/rigs/${rig.id}/${path}`);
      expect(response.status).toBe(200);
      expect(JSON.parse(decodeURIComponent(response.headers.get("X-OpenRig-Export-Warnings")!))).toContainEqual({ logicalId: "dev.worker", reason: "seat-specific startup text is not carried" });
      if (path === "spec") expect(await response.text()).toContain('# Not carried: "dev.worker"\'s seat-specific startup text');
    }
  });

  it("#1631 names unknown member startup on YAML and JSON export without inventing a declaration", async () => {
    const rig = rigRepo.createRig("old-pod");
    const pod = new PodRepository(db).createPod(rig.id, "dev", "Dev");
    rigRepo.addNode(rig.id, "dev.old", { runtime: "codex", podId: pod.id, agentRef: "local:agents/old", profile: "default", cwd: "." });
    const yamlResponse = await app.request(`/api/rigs/${rig.id}/spec`);
    expect(yamlResponse.status).toBe(200);
    const yaml = await yamlResponse.text();
    expect(yaml).toContain('# Member startup not carried for "dev.old" (source unavailable)');
    const spec = PodRigSpecSchema.normalize(PodRigSpecCodec.parse(yaml) as Record<string, unknown>);
    expect(spec.pods[0]!.members[0]!.startup).toBeUndefined();
    const jsonResponse = await app.request(`/api/rigs/${rig.id}/spec.json`);
    expect(JSON.parse(decodeURIComponent(jsonResponse.headers.get("X-OpenRig-Export-Warnings")!)))
      .toEqual([{ logicalId: "dev.old", reason: "source unavailable" }]);
  });

  it("names an unreadable claude_auto_mode in the export warnings header of both formats, and exports without it", async () => {
    const rig = rigRepo.createRig("auto-mode-export");
    const node = rigRepo.addNode(rig.id, "worker", { runtime: "claude-code" });
    db.prepare("UPDATE nodes SET claude_auto_mode_json='broken' WHERE id=?").run(node.id);
    const warning = [{ logicalId: "worker", reason: "claude_auto_mode can't be read; not carried" }];
    for (const path of ["spec", "spec.json"]) {
      const response = await app.request(`/api/rigs/${rig.id}/${path}`);
      expect(response.status).toBe(200);
      expect(JSON.parse(decodeURIComponent(response.headers.get("X-OpenRig-Export-Warnings")!))).toEqual(warning);
      expect(await response.text()).not.toMatch(/claude_auto_mode:|"claudeAutoMode"/);
    }
  });

  it("names an unreadable claude_denied_mcp_servers in the export warnings header of both formats, and exports without it", async () => {
    const rig = rigRepo.createRig("denied-export");
    const node = rigRepo.addNode(rig.id, "worker", { runtime: "claude-code" });
    db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json='broken' WHERE id=?").run(node.id);
    const warning = [{ logicalId: "worker", reason: "claude_denied_mcp_servers can't be read; not carried" }];
    for (const path of ["spec", "spec.json"]) {
      const response = await app.request(`/api/rigs/${rig.id}/${path}`);
      expect(response.status).toBe(200);
      expect(JSON.parse(decodeURIComponent(response.headers.get("X-OpenRig-Export-Warnings")!))).toEqual(warning);
      const body = await response.text();
      expect(body).not.toMatch(/claude_denied_mcp_servers:|"claudeDeniedMcpServers"/);
      if (path === "spec") expect(body).toContain("# Not carried: worker's claude_denied_mcp_servers, because the saved list can't be read; set it again with rig seat set-permissions --denied-mcp-servers.\n");
    }
  });

  it("keeps a seat name with line breaks inside its Not carried comment for claude_denied_mcp_servers", async () => {
    const rig = rigRepo.createRig("denied-multiline");
    const node = rigRepo.addNode(rig.id, "worker\n[\n", { runtime: "claude-code" });
    db.pragma("ignore_check_constraints = ON");
    db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json='broken' WHERE id=?").run(node.id);
    const body = await (await app.request(`/api/rigs/${rig.id}/spec`)).text();
    expect(body).toContain("# Not carried: worker\\n[\\n's claude_denied_mcp_servers, because the saved list can't be read; set it again with rig seat set-permissions --denied-mcp-servers.\n");
    expect(() => parseYaml(body)).not.toThrow();
  });

  it("GET /api/rigs/:rigId/spec -> 200 + YAML content-type", async () => {
    const rig = rigRepo.createRig("r99");
    rigRepo.addNode(rig.id, "worker", { runtime: "claude-code" });

    const res = await app.request(`/api/rigs/${rig.id}/spec`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/yaml");
    const text = await res.text();
    expect(text).toContain("r99");
  });

  it("GET /api/rigs/:rigId/spec.json -> 200 + JSON", async () => {
    const rig = rigRepo.createRig("r99");
    rigRepo.addNode(rig.id, "worker", { runtime: "claude-code" });

    const res = await app.request(`/api/rigs/${rig.id}/spec.json`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.name).toBe("r99");
    expect(body.nodes).toHaveLength(1);
  });

  it("GET /api/rigs/:rigId/spec preserves a persisted pod-aware workspace", async () => {
    const rig = rigRepo.createRig("workspace-rig");
    const pod = new PodRepository(db).createPod(rig.id, "dev", "Dev");
    rigRepo.addNode(rig.id, "dev.worker", {
      runtime: "claude-code",
      podId: pod.id,
      agentRef: "local:agents/worker",
      profile: "default",
      cwd: "/workspace/app",
    });
    const workspace: import("../src/domain/types.js").WorkspaceSpec = {
      workspaceRoot: "/workspace",
      repos: [
        { name: "app", path: "/workspace/app", kind: "project" },
        { name: "docs", path: "/workspace/docs", kind: "knowledge" },
      ],
      defaultRepo: "app",
      knowledgeRoot: "/workspace/docs",
    };
    rigRepo.setRigWorkspace(rig.id, workspace);

    const res = await app.request(`/api/rigs/${rig.id}/spec`);
    expect(res.status).toBe(200);
    const parsed = PodRigSpecCodec.parse(await res.text());
    expect(PodRigSpecSchema.validate(parsed).valid).toBe(true);
    expect(PodRigSpecSchema.normalize(parsed as Record<string, unknown>).workspace).toEqual(workspace);
  });

  it("names each seat whose launch additions the export doesn't carry (OPR.0.7.0.9)", async () => {
    const home = fs.mkdtempSync(nodePath.join(os.tmpdir(), "export-additions-"));
    const saved = process.env["OPENRIG_HOME"];
    try {
      process.env["OPENRIG_HOME"] = home;
      const rig = rigRepo.createRig("r99");
      rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
      rigRepo.addNode(rig.id, "dev.plain", { runtime: "claude-code" });
      const prompt = nodePath.join(home, "house.md");
      fs.writeFileSync(prompt, "House rules.\n");
      expect(prepareSeatLaunchAdditions(seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime: "claude-code" }), { appendSystemPromptFile: prompt }).ok).toBe(true);
      const text = await (await app.request(`/api/rigs/${rig.id}/spec`)).text();
      expect(text).toContain("# Not carried: dev.impl's launch additions");
      expect(text).not.toContain("dev.plain's launch additions");
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([undefined, "none"] as const)("carries a seat's plugin channels into the exported member with claude_mcp=%s (#2044)", async claudeMcp => {
    const home = fs.mkdtempSync(nodePath.join(os.tmpdir(), "export-channels-"));
    const saved = process.env["OPENRIG_HOME"];
    try {
      process.env["OPENRIG_HOME"] = home;
      const rig = rigRepo.createRig("r98");
      const pod = new PodRepository(db).createPod(rig.id, "dev", "Dev");
      const member = { podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "/workspace" };
      rigRepo.addNode(rig.id, "dev.impl", { ...member, runtime: "claude-code", claudeMcp });
      rigRepo.addNode(rig.id, "dev.plain", { ...member, runtime: "claude-code" });
      const channels = ["plugin:example-channel@example", "plugin:second@example"];
      expect(prepareSeatLaunchAdditions(seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime: "claude-code" }), { pluginChannels: channels }).ok).toBe(true);
      const text = await (await app.request(`/api/rigs/${rig.id}/spec`)).text();
      expect(text).not.toContain("# Not carried:");
      const parsed = PodRigSpecCodec.parse(text);
      expect(PodRigSpecSchema.validate(parsed)).toMatchObject({ valid: true });
      const members = PodRigSpecSchema.normalize(parsed as Record<string, unknown>).pods[0]!.members;
      expect(members.find((m) => m.id === "impl")?.pluginChannels).toEqual(channels);
      expect(members.find((m) => m.id === "impl")?.claudeMcp).toBe(claudeMcp);
      expect(members.find((m) => m.id === "plain")?.pluginChannels).toBeUndefined();
      expect(members.find((m) => m.id === "plain")?.claudeMcp).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(["legacy", "pod-aware"])("names dormant Claude MCP choices in the %s YAML export without changing JSON", async (format) => {
    const rig = rigRepo.createRig("mcp-export");
    const pod = format === "pod-aware" ? new PodRepository(db).createPod(rig.id, "dev", "Dev") : undefined;
    const member = { runtime: "claude-code", podId: pod?.id, agentRef: "local:agents/worker", profile: "default", cwd: "/workspace" };
    const switched = rigRepo.addNode(rig.id, "dev.switched", { ...member, claudeMcp: "none" });
    rigRepo.addNode(rig.id, "dev.claude", { ...member, claudeMcp: "none" });
    rigRepo.addNode(rig.id, "dev.plain", { ...member, runtime: "codex" });
    // Runtime switches retain the saved Claude choice, while the exported declaration describes Codex.
    db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(switched.id);

    const response = await app.request(`/api/rigs/${rig.id}/spec`);
    expect(response.status).toBe(200);
    const yaml = await response.text();
    expect(yaml.split("\n").filter((line) => line.startsWith("# Not carried:"))).toEqual([
      "# Not carried: dev.switched's claude_mcp: none; add it again if this exported copy is switched back to Claude.",
    ]);
    const parsed = PodRigSpecCodec.parse(yaml);
    if (format === "pod-aware") expect(PodRigSpecSchema.validate(parsed).valid).toBe(true);

    const jsonResponse = await app.request(`/api/rigs/${rig.id}/spec.json`);
    expect(jsonResponse.status).toBe(200);
    const json = await jsonResponse.json();
    const members: Array<{ id: string; runtime: string; claudeMcp?: string }> = format === "pod-aware" ? json.pods[0].members : json.nodes;
    const id = (name: string) => format === "pod-aware" ? name : `dev.${name}`;
    expect(members.find((entry) => entry.id === id("switched"))).toMatchObject({ runtime: "codex" });
    expect(members.find((entry) => entry.id === id("switched"))).not.toHaveProperty("claudeMcp");
    expect(members.find((entry) => entry.id === id("claude"))).toMatchObject({ runtime: "claude-code", claudeMcp: "none" });
    expect(members.find((entry) => entry.id === id("plain"))).not.toHaveProperty("claudeMcp");
    expect(json).not.toHaveProperty("notCarried");
    expect(rigRepo.getRig(rig.id)?.nodes.find((node) => node.id === switched.id)?.claudeMcp).toBe("none");
  });

  it("GET /api/rigs/:rigId/spec encodes non-ASCII X-Rig-Root header safely", async () => {
    const rig = rigRepo.createRig("non-ascii-rig");
    const pod = new PodRepository(db).createPod(rig.id, "dev", "Dev");
    rigRepo.addNode(rig.id, "dev.worker", {
      runtime: "claude-code",
      podId: pod.id,
      agentRef: "local:agents/worker",
      profile: "default",
      cwd: "/workspace/app",
    });
    rigRepo.setRigStartupLayers(rig.id, {
      root: "/fixtures/项目/team",
      cultureFile: "culture.md",
      startup: {
        files: [{ kind: "file", path: "start.md", orientation: "role", deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }],
        actions: [],
      },
    });

    const res = await app.request(`/api/rigs/${rig.id}/spec`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-rig-root")).toBe(encodeURIComponent("/fixtures/项目/team"));
    expect(decodeURIComponent(res.headers.get("x-rig-root")!)).toBe("/fixtures/项目/team");
  });

  it("GET nonexistent rig -> 404", async () => {
    const res = await app.request("/api/rigs/nonexistent/spec");
    expect(res.status).toBe(404);
  });

  it("export internal error for corrupted rig -> 500", async () => {
    const rig = rigRepo.createRig("r99");
    // Insert node with no runtime via raw SQL
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, ?, ?)")
      .run("bad-node", rig.id, "broken");

    const res = await app.request(`/api/rigs/${rig.id}/spec`);
    expect(res.status).toBe(500);
  });

  it("#3253: a seat's unreadable process_limits exports the rest of the rig and names the seat, on YAML and JSON, flat and pod-aware", async () => {
    const flat = rigRepo.createRig("limits-flat");
    const flatBad = rigRepo.addNode(flat.id, "worker", { runtime: "codex", cwd: ".", processLimits: { tasksMax: 512 } });
    rigRepo.addNode(flat.id, "capped", { runtime: "codex", cwd: ".", processLimits: { tasksMax: 64 } });
    const podded = rigRepo.createRig("limits-pod");
    const pod = new PodRepository(db).createPod(podded.id, "dev", "Dev");
    const podBad = rigRepo.addNode(podded.id, "dev.impl", { runtime: "codex", podId: pod.id, agentRef: "local:agents/impl", profile: "default",
      cwd: ".", processLimits: { tasksMax: 512 } });
    rigRepo.addNode(podded.id, "dev.qa", { runtime: "codex", podId: pod.id, agentRef: "local:agents/qa", profile: "default",
      cwd: ".", processLimits: { tasksMax: 64 } });
    for (const [rig, bad, seat] of [[flat, flatBad, "worker"], [podded, podBad, "dev.impl"]] as const) {
      db.prepare("UPDATE nodes SET process_limits = ? WHERE id = ?").run("{not json", bad.id);
      const warning = [{ logicalId: seat, reason: "process_limits can't be read; not carried" }];
      // these fixture seats have no recorded source, so the pod-aware rig also names their member startup
      const limitWarnings = (res: Response) => (JSON.parse(decodeURIComponent(res.headers.get("X-OpenRig-Export-Warnings")!)) as
        Array<{ logicalId: string; reason: string }>).filter((w) => w.reason.startsWith("process_limits"));
      const yamlRes = await app.request(`/api/rigs/${rig.id}/spec`);
      expect(yamlRes.status, seat).toBe(200);
      expect(limitWarnings(yamlRes)).toEqual(warning);
      const yaml = await yamlRes.text();
      expect(yaml).toContain(`# Not carried: ${seat}'s process_limits, because the saved value can't be read; it stays stored as it is. ` +
        "Fix it by re-applying the spec with process_limits: { tasks_max: <N>, memory_max: <size> }, or clear it with process_limits: {}");
      // the other seat's valid limit still exports; the unreadable one isn't invented or emptied
      expect(yaml.split("\n").filter((line) => !line.startsWith("#") && line.includes("tasks_max:")).map((line) => line.trim()))
        .toEqual(["tasks_max: 64"]);
      const jsonRes = await app.request(`/api/rigs/${rig.id}/spec.json`);
      expect(jsonRes.status, seat).toBe(200);
      expect(limitWarnings(jsonRes)).toEqual(warning);
      expect((await jsonRes.text()).match(/"tasksMax":\d+/g)).toEqual(['"tasksMax":64']);
      expect(db.prepare("SELECT process_limits FROM nodes WHERE id = ?").get(bad.id)).toEqual({ process_limits: "{not json" });
    }
  });

  /** dev.impl is the model of a seat pool whose agent dev.impl-s1 is live; dev.qa and arch.reviewer are ordinary. */
  function seedPooledRig(name: string) {
    const rig = rigRepo.createRig(name);
    const pods = new PodRepository(db);
    const dev = pods.createPod(rig.id, "dev", "Dev");
    const arch = pods.createPod(rig.id, "arch", "Arch");
    const member = { agentRef: "local:agents/impl", profile: "default", cwd: "." };
    const model = rigRepo.addNode(rig.id, "dev.impl", { ...member, runtime: "claude-code", podId: dev.id,
      pool: { spec: { max: 2, min: 0, dispatchAfterSeconds: 60, idleGraceSeconds: 300, cooldownSeconds: 60, dispatchTag: null, cwdTemplate: null, drain: false } } });
    const qa = rigRepo.addNode(rig.id, "dev.qa", { ...member, runtime: "codex", podId: dev.id });
    const reviewer = rigRepo.addNode(rig.id, "arch.reviewer", { ...member, runtime: "codex", podId: arch.id });
    const agent = rigRepo.addNode(rig.id, "dev.impl-s1", { ...member, runtime: "claude-code", podId: dev.id });
    new SeatPoolSlotsRepository(db).insert({ modelNodeId: model.id, slotNumber: 1, nodeId: agent.id, phase: "live", at: "2026-11-18T00:00:00.000Z" });
    return { rig, model, qa, reviewer, agent };
  }

  const headerWarnings = (res: Response) =>
    JSON.parse(decodeURIComponent(res.headers.get("X-OpenRig-Export-Warnings") ?? "%5B%5D")) as Array<{ logicalId: string; reason: string }>;

  it("An edge that touches a pool agent is left out of edges and named in both the YAML # Not carried line and the X-OpenRig-Export-Warnings header", async () => {
    const { rig, model, qa, reviewer, agent } = seedPooledRig("pool-edges");
    rigRepo.addEdge(rig.id, model.id, qa.id, "can_observe");
    rigRepo.addEdge(rig.id, qa.id, agent.id, "delegates_to");
    rigRepo.addEdge(rig.id, agent.id, reviewer.id, "escalates_to");
    const edgeWarnings = [
      { logicalId: "dev.impl-s1", reason: "escalates_to edge to arch.reviewer touches a seat pool agent; not carried" },
      { logicalId: "dev.qa", reason: "delegates_to edge to dev.impl-s1 touches a seat pool agent; not carried" },
    ];
    const yamlRes = await app.request(`/api/rigs/${rig.id}/spec`);
    expect(yamlRes.status).toBe(200);
    expect(headerWarnings(yamlRes).filter((w) => w.reason.includes(" edge "))).toEqual(edgeWarnings);
    const yaml = await yamlRes.text();
    expect(yaml.split("\n").filter((line) => line.startsWith("# Not carried:") && line.includes(" edge "))).toEqual([
      "# Not carried: the escalates_to edge from dev.impl-s1 to arch.reviewer, because it touches a seat pool agent, which an export leaves out.",
      "# Not carried: the delegates_to edge from dev.qa to dev.impl-s1, because it touches a seat pool agent, which an export leaves out.",
    ]);
    const spec = PodRigSpecSchema.normalize(PodRigSpecCodec.parse(yaml) as Record<string, unknown>);
    expect(spec.pods.find((p) => p.id === "dev")!.edges).toEqual([{ kind: "can_observe", from: "impl", to: "qa" }]);
    expect(spec.edges).toEqual([]);
    const jsonRes = await app.request(`/api/rigs/${rig.id}/spec.json`);
    expect(jsonRes.status).toBe(200);
    expect(headerWarnings(jsonRes).filter((w) => w.reason.includes(" edge "))).toEqual(edgeWarnings);
    const json = await jsonRes.json() as import("../src/domain/types.js").RigSpec;
    expect(json.pods.find((p) => p.id === "dev")!.edges).toEqual([{ kind: "can_observe", from: "impl", to: "qa" }]);
    expect(json.edges).toEqual([]);
  });

  it.each(["{not json", JSON.stringify({ max: -1 })])("A stored block that can't be read (%s) is left out of the export and named in a # Not carried line and in the header, and the rest of the rig exports", async (stored) => {
    const { rig, model } = seedPooledRig("pool-unreadable");
    db.prepare("UPDATE nodes SET pool = ? WHERE id = ?").run(stored, model.id);
    const poolWarning = [{ logicalId: "dev.impl", reason: "pool can't be read; not carried" }];
    const yamlRes = await app.request(`/api/rigs/${rig.id}/spec`);
    expect(yamlRes.status).toBe(200);
    expect(headerWarnings(yamlRes).filter((w) => w.reason.startsWith("pool"))).toEqual(poolWarning);
    const yaml = await yamlRes.text();
    expect(yaml.split("\n").filter((line) => line.startsWith("# Not carried:") && line.includes("pool"))).toEqual([
      "# Not carried: dev.impl's pool, because the saved block can't be read; it stays stored as it is. Fix it by re-applying the spec " +
        "with a pool block that can be used, or clear it with pool: {}.",
    ]);
    expect(yaml.split("\n").filter((line) => !line.startsWith("#") && /^\s*pool:/.test(line))).toEqual([]);
    const parsed = PodRigSpecCodec.parse(yaml);
    expect(PodRigSpecSchema.validate(parsed).valid).toBe(true);
    const spec = PodRigSpecSchema.normalize(parsed as Record<string, unknown>);
    expect(spec.pods.find((p) => p.id === "dev")!.members.map((m) => m.id).sort()).toEqual(["impl", "qa"]);
    expect(spec.pods.find((p) => p.id === "arch")!.members.map((m) => m.id)).toEqual(["reviewer"]);
    const jsonRes = await app.request(`/api/rigs/${rig.id}/spec.json`);
    expect(jsonRes.status).toBe(200);
    expect(headerWarnings(jsonRes).filter((w) => w.reason.startsWith("pool"))).toEqual(poolWarning);
    const json = await jsonRes.json() as import("../src/domain/types.js").RigSpec;
    expect(json.pods.find((p) => p.id === "dev")!.members.find((m) => m.id === "impl")?.pool).toBeUndefined();
    expect(db.prepare("SELECT pool FROM nodes WHERE id = ?").get(model.id)).toEqual({ pool: stored });
  });
});

describe("Rigspec import routes", () => {
  let db: Database.Database;
  let app: Hono;

  beforeEach(() => {
    db = createFullTestDb();
    const setup = createTestApp(db);
    app = setup.app;
  });

  afterEach(() => {
    db.close();
  });

  it("POST /api/rigs/import valid YAML -> 201 + InstantiateResult", async () => {
    const res = await app.request("/api/rigs/import", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: VALID_YAML,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.rigId).toBeDefined();
    expect(body.specName).toBe("r99");
    expect(body.nodes).toHaveLength(1);
  });

  it("POST /api/rigs/import invalid YAML -> 400", async () => {
    const res = await app.request("/api/rigs/import", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: INVALID_YAML,
    });
    expect(res.status).toBe(400);
  });

  it("POST /api/rigs/import preflight failure -> 409", async () => {
    // Create name collision
    const setup = createTestApp(db);
    setup.rigRepo.createRig("r99");

    const res = await setup.app.request("/api/rigs/import", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: VALID_YAML,
    });
    expect(res.status).toBe(409);
  });

  it("POST /api/rigs/import/validate -> 200 + ValidationResult", async () => {
    const res = await app.request("/api/rigs/import/validate", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: VALID_YAML,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.valid).toBe(true);
  });

  it("POST /api/rigs/import/validate invalid YAML -> 400", async () => {
    const res = await app.request("/api/rigs/import/validate", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "not: [valid: yaml: {{{",
    });
    expect(res.status).toBe(400);
  });

  it("POST /api/rigs/import/preflight -> 200 + PreflightResult", async () => {
    const res = await app.request("/api/rigs/import/preflight", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: VALID_YAML,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty("ready");
    expect(body).toHaveProperty("errors");
    expect(body).toHaveProperty("warnings");
  });

  it("POST /api/rigs/import/preflight invalid YAML -> 400", async () => {
    const res = await app.request("/api/rigs/import/preflight", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "not: [valid: yaml: {{{",
    });
    expect(res.status).toBe(400);
  });
});

describe("Rigspec wiring", () => {
  it("startup mounts rigspec routes (createDaemon regression)", async () => {
    const tmuxExec: ExecFn = async () => "";
    const cmuxExec: ExecFn = async () => { throw Object.assign(new Error(""), { code: "ENOENT" }); };
    const { app, db, deps } = await createDaemon({ tmuxExec, cmuxExec });
    const rig = deps.rigRepo.createRig("r99");
    deps.rigRepo.addNode(rig.id, "worker", { runtime: "claude-code" });

    const res = await app.request(`/api/rigs/${rig.id}/spec.json`);
    expect(res.status).toBe(200);
    db.close();
  });

  it("createApp throws on mismatched exporter db handle", () => {
    const db1 = createFullTestDb();
    const db2 = createFullTestDb();
    const goodDeps = createTestApp(db1);
    const otherRepo = new RigRepoClass(db2);
    const otherRegistry = new SessionRegistry(db2);
    const badExporter = new RigSpecExporterClass({ rigRepo: otherRepo, sessionRegistry: otherRegistry });

    expect(() => createApp({
      ...extractDeps(goodDeps),
      rigSpecExporter: badExporter,
    })).toThrow(/rigSpecExporter.*same db handle/);
    db1.close();
    db2.close();
  });

  it("createApp throws on mismatched instantiator db handle", () => {
    const db1 = createFullTestDb();
    const db2 = createFullTestDb();
    const goodDeps = createTestApp(db1);
    expect(() => createApp({
      ...extractDeps(goodDeps),
      rigInstantiator: { db: db2 } as any,
    })).toThrow(/rigInstantiator.*same db handle/);
    db1.close();
    db2.close();
  });

  it("createApp throws on mismatched preflight db handle", () => {
    const db1 = createFullTestDb();
    const db2 = createFullTestDb();
    const goodDeps = createTestApp(db1);
    expect(() => createApp({
      ...extractDeps(goodDeps),
      rigSpecPreflight: { db: db2 } as any,
    })).toThrow(/rigSpecPreflight.*same db handle/);
    db1.close();
    db2.close();
  });

  it("startup constructs all Phase 3 deps", async () => {
    const tmuxExec: ExecFn = async () => "";
    const cmuxExec: ExecFn = async () => { throw Object.assign(new Error(""), { code: "ENOENT" }); };
    const { app, db } = await createDaemon({ tmuxExec, cmuxExec });

    // Import route is mounted (proves instantiator + preflight wired)
    const res = await app.request("/api/rigs/import/validate", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: VALID_YAML,
    });
    expect(res.status).toBe(200);
    db.close();
  });

  it("round-trip: export then import produces equivalent rig", async () => {
    const db1 = createFullTestDb();
    const setup = createTestApp(db1);
    const rig = setup.rigRepo.createRig("r99");
    setup.rigRepo.addNode(rig.id, "worker", { runtime: "claude-code", role: "worker" });

    // Export
    const exportRes = await setup.app.request(`/api/rigs/${rig.id}/spec`);
    const yaml = await exportRes.text();

    // Import into fresh app
    const db2 = createFullTestDb();
    const setup2 = createTestApp(db2);
    const importRes = await setup2.app.request("/api/rigs/import", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: yaml,
    });
    expect(importRes.status).toBe(201);
    const body = await importRes.json();
    expect(body.specName).toBe("r99");
    expect(body.nodes).toHaveLength(1);

    db1.close();
    db2.close();
  });
});

const POD_AWARE_YAML = `
version: "0.2"
name: pod-rig
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: /tmp
    edges: []
edges: []
`;

const WORKSPACE_ONLY_YAML = `
version: "0.2"
name: workspace-declaration
workspace:
  workspace_root: /workspace
  repos:
    - name: app
      path: app
      kind: project
    - name: docs
      path: /workspace/docs
      kind: knowledge
  default_repo: app
  knowledge_root: /workspace/docs
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        # Deliberately invalid unrelated topology: workspace-only apply ignores it.
        agent_ref: ""
        profile: none
        runtime: terminal
        cwd: /workspace/app
    edges: []
edges: []
`;

const INVALID_POD_YAML = `
version: "0.2"
name: bad
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`;

const MATERIALIZE_POD_YAML = `
version: "0.2"
name: live-topology
pods:
  - id: research
    label: Research
    members:
      - id: scout
        agent_ref: "builtin:terminal"
        profile: none
        runtime: terminal
        cwd: /tmp
    edges: []
edges: []
`;

const MATERIALIZE_RELATIVE_CWD_YAML = `
version: "0.2"
name: cwd-override-topology
pods:
  - id: research
    label: Research
    members:
      - id: scout
        agent_ref: "builtin:terminal"
        profile: none
        runtime: terminal
        cwd: /openrig-install-should-not-be-used
    edges: []
edges: []
`;

const MATERIALIZE_FRAGMENT_YAML = `
version: "0.2"
name: research-fragment
pods:
  - id: research
    label: Research
    members:
      - id: scout
        agent_ref: "builtin:terminal"
        profile: none
        runtime: terminal
        cwd: /tmp
    edges: []
edges:
  - kind: delegates_to
    from: orch.lead
    to: research.scout
`;

describe("Rigspec import routes (pod-aware dual-stack)", () => {
  let db: Database.Database;
  let app: Hono;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = createFullTestDb();
    migrate(db, [workspacePrimitiveSchema]);
    const setup = createTestApp(db);
    app = setup.app;
    rigRepo = setup.rigRepo;
    sessionRegistry = setup.sessionRegistry;
  });

  afterEach(() => {
    db.close();
  });

  // T3: validate endpoint auto-detects pod-aware format
  it("POST /api/rigs/import/validate with pod-aware YAML returns valid:true", async () => {
    const res = await app.request("/api/rigs/import/validate", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: POD_AWARE_YAML,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.valid).toBe(true);
  });

  it("POST /api/rigs/import/validate rejects an unknown topology key with its exact path and consequence", async () => {
    const res = await app.request("/api/rigs/import/validate", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: POD_AWARE_YAML.replace('name: pod-rig', 'name: pod-rig\noperating_mod: lab'),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.valid).toBe(false);
    expect(body.errors).toContain(
      'operating_mod: unknown key "operating_mod"; refusing the spec because normalization would otherwise discard it and alter the requested topology',
    );
  });

  // T4: validate endpoint with invalid pod-aware YAML returns errors
  it("POST /api/rigs/import/validate with invalid pod-aware YAML returns errors", async () => {
    const res = await app.request("/api/rigs/import/validate", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: INVALID_POD_YAML,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.valid).toBe(false);
    expect(body.errors.length).toBeGreaterThan(0);
  });

  // T5: validate still works for legacy YAML
  it("POST /api/rigs/import/validate still works for legacy YAML", async () => {
    const res = await app.request("/api/rigs/import/validate", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: VALID_YAML,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.valid).toBe(true);
  });

  // T7: import pod-aware spec without X-Rig-Root returns 400
  it("POST /api/rigs/import with pod-aware YAML but no X-Rig-Root returns 400", async () => {
    const res = await app.request("/api/rigs/import", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: POD_AWARE_YAML,
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("missing_rig_root");
  });

  it("POST /api/rigs/import returns 409 and preserves compose project conflict guidance", async () => {
    const message = "Replacement has multiple predecessor Compose projects (old-a: project-a; old-b: project-b). Set services.project_name in the rig spec YAML to the project you intend to use, then re-run the same command. No services were started.";
    const routeApp = createTestApp(db, {
      appDeps: {
        podInstantiator: {
          db,
          instantiate: async () => ({ ok: false, code: "compose_project_conflict", message }),
        } as never,
      },
    }).app;

    const res = await routeApp.request("/api/rigs/import", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Rig-Root": "/tmp" },
      body: POD_AWARE_YAML,
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("compose_project_conflict");
    expect(body.error).toBe(message);
    expect(body.message).toBe(message);
  });

  // T8: preflight pod-aware spec without X-Rig-Root returns 400
  it("POST /api/rigs/import/preflight with pod-aware YAML but no X-Rig-Root returns 400", async () => {
    const res = await app.request("/api/rigs/import/preflight", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: POD_AWARE_YAML,
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ready).toBe(false);
    expect(body.errors).toContain("X-Rig-Root header required for pod-aware specs");
  });

  // T9: legacy import still works through dual-stack
  it("POST /api/rigs/import with legacy YAML still creates rig", async () => {
    const res = await app.request("/api/rigs/import", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: VALID_YAML,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.rigId).toBeDefined();
    expect(body.specName).toBe("r99");
  });

  it("POST /api/rigs/import/workspace changes only workspace_json and is idempotent", async () => {
    const rig = rigRepo.createRig("host-rig");
    const pod = new PodRepository(db).createPod(rig.id, "dev", "Dev");
    const node = rigRepo.addNode(rig.id, "dev.impl", {
      runtime: "terminal",
      podId: pod.id,
      agentRef: "builtin:terminal",
      profile: "none",
      cwd: "/workspace/app",
    });
    sessionRegistry.registerSession(node.id, "dev-impl@host-rig");
    sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: "dev-impl@host-rig" });

    const topology = () => ({
      pods: db.prepare("SELECT * FROM pods WHERE rig_id = ? ORDER BY id").all(rig.id),
      nodes: db.prepare("SELECT * FROM nodes WHERE rig_id = ? ORDER BY id").all(rig.id),
      edges: db.prepare("SELECT * FROM edges WHERE rig_id = ? ORDER BY id").all(rig.id),
      sessions: db.prepare("SELECT s.* FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ? ORDER BY s.id").all(rig.id),
      bindings: db.prepare("SELECT b.* FROM bindings b JOIN nodes n ON n.id = b.node_id WHERE n.rig_id = ? ORDER BY b.id").all(rig.id),
    });
    const before = topology();

    const first = await app.request("/api/rigs/import/workspace", {
      method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Target-Rig-Id": rig.id },
      body: WORKSPACE_ONLY_YAML,
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ rigId: rig.id, changed: true });
    expect(topology()).toEqual(before);
    expect(rigRepo.getRigWorkspace(rig.id)).toEqual({
      workspaceRoot: "/workspace",
      repos: [
        { name: "app", path: "/workspace/app", kind: "project" },
        { name: "docs", path: "/workspace/docs", kind: "knowledge" },
      ],
      defaultRepo: "app",
      knowledgeRoot: "/workspace/docs",
    });
    const afterFirst = db.prepare("SELECT workspace_json, updated_at FROM rigs WHERE id = ?").get(rig.id);

    const second = await app.request("/api/rigs/import/workspace", {
      method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Target-Rig-Id": rig.id },
      body: WORKSPACE_ONLY_YAML,
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ rigId: rig.id, changed: false });
    expect(db.prepare("SELECT workspace_json, updated_at FROM rigs WHERE id = ?").get(rig.id)).toEqual(afterFirst);
    expect(topology()).toEqual(before);

    const exported = await app.request(`/api/rigs/${rig.id}/spec`);
    expect(exported.status).toBe(200);
    expect(PodRigSpecSchema.normalize(PodRigSpecCodec.parse(await exported.text()) as Record<string, unknown>).workspace)
      .toEqual(rigRepo.getRigWorkspace(rig.id));
  });

  it("POST /api/rigs/import/workspace fails before mutation for invalid input or target", async () => {
    const rig = rigRepo.createRig("host-rig");
    const original = {
      workspaceRoot: "/original",
      repos: [{ name: "original", path: "/original", kind: "project" as const }],
      defaultRepo: "original",
    };
    rigRepo.setRigWorkspace(rig.id, original);
    const preimage = db.prepare("SELECT workspace_json, updated_at FROM rigs WHERE id = ?").get(rig.id);

    const invalidDefault = await app.request("/api/rigs/import/workspace", {
      method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Target-Rig-Id": rig.id },
      body: WORKSPACE_ONLY_YAML.replace("default_repo: app", "default_repo: missing"),
    });
    expect(invalidDefault.status).toBe(400);
    expect(await invalidDefault.json()).toMatchObject({ code: "validation_failed" });

    const invalidRepo = await app.request("/api/rigs/import/workspace", {
      method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Target-Rig-Id": rig.id },
      body: WORKSPACE_ONLY_YAML.replace("kind: project", "kind: executable"),
    });
    expect(invalidRepo.status).toBe(400);
    expect(await invalidRepo.json()).toMatchObject({ code: "validation_failed" });

    const missingWorkspace = await app.request("/api/rigs/import/workspace", {
      method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Target-Rig-Id": rig.id },
      body: POD_AWARE_YAML,
    });
    expect(missingWorkspace.status).toBe(400);
    expect(await missingWorkspace.json()).toMatchObject({ code: "workspace_required" });

    const missingTarget = await app.request("/api/rigs/import/workspace", {
      method: "POST",
      headers: { "Content-Type": "text/yaml" },
      body: WORKSPACE_ONLY_YAML,
    });
    expect(missingTarget.status).toBe(400);
    expect(await missingTarget.json()).toMatchObject({ code: "target_rig_required" });

    const unknownTarget = await app.request("/api/rigs/import/workspace", {
      method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Target-Rig-Id": "missing" },
      body: WORKSPACE_ONLY_YAML,
    });
    expect(unknownTarget.status).toBe(404);
    expect(await unknownTarget.json()).toMatchObject({ code: "target_rig_not_found" });

    expect(db.prepare("SELECT workspace_json, updated_at FROM rigs WHERE id = ?").get(rig.id)).toEqual(preimage);
    expect(rigRepo.listRigs()).toHaveLength(1);
  });

  it("#1631 materialize and re-import preserve a member-only startup root and declaration", async () => {
    const originalRoot = nodePath.resolve(os.tmpdir(), "original-member-root");
    const yaml = POD_AWARE_YAML.replace('agent_ref: "local:agents/impl"', 'agent_ref: "builtin:terminal"').replace("runtime: claude-code", "runtime: terminal").replace("profile: default", "profile: none").replace("        cwd: /tmp", `        cwd: /tmp
        startup:
          files:
            - path: notes/member.md
              delivery_hint: send_text
          actions:
            - type: send_text
              value: orient
              phase: after_ready
              idempotent: true`);
    const created = await app.request("/api/rigs/import/materialize", {
      method: "POST", headers: { "Content-Type": "text/yaml", "X-Rig-Root": originalRoot }, body: yaml,
    });
    const first = await created.json();
    expect(created.status, JSON.stringify(first)).toBe(201);
    const rigId = first.rigId as string;
    expect(rigRepo.getRigStartupLayers(rigId)?.root).toBe(originalRoot);
    const exportedResponse = await app.request(`/api/rigs/${rigId}/spec`);
    expect(decodeURIComponent(exportedResponse.headers.get("X-Rig-Root")!)).toBe(originalRoot);
    const exported = await exportedResponse.text();
    const normalized = PodRigSpecSchema.normalize(PodRigSpecCodec.parse(exported) as Record<string, unknown>);
    const startup = normalized.pods[0]!.members[0]!.startup!;
    expect(startup.files[0]!.path).toBe("notes/member.md");
    expect(startup.actions[0]!.value).toBe("orient");
    expect(nodePath.resolve(originalRoot, startup.files[0]!.path)).toBe(nodePath.join(originalRoot, "notes", "member.md"));
    const restored = await app.request("/api/rigs/import/materialize", {
      method: "POST", headers: { "Content-Type": "text/yaml", "X-Rig-Root": originalRoot },
      body: exported.replace("name: pod-rig", "name: restored-rig"),
    });
    expect(restored.status).toBe(201);
    const second = await restored.json();
    const reexport = await (await app.request(`/api/rigs/${second.rigId}/spec`)).text();
    const roundTrip = PodRigSpecSchema.normalize(PodRigSpecCodec.parse(reexport) as Record<string, unknown>);
    expect(roundTrip.pods[0]!.members[0]!.startup).toEqual(startup);
    expect(sessionRegistry.getSessionsForRig(rigId)).toEqual([]);
    expect(sessionRegistry.getSessionsForRig(second.rigId)).toEqual([]);
  });

  it("#1631 materializes and exports action-only pod startup without launching", async () => {
    const root = nodePath.resolve(os.tmpdir(), "pod-action-root");
    const yaml = POD_AWARE_YAML.replace('agent_ref: "local:agents/impl"', 'agent_ref: "builtin:terminal"')
      .replace("runtime: claude-code", "runtime: terminal").replace("profile: default", "profile: none")
      .replace("    label: Dev", `    label: Dev
    startup:
      actions:
        - type: send_text
          value: orient pod
          phase: after_ready
          idempotent: true
          applies_on: [fresh_start]`);
    const created = await app.request("/api/rigs/import/materialize", { method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Rig-Root": root }, body: yaml });
    expect(created.status).toBe(201);
    const { rigId } = await created.json();
    const exported = await (await app.request(`/api/rigs/${rigId}/spec`)).text();
    const parsed = PodRigSpecSchema.normalize(PodRigSpecCodec.parse(exported) as Record<string, unknown>);
    expect(parsed.pods[0]!.startup?.actions).toMatchObject([{ type: "send_text", value: "orient pod", phase: "after_ready", idempotent: true, appliesOn: ["fresh_start"] }]);
    const restored = await app.request("/api/rigs/import/materialize", { method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Rig-Root": root }, body: exported.replace("name: pod-rig", "name: restored-pod") });
    expect(restored.status).toBe(201);
    const second = await restored.json();
    const again = await (await app.request(`/api/rigs/${second.rigId}/spec`)).text();
    const roundTrip = PodRigSpecSchema.normalize(PodRigSpecCodec.parse(again) as Record<string, unknown>);
    expect(roundTrip.pods[0]!.startup).toEqual(parsed.pods[0]!.startup);
    expect(sessionRegistry.getSessionsForRig(rigId)).toEqual([]);
    expect(sessionRegistry.getSessionsForRig(second.rigId)).toEqual([]);
  });

  it("#1631 exports pod actions and member startup together", async () => {
    const root = nodePath.resolve(os.tmpdir(), "pod-member-root");
    const yaml = POD_AWARE_YAML.replace('agent_ref: "local:agents/impl"', 'agent_ref: "builtin:terminal"')
      .replace("runtime: claude-code", "runtime: terminal").replace("profile: default", "profile: none")
      .replace("    label: Dev", `    label: Dev
    startup:
      actions:
        - type: send_text
          value: pod orientation
          phase: after_ready
          idempotent: true
          applies_on: [fresh_start]`)
      .replace("        cwd: /tmp", `        cwd: /tmp
        startup:
          files:
            - path: member.md
              required: false`);
    const created = await app.request("/api/rigs/import/materialize", { method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Rig-Root": root }, body: yaml });
    expect(created.status).toBe(201);
    const { rigId } = await created.json();
    const response = await app.request(`/api/rigs/${rigId}/spec`);
    const parsed = PodRigSpecSchema.normalize(PodRigSpecCodec.parse(await response.text()) as Record<string, unknown>);
    expect(parsed.pods[0]!.startup?.actions[0]?.value).toBe("pod orientation");
    expect(parsed.pods[0]!.members[0]!.startup?.files[0]?.path).toBe("member.md");
    expect(sessionRegistry.getSessionsForRig(rigId)).toEqual([]);
  });

  it("#1631 preserves mixed pod files and actions with their original root", async () => {
    const root = nodePath.resolve(os.tmpdir(), "mixed-pod-root");
    const yaml = POD_AWARE_YAML.replace('agent_ref: "local:agents/impl"', 'agent_ref: "builtin:terminal"')
      .replace("runtime: claude-code", "runtime: terminal").replace("profile: default", "profile: none")
      .replace("    label: Dev", `    label: Dev
    startup:
      files:
        - path: docs/pod.md
          required: false
      actions:
        - type: send_text
          value: orient pod
          phase: after_ready
          idempotent: true
          applies_on: [fresh_start]`);
    const created = await app.request("/api/rigs/import/materialize", { method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Rig-Root": root }, body: yaml });
    expect(created.status).toBe(201);
    const { rigId } = await created.json();
    const response = await app.request(`/api/rigs/${rigId}/spec`);
    expect(decodeURIComponent(response.headers.get("X-Rig-Root")!)).toBe(root);
    const parsed = PodRigSpecSchema.normalize(PodRigSpecCodec.parse(await response.text()) as Record<string, unknown>);
    expect(parsed.pods[0]!.startup?.files[0]?.path).toBe("docs/pod.md");
    expect(nodePath.resolve(root, parsed.pods[0]!.startup!.files[0]!.path)).toBe(nodePath.join(root, "docs", "pod.md"));
    expect(parsed.pods[0]!.startup?.actions[0]?.value).toBe("orient pod");
    expect(rigRepo.getRigStartupLayers(rigId)?.podStartupFiles?.dev?.[0]?.path).toBe("docs/pod.md");
  });

  it("#1631 exports files and actions for the valid __proto__ pod id", async () => {
    const root = nodePath.resolve(os.tmpdir(), "proto-pod-root");
    const yaml = POD_AWARE_YAML.replace('agent_ref: "local:agents/impl"', 'agent_ref: "builtin:terminal"')
      .replace("runtime: claude-code", "runtime: terminal").replace("profile: default", "profile: none")
      .replace("  - id: dev", "  - id: __proto__")
      .replace("    label: Dev", `    label: Dev
    startup:
      files:
        - path: docs/pod.md
          required: false
      actions:
        - type: send_text
          value: orient pod
          phase: after_ready
          idempotent: true
          applies_on: [fresh_start]`);
    const created = await app.request("/api/rigs/import/materialize", { method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Rig-Root": root }, body: yaml });
    expect(created.status, JSON.stringify(await created.clone().json())).toBe(201);
    const { rigId } = await created.json();
    const response = await app.request(`/api/rigs/${rigId}/spec`);
    const parsed = PodRigSpecSchema.normalize(PodRigSpecCodec.parse(await response.text()) as Record<string, unknown>);
    expect(parsed.pods[0]!.id).toBe("__proto__");
    expect(parsed.pods[0]!.startup?.files[0]?.path).toBe("docs/pod.md");
    expect(parsed.pods[0]!.startup?.actions[0]?.value).toBe("orient pod");
  });

  it("POST /api/rigs/import/materialize creates rig structure without launching", async () => {
    const res = await app.request("/api/rigs/import/materialize", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Rig-Root": "/tmp" },
      body: MATERIALIZE_POD_YAML,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.rigId).toBeDefined();
    expect(body.nodes).toEqual([{ logicalId: "research.scout", status: "materialized" }]);
  });

  it("POST /api/rigs/import/materialize honors X-Cwd-Override", async () => {
    const setup = createTestApp(db);
    const res = await setup.app.request("/api/rigs/import/materialize", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Rig-Root": "/tmp", "X-Cwd-Override": "/tmp" },
      body: MATERIALIZE_RELATIVE_CWD_YAML,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    const rig = setup.rigRepo.getRig(body.rigId);
    expect(rig?.nodes.find((node) => node.logicalId === "research.scout")?.cwd).toBe("/tmp");
  });

  it("POST /api/rigs/import/materialize can target an existing rig", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("host-rig");
    setup.rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/tmp" });

    const res = await setup.app.request("/api/rigs/import/materialize", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "X-Rig-Root": "/tmp",
        "X-Target-Rig-Id": rig.id,
      },
      body: MATERIALIZE_FRAGMENT_YAML,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.rigId).toBe(rig.id);
    expect(body.nodes).toEqual([{ logicalId: "research.scout", status: "materialized" }]);
  });
});

function extractDeps(setup: ReturnType<typeof createTestApp>) {
  return {
    rigRepo: setup.rigRepo,
    sessionRegistry: setup.sessionRegistry,
    eventBus: setup.eventBus,
    nodeLauncher: setup.nodeLauncher,
    tmuxAdapter: (setup as any).tmuxAdapter ?? setup.app,
    cmuxAdapter: (setup as any).cmuxAdapter ?? setup.app,
    snapshotCapture: setup.snapshotCapture,
    snapshotRepo: setup.snapshotRepo,
    restoreOrchestrator: setup.restoreOrchestrator,
    rigSpecExporter: setup.rigSpecExporter,
    rigSpecPreflight: setup.rigSpecPreflight,
    rigInstantiator: setup.rigInstantiator,
    podInstantiator: (setup as any).podInstantiator,
    podBundleSourceResolver: (setup as any).podBundleSourceResolver,
  };
}
