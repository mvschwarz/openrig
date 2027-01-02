// Slice 16: what a seat's successor is planned to launch with on the other runtime, from the seat's own agent spec.
// The spec here declares a Claude model on its profile and Codex defaults, so each direction shows which applies and
// which is dropped (P5: a default declared for the source runtime doesn't reach the target).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { planRuntimeSwitchMaterials, type SwitchRuntime } from "../src/domain/runtime-switch-materials.js";
import { seatSkillLocation, seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { reconcileSkillLoadout, resolveSkillLoadout } from "../src/domain/skill-catalog.js";
import { reconcileAppOwner } from "../src/domain/seat-skill-apply.js";
import { AppAgentStore, appSkillsOf } from "../src/domain/studio-app-skills.js";
import { seatSkillsPointerStartupFile } from "../src/domain/rigspec-instantiator.js";
import { runningBuiltinAssetsRoot } from "../src/domain/builtin-startup-files.js";
import type { ParsedStartupContext } from "../src/domain/seat-lifecycle-service.js";
import type { Node } from "../src/domain/types.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { piAccountSwitchStateRoot } from "../src/domain/pi-account-state.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { managedBlockText } from "../src/domain/managed-blocks.js";
import { managedBlockRecords } from "../src/domain/managed-block-records.js";
import { roleMcpReader } from "../src/domain/role-mcp.js";

const AGENT_YAML = `name: impl
version: "1.0.0"
defaults:
  runtime: codex
  model: gpt-5.5
  effort: high
startup:
  files: []
  actions: []
resources:
  skills:
    - id: review
      path: skills/review
profiles:
  default:
    preferences:
      runtime: claude-code
      model: claude-opus-5-5
    uses:
      skills: [review]
`;

describe("a runtime switch plans the successor from the seat's own agent spec", () => {
  let tmp: string;
  let agentDir: string;
  let home: string;
  let db: Database.Database;
  let rigRepo: RigRepository;
  let rigId: string;

  beforeEach(() => {
    tmp = mkdtempSync(nodePath.join(tmpdir(), "s16-materials-"));
    agentDir = nodePath.join(tmp, "rig", "agents", "impl");
    home = nodePath.join(tmp, "openrig-home");
    mkdirSync(nodePath.join(agentDir, "skills", "review"), { recursive: true });
    mkdirSync(nodePath.join(agentDir, "startup"), { recursive: true });
    mkdirSync(nodePath.join(tmp, "project"), { recursive: true });
    writeFileSync(nodePath.join(agentDir, "agent.yaml"), AGENT_YAML);
    writeFileSync(nodePath.join(agentDir, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Use when reviewing.\n---\n# Review\n");
    writeFileSync(nodePath.join(agentDir, "startup", "role.md"), "# The implementer's role\n");
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    rigId = rigRepo.createRig("seat-rig").id;
  });
  afterEach(() => { db.close(); rmSync(tmp, { recursive: true, force: true }); });

  const seat = (runtime: SwitchRuntime, extra: { model?: string; codexConfigProfile?: string } = {}): Node =>
    rigRepo.addNode(rigId, "dev.impl", { runtime, cwd: nodePath.join(tmp, "project"), agentRef: "local:agents/impl", profile: "default",
      resolvedSpecName: "impl", ...extra });

  /** What the seat's last launch saved: its role file from the agent folder, the seat-skills pointer, a Codex seat's catalog
   *  and its identity, a startup text and a slash command. */
  const savedContext = (node: Node, from: SwitchRuntime): ParsedStartupContext => ({
    runtime: from, hash: "saved",
    plan: { runtime: from, cwd: node.cwd!, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
    resolvedStartupFiles: [
      { path: "startup/role.md", absolutePath: nodePath.join(agentDir, "startup", "role.md"), ownerRoot: agentDir, deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"] },
      seatSkillsPointerStartupFile(),
      ...(from === "codex" ? [{ path: "openrig-seat-skills.md", absolutePath: seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "codex" }, home).catalogPath,
        ownerRoot: home, deliveryHint: "send_text" as const, required: false, appliesOn: ["fresh_start" as const, "restore" as const] }] : []),
    ],
    startupActions: [
      { type: "send_text", value: `Identity:\n- rig: seat-rig\n- runtime: ${from}\n- session: dev-impl@seat-rig`, phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true, builtin: "session_identity" },
      { type: "send_text", value: "Read your queue first.", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
      { type: "slash_command", value: "/rename impl", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
    ],
  });

  const plan = (node: Node, from: SwitchRuntime, to: SwitchRuntime, explicit: { model?: string; effort?: string } = {}) =>
    planRuntimeSwitchMaterials({ db, node, rigName: "seat-rig", canonicalSession: "dev-impl@seat-rig", claudeSideload: true, runtime: to, explicit,
      saved: savedContext(node, from), openrigHome: home, resolution: { homedir: tmp, skillsRoot: nodePath.join(tmp, "no-catalog") } });

  it("Codex to Claude Code: the spec's Claude model applies; its Codex effort and the seat's Codex settings are dropped, and the plan says so", () => {
    const materials = plan(seat("codex", { model: "gpt-5.5", codexConfigProfile: "fast" }), "codex", "claude-code");
    expect(materials.settings.model).toEqual({ value: "claude-opus-5-5", source: "agent_spec" });
    expect(materials.settings.effort).toEqual({ value: null, source: "native_default" });
    expect(materials.settings.codexConfigProfile).toEqual({ value: null, source: "native_default" });
    expect(materials.dropped).toEqual(expect.arrayContaining([
      { setting: "model", value: "gpt-5.5" },
      { setting: "codex config profile", value: "fast" },
      { setting: "effort (agent spec, spec defaults, declared for codex)", value: "high" },
    ]));
    expect(materials.resolvedSpec?.name).toBe("impl");
  });

  // #3245: a catalog whose path runs through a link isn't read through it, so the successor's first turn doesn't carry it.
  it.each([true, false])("a Claude target with launch.claude_sideload off sends its skill list in the first turn, unless its path is a link out (%s)", async (linked) => {
    const node = seat("codex");
    const materials = planRuntimeSwitchMaterials({ db, node, rigName: "seat-rig", canonicalSession: "dev-impl@seat-rig", claudeSideload: false, runtime: "claude-code",
      explicit: {}, saved: savedContext(node, "codex"), openrigHome: home, resolution: { homedir: tmp, skillsRoot: nodePath.join(tmp, "no-catalog") } });
    const target = seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "claude-code" }, home);
    // The adapter, stubbed here, projects the seat's skills; one is already in its storage.
    mkdirSync(nodePath.join(target.skillsRoot, "review"), { recursive: true });
    writeFileSync(nodePath.join(target.skillsRoot, "review", "SKILL.md"), "---\nname: review\ndescription: Use when reviewing.\n---\n# Review\n");
    const outside = nodePath.join(tmp, "outside.md");
    if (linked) {
      writeFileSync(outside, "not the seat's to send\n");
      mkdirSync(target.root, { recursive: true });
      symlinkSync(outside, target.catalogPath);
    }
    const adapter = { project: async () => ({ projected: [], skipped: [], failed: [], warnings: [] }), deliverStartup: async () => ({ delivered: 0, failed: [] }) };
    const notes = await materials.prepare({ nodeId: node.id, cwd: node.cwd, tmuxSession: "openrig-switch-staged", ...materials.bindingAdditions() } as NodeBinding, adapter as never);
    if (linked) {
      expect(notes).toContain(`seat_catalog_refused: ${target.catalogPath} is not inside this seat's storage (a link on the way); nothing was written there`);
      expect(materials.firstTurn).not.toContain("not the seat's to send");
      expect(materials.firstTurn).not.toContain("openrig-seat-skills.md");
    } else {
      expect(materials.firstTurn).toContain("--- Seat material: openrig-seat-skills.md ---");
      expect(materials.firstTurn).toContain("These are files to read, not Claude Code skills");
    }
    // Sent in this switch only: a later start or resume follows the setting its own launch reads, not a saved catalog.
    expect(materials.files.map((file) => file.absolutePath)).not.toContain(target.catalogPath);
  });

  it("Claude Code to Codex: the spec's Codex defaults apply, and its Claude model is dropped and named", () => {
    const materials = plan(seat("claude-code"), "claude-code", "codex");
    expect(materials.settings.model).toEqual({ value: "gpt-5.5", source: "agent_spec" });
    expect(materials.settings.effort).toEqual({ value: "high", source: "agent_spec" });
    expect(materials.settings.advisor).toEqual({ value: null, source: "native_default" });
    expect(materials.dropped).toContainEqual({ setting: "model (agent spec, profile default, declared for claude-code)", value: "claude-opus-5-5" });
  });

  it("a switch to a community harness adds the notes pointer to the identity, and a switch back drops it", () => {
    const pointer = "rig context trace --rig seat-rig --seat dev-impl --name LEARNED.md";
    const node = seat("claude-code");
    const toCommunity = plan(node, "claude-code", "agy");
    expect(toCommunity.firstTurn).toContain(pointer);
    const back = planRuntimeSwitchMaterials({ db, node, rigName: "seat-rig", canonicalSession: "dev-impl@seat-rig", claudeSideload: true, runtime: "codex", explicit: {},
      saved: { ...savedContext(node, "claude-code"), startupActions: toCommunity.actions }, openrigHome: home,
      resolution: { homedir: tmp, skillsRoot: nodePath.join(tmp, "no-catalog") } });
    expect(back.firstTurn).not.toContain(pointer);
  });

  it.each(["codex", "claude-code"] as const)("prepares %s → Pi in isolated successor storage with target settings", async from => {
    const node = seat(from, { model: "source-model" });
    const materials = plan(node, from, "pi");
    expect(materials.settings.model).toEqual({ value: null, source: "native_default" });
    expect(materials.settings.effort).toEqual({ value: null, source: "native_default" });
    expect(materials.firstTurn).toContain("- runtime: pi");
    expect(materials.files.map(file => file.absolutePath)).not.toContain(seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: from }, home).catalogPath);
    const explicit = plan(node, from, "pi", { model: "provider/pi-model", effort: "medium" });
    expect(explicit.settings.model).toEqual({ value: "provider/pi-model", source: "explicit" });
    expect(explicit.settings.effort).toEqual({ value: "medium", source: "explicit" });
    const base = nodePath.join(home, "state", "pi");
    const canonical = "dev-impl@seat-rig";
    const adapter = new PiRuntimeAdapter({ stateRoot: base, runnerEntryPath: "/unused-runner.js", tmux: {},
      fsOps: { exists: existsSync, readFile: (p: string) => readFileSync(p, "utf8"), writeFile: writeFileSync,
        mkdirp: (p: string) => mkdirSync(p, { recursive: true }), listFiles: readdirSync } } as never);
    await materials.prepare({ nodeId: node.id, cwd: node.cwd, tmuxSession: "openrig-switch-staged", launchGeneration: "next",
      runtimeSwitchFrom: { runtime: from, session: canonical, pane: "%0", generation: "old" }, ...materials.bindingAdditions() } as NodeBinding, adapter);
    const target = piSeatPaths(piAccountSwitchStateRoot(base, "next"), canonical);
    expect(readFileSync(nodePath.join(target.agentDir, "skills", "review", "SKILL.md"), "utf8")).toContain("# Review");
    expect(existsSync(piSeatPaths(base, canonical).agentDir)).toBe(false);
    expect(existsSync(nodePath.join(node.cwd!, ".claude"))).toBe(false);
    expect(materials.notRun).toEqual(["/rename impl"]);
  });

  it.each(["codex", "claude-code"] as const)("Pi → %s resolves that runtime's spec and materials", to => {
    const materials = plan(seat("pi", { model: "provider/pi-model" }), "pi", to);
    expect(materials.settings.model).toEqual({ value: to === "codex" ? "gpt-5.5" : "claude-opus-5-5", source: "agent_spec" });
    expect(materials.settings.effort.value).toBe(to === "codex" ? "high" : null);
    expect(materials.firstTurn).toContain(`- runtime: ${to}`);
    expect(materials.bindingAdditions().seatSkillsRoot).toBe(seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: to }, home).skillsRoot);
    expect(materials.dropped).toContainEqual({ setting: "model", value: "provider/pi-model" });
  });

  it("an explicit option wins over the spec", () => {
    const materials = plan(seat("codex"), "codex", "claude-code", { model: "claude-sonnet-5", effort: "max" });
    expect(materials.settings.model).toEqual({ value: "claude-sonnet-5", source: "explicit" });
    expect(materials.settings.effort).toEqual({ value: "max", source: "explicit" });
  });

  it.each(["codex", "claude-code"] as const)("Pi → %s carries target role selection without changing the predecessor's saved context", to => {
    writeFileSync(nodePath.join(agentDir, "agent.yaml"), AGENT_YAML
      .replace("  skills:\n", "  runtime_resources:\n    - id: tools\n      runtime: '*'\n      type: mcp_servers\n      path: tools.json\n  skills:\n")
      .replace("      skills: [review]", "      skills: [review]\n      runtime_resources: [tools]"));
    writeFileSync(nodePath.join(agentDir, "tools.json"), JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "target-fixture" } } }));
    const node = seat("pi");
    db.prepare("INSERT INTO node_startup_context(node_id, runtime, projection_entries_json, resolved_files_json, startup_actions_json) VALUES (?, 'pi', '[]', '[]', '[]')").run(node.id);
    const read = roleMcpReader(db);
    const materials = plan(node, "pi", to);
    const additions = materials.bindingAdditions();
    expect(read(node.id, to, additions.roleMcpEntries).args.join(" ")).toContain("target-fixture");
    expect(read(node.id, to).args).toEqual([]);
    expect(db.prepare("SELECT runtime, projection_entries_json FROM node_startup_context WHERE node_id = ?").get(node.id))
      .toEqual({ runtime: "pi", projection_entries_json: "[]" });
    // An explicit empty target selection must not fall back to the saved selection.
    db.prepare("UPDATE node_startup_context SET projection_entries_json = ? WHERE node_id = ?").run(JSON.stringify(materials.plan.entries), node.id);
    expect(read(node.id, to, []).args).toEqual([]);
  });

  it("reports an unsupported role declaration in the runtime-switch warnings", () => {
    writeFileSync(nodePath.join(agentDir, "agent.yaml"), AGENT_YAML
      .replace('version: "1.0.0"', 'version: "1.0.0"\nimports:\n  - ref: local:../lib')
      .replace("  skills:\n", "  runtime_resources:\n    - id: tools\n      runtime: '*'\n      type: mcp_servers\n      path: tools.json\n  skills:\n")
      .replace("      skills: [review]", "      skills: [review]\n      runtime_resources: [tools]"));
    const library = nodePath.join(agentDir, "..", "lib");
    mkdirSync(library, { recursive: true });
    writeFileSync(nodePath.join(library, "agent.yaml"), 'name: lib\nversion: "1.0.0"\nresources:\n  skills:\n    - id: review\n      path: skills/review\nprofiles: {}\n');
    const materials = plan(seat("codex"), "codex", "pi");
    expect(materials.warnings.join(" ")).toContain("role MCP declarations are not supported by pi; no role servers configured.");
    expect(materials.warnings.filter(warning => warning.includes("role MCP declarations"))).toHaveLength(1);
    expect(materials.plan.diagnostics.join(" ")).toContain("Collision in skills");
    expect(materials.warnings.join(" ")).not.toContain("Collision in skills");
    expect(materials.plan.entries.some(entry => entry.resourceType === "mcp_servers")).toBe(false);
  });

  it("the successor gets the target's own materials: its skills in its own seat storage, its pointer, no Codex catalog, and an identity naming the new runtime", () => {
    const materials = plan(seat("codex"), "codex", "claude-code");
    const target = seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "claude-code" }, home);
    const source = seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "codex" }, home);
    // The plan carries the skill from the agent's folder; the binding sends it to the Claude seat's own storage.
    expect(materials.plan.entries.find((entry) => entry.category === "skill"))
      .toMatchObject({ absolutePath: nodePath.join(agentDir, "skills", "review"), classification: "safe_projection" });
    expect(materials.bindingAdditions().seatSkillsRoot).toBe(target.skillsRoot);
    expect(target.skillsRoot).not.toBe(source.skillsRoot);
    const paths = materials.files.map((file) => file.absolutePath);
    expect(paths).toContain(seatSkillsPointerStartupFile().absolutePath);
    expect(paths).not.toContain(source.catalogPath);
    expect(materials.firstTurn).toMatch(/- runtime: claude-code/);
    expect(materials.firstTurn).not.toMatch(/- runtime: codex/);
    expect(materials.firstTurn).toMatch(/Read your queue first\./);
    expect(materials.firstTurn).toMatch(/The implementer's role/);
    // A switch doesn't run startup slash commands; the preview names them.
    expect(materials.notRun).toEqual(["/rename impl"]);
  });

  // #261 for a switch: OpenRig's own saved files are read from the running install, as launch and restore read them. A
  // seat saved by another install (an older version, or one under a home that moved) gets this install's files, and its
  // saved seat-skills pointer isn't delivered beside the current one.
  it("saved OpenRig files from another install are read from the running install", () => {
    const node = seat("codex");
    const old = "/old/lib/node_modules/@openrig/cli/daemon/assets";
    const saved = savedContext(node, "codex");
    saved.resolvedStartupFiles = saved.resolvedStartupFiles.map((file) => file.ownerRoot === seatSkillsPointerStartupFile().ownerRoot
      ? { ...file, absolutePath: nodePath.join(old, "guidance", "openrig-seat-skills.md"), ownerRoot: old } : file);
    saved.resolvedStartupFiles.push({ path: "CULTURE-default.md", absolutePath: nodePath.join(old, "guidance", "CULTURE-default.md"), ownerRoot: old,
      deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"] });
    const materials = planRuntimeSwitchMaterials({ db, node, rigName: "seat-rig", canonicalSession: "dev-impl@seat-rig", claudeSideload: true, runtime: "claude-code", explicit: {},
      saved, openrigHome: home, resolution: { homedir: tmp, skillsRoot: nodePath.join(tmp, "no-catalog") } });
    const paths = materials.files.map((file) => file.absolutePath);
    expect(paths.filter((path) => path.startsWith(old))).toEqual([]);
    expect(paths).toContain(nodePath.join(runningBuiltinAssetsRoot(), "guidance", "CULTURE-default.md"));
    expect(paths.filter((path) => path === seatSkillsPointerStartupFile().absolutePath)).toHaveLength(1);
  });

  it("to Codex, the successor reads the Codex seat's own skill catalog", () => {
    const materials = plan(seat("claude-code"), "claude-code", "codex");
    const target = seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "codex" }, home);
    expect(materials.files.map((file) => file.absolutePath)).toContain(target.catalogPath);
    expect(materials.bindingAdditions().seatSkillsRoot).toBe(target.skillsRoot);
  });

  it("the target's skills are checked against the target runtime's own seat storage, never the predecessor's", () => {
    const node = seat("codex");
    const edited = (root: string) => {
      mkdirSync(nodePath.join(root, "review"), { recursive: true });
      writeFileSync(nodePath.join(root, "review", "SKILL.md"), "---\nname: review\ndescription: Edited by hand.\n---\n");
    };
    const skillClass = () => plan(node, "codex", "claude-code").plan.entries.find((entry) => entry.category === "skill")?.classification;
    // An edited copy in the Codex predecessor's storage has nothing to do with the Claude successor.
    edited(seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "codex" }, home).skillsRoot);
    expect(skillClass()).toBe("safe_projection");
    // One in the Claude seat's own storage is a conflict the preview reports, not something overwritten silently.
    edited(seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "claude-code" }, home).skillsRoot);
    expect(skillClass()).toBe("hash_conflict");
  });

  // An app's skill copy in the target runtime's storage whose source moved or went: its owner is refreshed or cleared before the seat's
  // own skills, so the seat's reconcile never carries the missing copy forward and stops the switch.
  it.each([["no longer this seat's", false], ["still this seat's, moved", true]] as const)("an app copy whose source went (%s) doesn't stop a switch", async (_, assigned) => {
    const node = seat("codex"), studio = nodePath.join(tmp, "studio"), app = nodePath.join(studio, "extensions", "apps", "sketch");
    const skill = (dir: string) => {
      mkdirSync(nodePath.join(app, dir, "drawing-in-sketch"), { recursive: true });
      writeFileSync(nodePath.join(app, dir, "drawing-in-sketch", "SKILL.md"), "---\nname: drawing-in-sketch\ndescription: Use when drawing.\n---\n\nbody\n");
      writeFileSync(nodePath.join(app, "app.json"), JSON.stringify({ id: "sketch", version: "1", skills: [`${dir}/drawing-in-sketch`] }));
    };
    skill("skills");
    const target = seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "claude-code" }, home), location = seatSkillLocation(target, "claude-code");
    const base = resolveSkillLoadout({ catalogRoot: nodePath.join(tmp, "no-catalog"), topologySkills: [], projectSkills: [] });
    if (!base.ok) throw new Error("catalog");
    expect(reconcileAppOwner(base.loadout, "sketch", appSkillsOf(studio, "sketch")!.entries, "claude-code", node.cwd!, location).ok).toBe(true);
    rmSync(nodePath.join(app, "skills"), { recursive: true, force: true });
    rmSync(nodePath.join(target.skillsRoot, "drawing-in-sketch"), { recursive: true, force: true });
    if (assigned) { skill("skills-2"); new AppAgentStore(db).set("sketch", { rigId, logicalId: "dev.impl" }, "Rosa"); }
    const studioDir = process.env["OPENRIG_STUDIO_DIR"];
    process.env["OPENRIG_STUDIO_DIR"] = studio;
    try {
      await expect(plan(node, "codex", "claude-code").prepare({} as never, { project: async () => { throw new Error("stop here"); } } as never)).rejects.toThrow("stop here");
    } finally { if (studioDir === undefined) delete process.env["OPENRIG_STUDIO_DIR"]; else process.env["OPENRIG_STUDIO_DIR"] = studioDir; }
    const owners = JSON.parse(readFileSync(target.manifestPath, "utf8")).topologySelections;
    expect(owners["app:sketch"]).toEqual(assigned ? ["drawing-in-sketch"] : undefined);
    expect(existsSync(nodePath.join(target.skillsRoot, "drawing-in-sketch", "SKILL.md"))).toBe(assigned);
  });

  // The seat's own skills and an app's, on a switch to storage the seat hasn't used on this runtime yet (the app first, as at a launch).
  describe("the seat's own skills and its apps' on the target runtime", () => {
    const studioOf = () => nodePath.join(tmp, "studio");
    const app = (id: string, skill: string, words: string) => {
      const dir = nodePath.join(studioOf(), "extensions", "apps", id);
      mkdirSync(nodePath.join(dir, "skills", skill), { recursive: true });
      writeFileSync(nodePath.join(dir, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: ${words}\n---\n\nbody\n`);
      writeFileSync(nodePath.join(dir, "app.json"), JSON.stringify({ id, version: "1", skills: [`skills/${skill}`] }));
      return dir;
    };
    const prepare = async (node: Node) => {
      const studioDir = process.env["OPENRIG_STUDIO_DIR"];
      process.env["OPENRIG_STUDIO_DIR"] = studioOf();
      try {
        await expect(planRuntimeSwitchMaterials({ db, node, rigName: "seat-rig", canonicalSession: "dev-impl@seat-rig", claudeSideload: true, runtime: "claude-code", explicit: {},
          saved: savedContext(node, "codex"), openrigHome: home, resolution: { homedir: tmp, skillsRoot: nodePath.join(catalog, "skills") } }).prepare({} as never, { project: async () => { throw new Error("stop here"); } } as never)).rejects.toThrow("stop here");
      } finally { if (studioDir === undefined) delete process.env["OPENRIG_STUDIO_DIR"]; else process.env["OPENRIG_STUDIO_DIR"] = studioDir; }
    };
    const target = () => seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "claude-code" }, home);
    // A skill catalog (committed, as the catalog reads it) with one skill, guide, that the spec's profile selects beside its own review.
    let catalog = "";
    beforeEach(() => {
      catalog = nodePath.join(tmp, "catalog");
      mkdirSync(nodePath.join(catalog, "skills", "guide"), { recursive: true });
      writeFileSync(nodePath.join(catalog, "skills", "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem:\n  []\n");
      writeFileSync(nodePath.join(catalog, "skills", "guide", "SKILL.md"), "---\nname: guide\ndescription: The catalog's guide.\n---\n\nbody\n");
      const git = (...args: string[]) => execFileSync("git", ["-C", catalog, ...args], { encoding: "utf8" });
      git("init", "-q"); git("config", "user.email", "test@openrig.invalid"); git("config", "user.name", "OpenRig Test"); git("add", "."); git("commit", "-qm", "fixture");
      writeFileSync(nodePath.join(agentDir, "agent.yaml"), AGENT_YAML.replace("skills: [review]", "skills: [review, guide]"));
    });

    it("an app's skill named like one the seat's profile selects is skipped, even on fresh storage: the seat's stays, under the seat alone", async () => {
      const node = seat("codex");
      app("sketch", "guide", "The app's own guide.");
      new AppAgentStore(db).set("sketch", { rigId, logicalId: "dev.impl" }, "Rosa");
      await prepare(node);
      const owners = JSON.parse(readFileSync(target().manifestPath, "utf8")).topologySelections;
      expect(owners["app:sketch"]).toBeUndefined();
      expect(owners["dev-impl@seat-rig"]).toEqual(["guide"]);
      expect(readFileSync(nodePath.join(target().skillsRoot, "guide", "SKILL.md"), "utf8")).toContain("The catalog's guide.");
    });

    it("an app that failed on a seat copy whose source moved is given its skills once the seat's own reconcile repairs that copy", async () => {
      const node = seat("codex"), location = seatSkillLocation(target(), "claude-code");
      // The seat's guide, recorded in the target storage from a source that has since moved, its copy there gone.
      const old = app("old", "guide", "An older guide.");
      const base = resolveSkillLoadout({ catalogRoot: nodePath.join(tmp, "no-catalog"), topologySkills: [], projectSkills: [] });
      if (!base.ok) throw new Error("catalog");
      expect(reconcileSkillLoadout({ loadout: { ...base.loadout, entries: [...base.loadout.entries, ...appSkillsOf(studioOf(), "old")!.entries.map((e) => ({ ...e, selectedBy: ["topology" as const] }))] },
        runtime: "claude-code", cwd: node.cwd!, apply: true, topologyOwner: "dev-impl@seat-rig", location }).ok).toBe(true);
      rmSync(old, { recursive: true, force: true });
      rmSync(nodePath.join(target().skillsRoot, "guide"), { recursive: true, force: true });
      app("sketch", "drawing-in-sketch", "Use when drawing.");
      new AppAgentStore(db).set("sketch", { rigId, logicalId: "dev.impl" }, "Rosa");
      await prepare(node);
      const owners = JSON.parse(readFileSync(target().manifestPath, "utf8")).topologySelections;
      expect(owners["app:sketch"]).toEqual(["drawing-in-sketch"]);
      expect(existsSync(nodePath.join(target().skillsRoot, "drawing-in-sketch", "SKILL.md"))).toBe(true);
      expect(readFileSync(nodePath.join(target().skillsRoot, "guide", "SKILL.md"), "utf8")).toContain("The catalog's guide.");
    });
  });

  it("a spec that isn't where the seat's last launch read it is reported before anything stops", () => {
    rmSync(nodePath.join(agentDir, "agent.yaml"));
    expect(() => plan(seat("codex"), "codex", "claude-code")).toThrow(/agent spec \(impl\) wasn't found where its last launch read it/);
  });

  // #2341: each place looked, with what failed there, so a refusal on a long-lived seat can be read rather than guessed at.
  it.each([
    ["no agent.yaml", () => rmSync(nodePath.join(agentDir, "agent.yaml")), "(no agent.yaml)"],
    ["no such folder", () => rmSync(agentDir, { recursive: true, force: true }), "(no such folder)"],
    ["a spec with another name", () => writeFileSync(nodePath.join(agentDir, "agent.yaml"), AGENT_YAML.replace(/^name: impl$/m, "name: reviewer")),
      "(its agent.yaml is the spec reviewer)"],
    ["a spec that doesn't resolve", () => writeFileSync(nodePath.join(agentDir, "agent.yaml"), "name: [impl\n"), "(its agent.yaml didn't resolve: "],
  ] as const)("a refusal names the place it looked and what failed there: %s", (_label, change, why) => {
    change();
    let message = "";
    try { plan(seat("codex"), "codex", "claude-code"); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/agent spec \(impl\) wasn't found where its last launch read it\. Where it looked: /);
    expect(message).toContain(`${agentDir} ${why}`);
  });

  // A seat's `local:` ref names its spec by the rig root, which isn't recorded. The seat's saved startup context is the
  // only other witness, and it doesn't carry the owner root of every file — an agent with no startup files leaves none.
  // These read the `local:` ref itself: absolute remainders directly, relative ones against the rig root a launch found.
  describe("a `local:` agent_ref whose saved startup context has no owner root", () => {
    /** The seat's saved context, minus anything that would carry the agent folder from the spec's own files. */
    const contextless = (node: Node, from: SwitchRuntime): ParsedStartupContext => {
      const saved = savedContext(node, from);
      saved.resolvedStartupFiles = [];
      saved.plan.entries = [];
      return saved;
    };
    const planFrom = (node: Node, from: SwitchRuntime) =>
      planRuntimeSwitchMaterials({ db, node, rigName: "seat-rig", canonicalSession: "dev-impl@seat-rig", claudeSideload: true, runtime: "claude-code", explicit: {},
        saved: contextless(node, from), openrigHome: home, resolution: { homedir: tmp, skillsRoot: nodePath.join(tmp, "no-catalog") } });

    it("resolves an absolute remainder without a recorded rig root", () => {
      const node = seat("codex");
      node.agentRef = `local:${agentDir}`;
      expect(planFrom(node, "codex").resolvedSpec?.name).toBe("impl");
    });

    it("resolves a relative remainder against the rig.yaml a launch read it from", () => {
      // The rig root is the nearest ancestor carrying a rig.yaml; the seat's cwd sits below it.
      writeFileSync(nodePath.join(tmp, "rig", "rig.yaml"), "version: \"0.2\"\nname: seat-rig\npods: []\n");
      const node = seat("codex");
      node.cwd = nodePath.join(tmp, "rig", "project");
      mkdirSync(node.cwd, { recursive: true });
      expect(planFrom(node, "codex").resolvedSpec?.name).toBe("impl");
    });

    it("refuses a relative remainder that names no spec under the anchor, rather than searching elsewhere", () => {
      writeFileSync(nodePath.join(tmp, "rig", "rig.yaml"), "version: \"0.2\"\nname: seat-rig\npods: []\n");
      const node = seat("codex");
      node.cwd = nodePath.join(tmp, "rig", "project");
      mkdirSync(node.cwd, { recursive: true });
      node.agentRef = "local:agents/missing";
      expect(() => planFrom(node, "codex"))
        .toThrow(/agent spec \(impl\) wasn't found where its last launch read it/);
    });

    it("resolves against the root the rig recorded, not a project's own rig.yaml", () => {
      // The project carries its own rig.yaml with a same-named agents/impl: only the recorded root may decide.
      const project = nodePath.join(tmp, "project");
      mkdirSync(nodePath.join(project, "agents", "impl"), { recursive: true });
      writeFileSync(nodePath.join(project, "rig.yaml"), "version: \"0.2\"\nname: nested\npods: []\n");
      writeFileSync(nodePath.join(project, "agents", "impl", "agent.yaml"), "name: impl\nversion: \"1.0.0\"\nstartup:\n  files: []\n  actions: []\n");
      const node = seat("codex");
      node.cwd = project;
      const materials = planRuntimeSwitchMaterials({ db, node, rigName: "seat-rig", canonicalSession: "dev-impl@seat-rig", claudeSideload: true,
        runtime: "claude-code", explicit: {}, saved: contextless(node, "codex"), rigRoot: nodePath.join(tmp, "rig"),
        openrigHome: home, resolution: { homedir: tmp, skillsRoot: nodePath.join(tmp, "no-catalog") } });
      // The recorded root's spec wins; the project copy never stands in.
      expect(materials.resolvedSpec?.name).toBe("impl");
      expect(nodePath.isAbsolute(nodePath.join(tmp, "rig", "agents", "impl"))).toBe(true);
    });
  });

  // A community harness takes no startup files, so `send_text` material must not be queued into its handover. The
  // identity line still travels (it is what the seat needs); a seat's own role file does not.
  it("queues no send_text startup material for a community harness target", () => {
    const node = seat("codex");
    const saved = savedContext(node, "codex");
    const materials = planRuntimeSwitchMaterials({ db, node, rigName: "seat-rig", canonicalSession: "dev-impl@seat-rig", claudeSideload: true,
      runtime: "cursor", explicit: {}, saved, openrigHome: home,
      resolution: { homedir: tmp, skillsRoot: nodePath.join(tmp, "no-catalog") } });
    expect(materials.firstTurn).toContain("Identity:");
    expect(materials.firstTurn).not.toContain("The implementer's role");
    expect(materials.firstTurn).not.toContain("Read your queue first.");
  });

  // The saved startup context is what a launch actually read the spec from, so a `local:` ref must not add a second
  // candidate beside it: two roots that pass the same name check read as ambiguous and refuse a switch that used to work.
  it("a nested rig.yaml does not add a second candidate to a source the saved context already names", () => {
    // The seat's cwd carries its own rig.yaml, so the ref would resolve to a copy under project/agents/impl whose spec
    // name matches. The saved context names the real source; the copy must not be read as a second answer.
    const project = nodePath.join(tmp, "rig", "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(nodePath.join(project, "rig.yaml"), "version: \"0.2\"\nname: nested\npods: []\n");
    const nested = nodePath.join(project, "agents", "impl");
    mkdirSync(nested, { recursive: true });
    writeFileSync(nodePath.join(nested, "agent.yaml"), "name: impl\nversion: \"1.0.0\"\nstartup:\n  files: []\n  actions: []\n");
    const node = seat("codex");
    node.cwd = project;
    expect(plan(node, "codex", "claude-code").resolvedSpec?.name).toBe("impl");
  });

  // #2456: the switch's preparation writes the successor's guidance through the target adapter, as a start does. A block
  // OpenRig wrote is refreshed from its changed source, and one a person edited since is kept.
  describe("the preparation and a managed guidance block OpenRig wrote (#2456)", () => {
    const tmux = { sendText: vi.fn(async () => ({ ok: true })), sendKeys: vi.fn(async () => ({ ok: true })), hasSession: vi.fn(async () => true) };
    async function switchToClaude(edit: boolean): Promise<{ after: string; notes: string[] }> {
      const node = seat("codex");
      const culture = nodePath.join(agentDir, "culture.md");
      writeFileSync(culture, "Team culture, revised.\n");
      const saved = savedContext(node, "codex");
      saved.resolvedStartupFiles.push({ path: "culture.md", absolutePath: culture, ownerRoot: agentDir, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] });
      const materials = planRuntimeSwitchMaterials({ db, node, rigName: "seat-rig", canonicalSession: "dev-impl@seat-rig", claudeSideload: true, runtime: "claude-code",
        explicit: {}, saved, openrigHome: home, resolution: { homedir: tmp, skillsRoot: nodePath.join(tmp, "no-catalog") } });
      const project = nodePath.join(tmp, "project");
      const guidance = nodePath.join(project, "CLAUDE.md");
      // An earlier OpenRig write left the block and its record.
      writeFileSync(guidance, `# Project notes\n\n${managedBlockText("culture.md", "Team culture.\n")}\n`);
      managedBlockRecords(db).set(guidance, "culture.md", "Team culture.\n");
      if (edit) writeFileSync(guidance, readFileSync(guidance, "utf8").replace("Team culture.", "Team culture. My own note."));
      const fsOps = { readBytes: (p: string) => readFileSync(p), readFile: (p: string) => readFileSync(p, "utf8"), writeFile: (p: string, c: string) => writeFileSync(p, c),
        exists: (p: string) => existsSync(p), mkdirp: (p: string) => mkdirSync(p, { recursive: true }), copyFile: (a: string, b: string) => copyFileSync(a, b),
        listFiles: (dir: string) => (existsSync(dir) ? readdirSync(dir) : []), homedir: tmp };
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps, sleep: async () => {}, managedBlockRecords: managedBlockRecords(db) } as never);
      const notes = await materials.prepare({ cwd: project, tmuxSession: "dev-impl@seat-rig", ...materials.bindingAdditions() } as NodeBinding, adapter);
      return { after: readFileSync(guidance, "utf8"), notes };
    }

    it("control: a block OpenRig wrote is refreshed from its changed source", async () => {
      const { after, notes } = await switchToClaude(false);
      expect(after).toContain("Team culture, revised.");
      expect(notes.some((note) => note.startsWith("guidance_block_edited:")), JSON.stringify(notes)).toBe(false);
    });

    it("a block a person edited since OpenRig wrote it is kept", async () => {
      const { after, notes } = await switchToClaude(true);
      expect(after).toContain("Team culture. My own note.");
      expect(after).not.toContain("Team culture, revised.");
      // Round 2: the switch's notes name the kept block, so its result and the successor's first turn say so.
      expect(notes.some((note) => note.startsWith("guidance_block_edited:") && note.includes("culture.md")), JSON.stringify(notes)).toBe(true);
    });
  });
});
