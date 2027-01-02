import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describeBundleBehaviour } from "../src/domain/bundle-behaviour.js";
import { resolveAgentRef } from "../src/domain/agent-resolver.js";
import { resolveNodeConfig } from "../src/domain/profile-resolver.js";
import { planProjection } from "../src/domain/projection-planner.js";

const manifest = { schema_version: 2, rig_spec: "rig.yaml", integrity: { files: { "rig.yaml": "a".repeat(64) } } };
const generator = { openrigVersion: "0.6.6", commit: "1234567" };
function fixture(runtime = "claude-code") {
  return new Map<string, string>([
    ["rig.yaml", `name: demo\nversion: '1'\nmanaged_blocks: {claude-code: CLAUDE.local.md}\npermission_policy: builtin:yolo\nculture_file: CULTURE.md\npods:\n- id: build\n  members:\n  - id: worker\n    agent_ref: local:agents/worker\n    profile: default\n    runtime: ${runtime}\n    cwd: .\n`],
    ["agents/worker/agent.yaml", `name: worker\nversion: '1'\nprofiles:\n  default:\n    uses:\n      guidance: [role]\n      plugins: [core]\n      runtime_resources: [hooks]\nresources:\n  guidance:\n  - {id: role, path: role.md, target: AGENTS.md, merge: managed_block}\n  plugins:\n  - {id: core, source: {kind: local, path: 'openrig-home:plugins/core'}}\n  runtime_resources:\n  - {id: hooks, runtime: claude-code, type: hooks, path: hooks.json}\nstartup:\n  files:\n  - {path: brief.md, delivery_hint: send_text, required: true}\n`],
    ["agents/worker/role.md", "Use https://user:password@example.org/guide?token=secret#section"],
    ["agents/worker/brief.md", "Read the task."],
    ["agents/worker/hooks.json", '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node hooks/done.mjs"}]}]}}'],
    ["CULTURE.md", "# Culture"],
  ]);
}
const inspect = (files = fixture(), extra = {}) => describeBundleBehaviour({ files, manifest, generator, digestValid: true, filesVerified: true, ...extra });

function wrapperProjection(files: Map<string, string>, homedir = "/fixture/empty-home") {
  const store = Object.fromEntries([...files].map(([name, content]) => [`/pkg/${name}`, content]));
  const fsOps = { readFile: (path: string) => { if (!(path in store)) throw new Error(`Not found: ${path}`); return store[path]!; }, exists: (path: string) => path in store };
  const ref = resolveAgentRef("local:agents/mine", "/pkg", fsOps);
  if (!ref.ok) throw new Error(JSON.stringify(ref));
  const member = { id: "worker", agentRef: "local:agents/mine", profile: "default", runtime: "claude-code", cwd: "." };
  const pod = { id: "build", label: "Build", members: [member], edges: [] };
  const config = resolveNodeConfig({ baseSpec: ref.resolved, importedSpecs: ref.imports, collisions: ref.collisions,
    profileName: "default", member, pod, rig: { version: "0.2", name: "demo", pods: [pod], edges: [] }, homedir });
  if (!config.ok) throw new Error(config.errors.join("; "));
  const plan = planProjection({ config: config.config, collisions: ref.collisions, fsOps });
  if (!plan.ok) throw new Error(plan.errors.join("; "));
  return plan.plan.entries.filter(entry => entry.category === "skill" || entry.category === "subagent").map(entry => entry.category === "skill"
    ? `.claude/skills/${entry.effectiveId}` : `.claude/agents/${entry.fileName ?? path.basename(entry.absolutePath)}`).sort();
}

describe("wrapper preview agrees with preserved source destinations (#4352)", () => {
  const homes: string[] = [];
  afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

  it("reserves both selected discovered skill ids before naming the wrapper addition", () => {
    const home = mkdtempSync(path.join(tmpdir(), "preview-discovered-")); homes.push(home);
    for (const id of ["dynamic", "mine:dynamic"]) {
      const dir = path.join(home, ".claude", "skills", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: Fixture\n---\nFixture\n`);
    }
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
    files.set("agents/worker/agent.yaml", "name: worker\nversion: '1'\nprofiles:\n  default:\n    uses:\n      skills: [dynamic, 'mine:dynamic']\n");
    files.set("agents/mine/agent.yaml", "name: mine\nversion: '1'\nwraps:\n  ref: local:../worker\nresources:\n  skills:\n    - {id: dynamic, path: skills/dynamic}\nprofiles:\n  default:\n    adds:\n      uses:\n        skills: [dynamic]\n");
    files.set("agents/mine/skills/dynamic/SKILL.md", "Wrapper fixture");
    const launch = wrapperProjection(files, home);
    expect(launch).toEqual([".claude/skills/dynamic", ".claude/skills/mine:dynamic", ".claude/skills/mine:dynamic-2"]);
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.writes.filter(write => write.kind === "skills").map(write => write.path)).toEqual([".claude/skills/mine:dynamic-2"]);
    expect(view.toldFiles.filter(file => file.resolution === "host_at_launch").map(file => file.pathOrRef).sort()).toEqual(["dynamic", "mine:dynamic"]);
  });

  it("keeps every selected skill and subagent when both preferred names are occupied", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
    files.set("agents/worker/agent.yaml", `name: worker\nversion: "1"\nresources:\n  skills:\n    - {id: "worker:tdd", path: skills/a}\n    - {id: "mine:tdd", path: skills/b}\n    - {id: tdd, path: skills/c}\n  subagents:\n    - {id: rev, path: agents/rev.md}\n    - {id: other, path: agents/mine-rev.md}\nprofiles:\n  default:\n    uses:\n      skills: ["worker:tdd", "mine:tdd", tdd]\n      subagents: [rev, other]\n`);
    files.set("agents/mine/agent.yaml", `name: mine\nversion: "1"\nwraps:\n  ref: local:../worker\nresources:\n  skills:\n    - {id: tdd, path: skills/d}\n  subagents:\n    - {id: rev, path: other/rev.md}\nprofiles:\n  default:\n    adds:\n      uses:\n        skills: [tdd]\n        subagents: [rev]\n`);
    for (const file of ["agents/worker/skills/a/SKILL.md", "agents/worker/skills/b/SKILL.md", "agents/worker/skills/c/SKILL.md", "agents/mine/skills/d/SKILL.md", "agents/worker/agents/rev.md", "agents/worker/agents/mine-rev.md", "agents/mine/other/rev.md"]) files.set(file, file);
    const expected = [".claude/agents/rev.md", ".claude/agents/mine-rev.md", ".claude/agents/mine-rev-2.md", ".claude/skills/worker:tdd", ".claude/skills/mine:tdd", ".claude/skills/tdd", ".claude/skills/mine:tdd-2"].sort();
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(wrapperProjection(files)).toEqual(expected);
    expect(view.writes.filter(write => write.kind === "skills" || write.kind === "subagents").map(write => write.path).sort()).toEqual(expected);
    expect(view.unknownBeforeLaunch.filter(item => item.reason.includes("same file name"))).toEqual([]);
  });

  it("does not reserve a missing plugin id as a discovered skill id", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
    files.set("agents/worker/agent.yaml", "name: worker\nversion: '1'\nresources:\n  plugins:\n    - {id: x, source: {kind: local, path: plugins/base}}\nimports:\n  - ref: local:../stock\nprofiles:\n  default:\n    uses:\n      plugins: ['stock:x', 'mine:stock:x']\n");
    files.set("agents/stock/agent.yaml", "name: stock\nversion: '1'\nresources:\n  plugins:\n    - {id: x, source: {kind: local, path: plugins/base}}\nprofiles: {}\n");
    files.set("agents/mine/agent.yaml", "name: mine\nversion: '1'\nwraps:\n  ref: local:../worker\nresources:\n  plugins:\n    - {id: 'stock:x', source: {kind: local, path: plugins/own}}\nprofiles:\n  default:\n    adds:\n      uses:\n        plugins: ['stock:x']\n");
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.writes.filter(write => write.kind === "plugins").map(write => write.path).sort())
      .toEqual([".claude/plugins/mine:stock:x", ".claude/plugins/stock:x"]);
    expect(view.alsoRuns.find(file => file.pathOrRef === "mine:stock:x")?.resolution).toBe("unresolved");
  });

  it("does not reserve an ambiguous skill id as a not-found discovered id", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
    files.set("agents/worker/agent.yaml", "name: worker\nversion: '1'\nimports:\n  - ref: local:../stock\n  - ref: local:../ambiguous-a\n  - ref: local:../ambiguous-b\nprofiles:\n  default:\n    uses:\n      skills: ['stock:x', 'mine:stock:x']\n");
    files.set("agents/stock/agent.yaml", "name: stock\nversion: '1'\nresources:\n  skills:\n    - {id: x, path: skills/base}\nprofiles: {}\n");
    for (const name of ["ambiguous-a", "ambiguous-b"]) {
      files.set(`agents/${name}/agent.yaml`, "name: mine\nversion: '1'\nresources:\n  skills:\n    - {id: 'stock:x', path: skills/base}\nprofiles: {}\n");
      files.set(`agents/${name}/skills/base/SKILL.md`, name);
    }
    files.set("agents/mine/agent.yaml", "name: mine\nversion: '1'\nwraps:\n  ref: local:../worker\nresources:\n  skills:\n    - {id: 'stock:x', path: skills/own}\nprofiles:\n  default:\n    adds:\n      uses:\n        skills: ['stock:x']\n");
    files.set("agents/stock/skills/base/SKILL.md", "Stock");
    files.set("agents/mine/skills/own/SKILL.md", "Own");
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.writes.filter(write => write.kind === "skills").map(write => write.path).sort())
      .toEqual([".claude/skills/mine:stock:x", ".claude/skills/stock:x"]);
    expect(view.toldFiles.find(file => file.pathOrRef === "mine:stock:x")?.resolution).toBe("unresolved");
    expect(view.unknownBeforeLaunch.some(item => item.reason.includes("Ambiguous packaged resource selection"))).toBe(true);
  });

  it("deduplicates stock aliases by origin before deciding which id is occupied", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
    files.set("agents/worker/agent.yaml", "name: worker\nversion: '1'\nimports:\n  - ref: local:../shared\nprofiles:\n  default:\n    uses:\n      skills: [x, shared:x]\n");
    files.set("agents/shared/agent.yaml", "name: shared\nversion: '1'\nresources:\n  skills:\n    - {id: x, path: skills/x}\n");
    files.set("agents/mine/agent.yaml", "name: mine\nversion: '1'\nwraps:\n  ref: local:../worker\nresources:\n  skills:\n    - {id: x, path: skills/x}\nprofiles:\n  default:\n    adds:\n      uses:\n        skills: [x]\n");
    files.set("agents/shared/skills/x/SKILL.md", "Inherited");
    files.set("agents/mine/skills/x/SKILL.md", "Added");
    const expected = [".claude/skills/shared:x", ".claude/skills/x"];
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(wrapperProjection(files)).toEqual(expected);
    expect(view.writes.filter(write => write.kind === "skills").map(write => write.path).sort()).toEqual(expected);
  });

  it("keeps skill-name occupancy separate from subagent filenames", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
    files.set("agents/worker/agent.yaml", "name: worker\nversion: '1'\nresources:\n  skills:\n    - {id: mine, path: skills/mine}\n  subagents:\n    - {id: mine, path: agents/rev.md}\nprofiles:\n  default:\n    uses:\n      skills: [mine]\n      subagents: [mine]\n");
    files.set("agents/mine/agent.yaml", "name: mine\nversion: '1'\nwraps:\n  ref: local:../worker\nresources:\n  skills:\n    - {id: mine, path: skills/mine}\n  subagents:\n    - {id: mine, path: other/rev.md}\nprofiles:\n  default:\n    adds:\n      uses:\n        skills: [mine]\n        subagents: [mine]\n");
    for (const file of ["agents/worker/skills/mine/SKILL.md", "agents/mine/skills/mine/SKILL.md", "agents/worker/agents/rev.md", "agents/mine/other/rev.md"]) files.set(file, file);
    const expected = [".claude/agents/rev.md", ".claude/agents/mine.md", ".claude/skills/mine", ".claude/skills/worker:mine"].sort();
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(wrapperProjection(files)).toEqual(expected);
    expect(view.writes.filter(write => write.kind === "skills" || write.kind === "subagents").map(write => write.path).sort()).toEqual(expected);
  });
});

describe("archive-only bundle behaviour", () => {
  it("describes the selected team, explicit bypass, tells, writes and host references", () => {
    const view = inspect();
    expect(view.state).toBe("generated");
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.team).toMatchObject([{ seat: "build.worker", runtime: "claude-code", cwd: "." }]);
    expect(view.posture).toMatchObject([{ basis: "explicit", selection: expect.stringContaining("full_bypass"), nativeEffect: "unknown" }]);
    expect(view.toldFiles).toEqual(expect.arrayContaining([expect.objectContaining({ pathOrRef: "agents/worker/brief.md", delivery: "send_text" })]));
    expect(view.alsoRuns).toEqual(expect.arrayContaining([
      expect.objectContaining({ pathOrRef: "openrig-home:plugins/core", resolution: "host_at_launch" }),
      expect.objectContaining({ pathOrRef: "node hooks/done.mjs", kind: "hook_command" }),
    ]));
    expect(view.writes).toEqual(expect.arrayContaining([expect.objectContaining({ path: "CLAUDE.local.md", destinationBase: "seat_cwd" })]));
    expect(view.identity.assembler).toBeNull();
    expect(view.identity.generator).toEqual(generator);
  });

  it("reads a member whose spec wraps a stock spec through the stock spec: its startup and selections, then the wrapper's additions (#4314)", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
    files.set("agents/mine/agent.yaml", "name: mine\nversion: '1'\nwraps:\n  ref: local:../worker\nresources:\n  guidance:\n  - {id: extra, path: extra.md}\nprofiles:\n  default:\n    adds:\n      uses:\n        guidance: [extra, worker:role]\n");
    files.set("agents/mine/extra.md", "Extra guidance.");
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.team).toMatchObject([{ seat: "build.worker", agentRef: "local:agents/mine", runtime: "claude-code" }]);
    // The stock spec's own startup file and selections are still told and run ...
    expect(view.toldFiles).toEqual(expect.arrayContaining([expect.objectContaining({ pathOrRef: "agents/worker/brief.md", delivery: "send_text" })]));
    expect(view.alsoRuns).toEqual(expect.arrayContaining([expect.objectContaining({ pathOrRef: "node hooks/done.mjs", kind: "hook_command" })]));
    // ... the wrapper's own resource is added, and the stock guidance it names again is one resource.
    const told = view.toldFiles.map((f) => f.pathOrRef);
    expect(told).toContain("agents/mine/extra.md");
    expect(told.filter((path) => path === "agents/worker/role.md")).toHaveLength(1);
    // Nothing about the wrapper's own resource or the repeated guidance is unknown.
    expect(view.unknownBeforeLaunch.map((u) => u.subject).filter((subject) => /extra|role|worker:|mine/.test(subject))).toEqual([]);
  });

  it("lists two same-id skills of a stock spec and its wrapper under the names the resolver gives them, and writes two subagents of one file name to two files (#4314, #4352)", () => {
    const mine = (subagentFile: string) => {
      const files = fixture();
      files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
      files.set("agents/worker/agent.yaml", files.get("agents/worker/agent.yaml")!
        .replace("      guidance: [role]", "      guidance: [role]\n      skills: [tdd]\n      subagents: [rev]")
        .replace("resources:\n", "resources:\n  skills:\n  - {id: tdd, path: skills/tdd}\n  subagents:\n  - {id: rev, path: agents/rev.md}\n"));
      files.set("agents/mine/agent.yaml", `name: mine\nversion: '1'\nwraps:\n  ref: local:../worker\nresources:\n  skills:\n  - {id: tdd, path: skills/my-tdd}\n  subagents:\n  - {id: rev, path: ${subagentFile}}\nprofiles:\n  default:\n    adds:\n      uses:\n        skills: [tdd]\n        subagents: [rev]\n`);
      for (const file of ["agents/worker/skills/tdd/SKILL.md", "agents/mine/skills/my-tdd/SKILL.md", "agents/worker/agents/rev.md", "agents/mine/agents/mine-rev.md", "agents/mine/other/rev.md"]) files.set(file, "x");
      return inspect(files);
    };
    const kept = mine("agents/mine-rev.md");
    if (kept.state !== "generated") throw new Error(kept.reason);
    const skillWrites = kept.writes.filter((w) => w.path.includes("/skills/")).map((w) => w.path);
    expect(skillWrites).toEqual(expect.arrayContaining([".claude/skills/worker:tdd", ".claude/skills/tdd"]));
    expect(skillWrites).toHaveLength(2);
    expect(kept.writes.filter((w) => w.path.startsWith(".claude/agents/")).map((w) => w.path).sort()).toEqual([".claude/agents/mine-rev.md", ".claude/agents/rev.md"]);
    expect(kept.unknownBeforeLaunch.map((u) => u.subject)).not.toContain("rev");

    const shared = mine("other/rev.md");
    if (shared.state !== "generated") throw new Error(shared.reason);
    // The added one is written under the wrapper's name (its id is the other file's stem, so its own id would clash again).
    expect(shared.writes.filter((w) => w.path.startsWith(".claude/agents/")).map((w) => w.path).sort()).toEqual([".claude/agents/mine-rev.md", ".claude/agents/rev.md"]);
    expect(shared.unknownBeforeLaunch.map((u) => u.reason).join(" ")).not.toContain("same file name");
  });

  it("lists a wrapper skill whose name a stock skill found on disk at launch already holds under the wrapper's name (#4352)", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
    files.set("agents/worker/agent.yaml", files.get("agents/worker/agent.yaml")!.replace("      guidance: [role]", "      guidance: [role]\n      skills: [dynamic]"));
    files.set("agents/mine/agent.yaml", "name: mine\nversion: '1'\nwraps:\n  ref: local:../worker\nresources:\n  skills:\n  - {id: dynamic, path: skills/dynamic}\nprofiles:\n  default:\n    adds:\n      uses:\n        skills: [dynamic]\n");
    files.set("agents/mine/skills/dynamic/SKILL.md", "x");
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.writes.filter((w) => w.path.includes("/skills/")).map((w) => w.path)).toEqual([".claude/skills/mine:dynamic"]);
    expect(view.unknownBeforeLaunch.map((u) => u.reason).join(" ")).toContain("host catalog");
  });

  it("says the wrapped spec is unknown when the archive does not hold it, rather than showing nothing (#4314)", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
    files.set("agents/mine/agent.yaml", "name: mine\nversion: '1'\nwraps:\n  ref: local:../gone\nprofiles: {}\n");
    const view = inspect(files);
    expect(view.state).toBe("generated");
    if (view.state === "generated") expect(view.unknownBeforeLaunch.map((u) => u.reason).join(" ")).toContain("wrapped AgentSpec is not readable");
  });

  it("reports literal URL domains without credentials or inferred traffic", () => {
    const view = inspect();
    expect(view.state === "generated" && view.outsideAddresses).toEqual([
      { domain: "example.org", sourceRefs: [{ path: "agents/worker/role.md" }] },
    ]);
    expect(JSON.stringify(view)).not.toContain("password");
    expect(JSON.stringify(view)).not.toContain("token=secret");
  });

  it.each(["claude-code", "codex", "pi"])("uses this archive's %s selection", (runtime) => {
    const view = inspect(fixture(runtime));
    expect(view.state === "generated" && view.team[0]?.runtime).toBe(runtime);
    if (runtime === "pi") expect(view.state === "generated" && view.posture[0]?.selection).toContain("resource trust");
  });

  const policyCases: Array<[string, string | undefined, "off" | "on" | "default" | undefined]> = [];
  for (const runtime of ["claude-code", "codex", "pi"]) {
    for (const policy of [undefined, "builtin:yolo", "builtin:auto", "builtin:locked", "builtin:standard", "builtin:open", "config.md", "floor.md", "bypass.md", "auto.md"]) {
      const expected = policy === "builtin:yolo" || policy === "bypass.md" ? "off"
        : policy === "builtin:auto" || policy === "auto.md" ? (runtime === "codex" ? "on" : undefined)
        : runtime === "pi" ? undefined : policy === "floor.md" ? "on" : policy === undefined ? "default" : undefined;
      policyCases.push([runtime, policy, expected]);
    }
  }
  function policyFixture(runtime: string, policy?: string) {
    const files = fixture(runtime);
    files.set("rig.yaml", files.get("rig.yaml")!.replace("permission_policy: builtin:yolo\n", policy ? `permission_policy: ${policy}\n` : ""));
    const frontmatter = "policy_schema_version: 1\nname: custom\nsource: custom\ndescription: Declared policy.\n";
    files.set("config.md", `---\n${frontmatter}surface: config\ndefault_posture: ask\nallow: []\nask: []\ndeny: []\ndestructive_class: []\n---\n`);
    files.set("floor.md", `---\n${frontmatter}surface: flag\nlaunch_posture: floor\n---\n`);
    files.set("bypass.md", `---\n${frontmatter}surface: flag\nlaunch_posture: full_bypass\n---\n`);
    files.set("auto.md", `---\n${frontmatter}surface: flag\nlaunch_posture: auto\n---\n`);
    return files;
  }

  it.each(policyCases)("keeps permission-prompt declarations truthful for %s with %s", (runtime, policy, expected) => {
    const view = inspect(policyFixture(runtime, policy));
    expect(view.state).toBe("generated");
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.posture[0]?.permissionPrompts).toBe(expected);
    if (expected === undefined) expect(view.posture[0]).not.toHaveProperty("permissionPrompts");
    if (policy) expect(view.posture[0]?.selection).toContain(policy);
    if (runtime === "claude-code" && (policy === "builtin:auto" || policy === "auto.md")) {
      expect(view.posture[0]?.selection).toContain("auto mode");
    }
    const bypass = policy === "builtin:yolo" || policy === "bypass.md";
    expect(view.posture[0]?.nonInterruptive).toBe(bypass && runtime !== "pi" ? "available" : undefined);
    expect(view.posture[0]?.firstRunWarnings).toEqual(bypass && runtime === "claude-code" ? { claudeBypass: "harness_asks_once" } : undefined);
    expect(view.posture[0]?.nativeEffect).toBe("unknown");
  });

  it.each([undefined, "floor.md", "config.md", "builtin:yolo", "builtin:auto", "auto.md"])("does not infer prompts from a host Codex profile with %s", policy => {
    const files = policyFixture("codex", policy);
    files.set("rig.yaml", files.get("rig.yaml")!.replace("    runtime: codex\n", "    runtime: codex\n    codex_config_profile: host-profile\n"));
    const view = inspect(files);
    expect(view.state).toBe("generated");
    if (view.state !== "generated") throw new Error(view.reason);
    if (policy === "builtin:yolo") expect(view.posture[0]?.permissionPrompts).toBe("off");
    else expect(view.posture[0]).not.toHaveProperty("permissionPrompts");
    expect(view.posture[0]?.nativeEffect).toBe("unknown");
  });

  it("distinguishes unsupported legacy archives from an empty team", () => {
    const view = inspect(new Map(), { manifest: { schema_version: 1 } });
    expect(view).toMatchObject({ state: "not_generated", reason: expect.stringContaining("schema-1"), localInspectCommand: expect.stringContaining("rig bundle inspect") });
    expect(view).not.toHaveProperty("team");
  });

  it("shows a Claude member's own agent, prompt file and plugin folder before install; a source it doesn't hold is unknown (OPR.0.7.0.9)", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("    profile: default\n", "    profile: default\n    agent_file: claude/reviewer.md\n"
      + "    append_system_prompt_file: claude/house.md\n    plugin_dirs: [claude/plugins/review, claude/plugins/absent, 'claude/plugins/my review/.']\n"));
    files.set("claude/reviewer.md", "---\nname: code-reviewer\n---\nReview.\n");
    files.set("claude/house.md", "House rules.\n");
    files.set("claude/plugins/review/skills/check/SKILL.md", "---\nname: check\n---\nCheck.\n");
    files.set("claude/plugins/review/hooks/hooks.json", '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node review-stop.mjs"}]}]}}');
    files.set("claude/plugins/my review/notes.md", "Notes.\n");
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.toldFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ seat: "build.worker", kind: "launch_agent", pathOrRef: "claude/reviewer.md", resolution: "archive" }),
      expect.objectContaining({ seat: "build.worker", kind: "launch_system_prompt", pathOrRef: "claude/house.md", resolution: "archive" }),
      expect.objectContaining({ seat: "build.worker", kind: "launch_plugin_dir", pathOrRef: "claude/plugins/review", resolution: "archive" }),
    ]));
    expect(view.writes.filter((w) => w.destinationBase === "openrig_seat_storage").map((w) => w.path))
      .toEqual(["plugin/agents/code-reviewer.md", "additions/system-prompt.md", "additions/plugins/review", "additions/plugins/absent", "additions/plugins/my_review"]);
    expect(view.alsoRuns).toEqual(expect.arrayContaining([expect.objectContaining({ seat: "build.worker", kind: "hook_command", pathOrRef: "node review-stop.mjs" })]));
    expect(view.unknownBeforeLaunch).toEqual(expect.arrayContaining([expect.objectContaining({ subject: "claude/plugins/absent", seat: "build.worker" })]));
  });

  it("names a Claude member's plugin channels as needs before install, and writes nothing for them (#2044)", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")!.replace("    profile: default\n", "    profile: default\n"
      + "    plugin_channels: [plugin:example-channel@example, plugin:second@example]\n"));
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.needs.filter((need) => need.kind === "claude_plugin_channel")).toEqual(["plugin:example-channel@example", "plugin:second@example"].map((entry, i) => ({
      seat: "build.worker", kind: "claude_plugin_channel", status: "not_checked",
      name: `Claude plugin channel ${entry} (--channels): its plugin installed, and the channel admitted by Claude's channel policy`,
      sourceRefs: [{ path: "rig.yaml", field: `pods.build.members.worker.plugin_channels[${i}]` }] })));
    expect(view.writes.filter((w) => w.destinationBase === "openrig_seat_storage")).toEqual([]);
  });

  it("never reads host paths and keeps missing selected files explicit", () => {
    const files = fixture();
    files.set("agents/worker/agent.yaml", files.get("agents/worker/agent.yaml")!.replace("path: brief.md", "path: /private/host-context.md"));
    const get = files.get.bind(files);
    files.get = (path) => { if (path.startsWith("/") || path.startsWith("../")) throw new Error("outside archive read"); return get(path); };
    const view = inspect(files);
    expect(view.state).toBe("generated");
    expect(view.state === "generated" && view.toldFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ pathOrRef: "/private/host-context.md", resolution: "host_at_launch" }),
    ]));
  });

  it("uses declared imports without selecting unrelated resources", () => {
    const files = fixture();
    files.set("agents/worker/agent.yaml", files.get("agents/worker/agent.yaml")!.replace("name: worker", "imports: [{ref: 'local:../shared'}]\nname: worker").replace("guidance: [role]", "guidance: [shared:other]"));
    files.set("agents/shared/agent.yaml", "name: shared\nversion: '1'\nresources:\n  guidance:\n  - {id: other, path: other.md, target: AGENTS.md, merge: managed_block}\nprofiles: {default: {uses: {}}}\n");
    files.set("agents/shared/other.md", "Selected import.");
    const view = inspect(files);
    expect(view.state === "generated" && view.toldFiles).toEqual(expect.arrayContaining([expect.objectContaining({ pathOrRef: "agents/shared/other.md" })]));
    expect(view.state === "generated" && view.toldFiles.some(f => f.pathOrRef === "agents/worker/role.md")).toBe(false);
  });

  it("describes bundled packs as conditional configured-library additions before v2 launch", () => {
    const view = inspect(fixture(), { manifest: { ...manifest, context_packs: ["context-packs/world/manifest.yaml"] } });
    expect(view.state === "generated" && view.writes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "context_packs", destinationBase: "context.root", path: "world", phase: "before_launch" }),
    ]));
  });

  it("distinguishes host Codex config merges from seat-local extension files", () => {
    const files = fixture("codex");
    files.set("agents/worker/agent.yaml", files.get("agents/worker/agent.yaml")!.replace("runtime: claude-code, type: hooks", "runtime: codex, type: codex_config_fragment"));
    const view = inspect(files);
    expect(view.state === "generated" && view.writes).toEqual(expect.arrayContaining([
      expect.objectContaining({ destinationBase: "codex_home", path: "config.toml", operation: "merge managed configuration fragment" }),
    ]));
    expect(view.state === "generated" && view.writes.some(w => w.path.includes("extensions/hooks"))).toBe(false);
  });

  it.each(["claude-code", "codex"].flatMap(runtime => [runtime, "*"].map(declared => ({ runtime, declared }))))(
    "lists launch-only MCP commands without invented writes: $runtime / $declared", ({ runtime, declared }) => {
      const files = fixture(runtime);
      files.set("agents/worker/agent.yaml", files.get("agents/worker/agent.yaml")!
        .replace("runtime: claude-code, type: hooks", `runtime: '${declared}', type: mcp_servers`));
      files.set("agents/worker/hooks.json", JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "fixture-docs-mcp", args: ["--read-only"] } } }));
      const view = inspect(files);
      if (view.state !== "generated") throw new Error(view.reason);
      expect(view.alsoRuns).toContainEqual(expect.objectContaining({ seat: "build.worker", kind: "runtimeResources",
        pathOrRef: "agents/worker/hooks.json", resolution: "archive" }));
      expect(view.alsoRuns).toContainEqual(expect.objectContaining({ seat: "build.worker", kind: "hook_command", pathOrRef: "fixture-docs-mcp",
        sourceRefs: [{ path: "agents/worker/hooks.json", field: "mcpServers.docs.command" }] }));
      expect(view.writes.filter(write => write.kind === "runtimeResources")).toEqual([]);
    });

  it.each(["claude-code", "codex"])("keeps wildcard filtering strict for other runtime resources: %s", runtime => {
    const files = fixture(runtime);
    files.set("agents/worker/agent.yaml", files.get("agents/worker/agent.yaml")!.replace("runtime: claude-code, type: hooks", "runtime: '*', type: hooks"));
    const view = inspect(files);
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.alsoRuns.some(file => file.pathOrRef === "agents/worker/hooks.json" || file.pathOrRef === "node hooks/done.mjs")).toBe(false);
    expect(view.writes.filter(write => write.kind === "runtimeResources")).toEqual([]);
  });

  it("names config.toml as where declared Codex tool hooks go (#5208)", () => {
    const files = fixture("codex");
    files.set("agents/worker/agent.yaml", files.get("agents/worker/agent.yaml")!.replace("runtime: claude-code, type: hooks", "runtime: codex, type: codex_tool_hooks"));
    const view = inspect(files);
    expect(view.state === "generated" && view.writes).toEqual(expect.arrayContaining([
      expect.objectContaining({ destinationBase: "codex_home", path: "config.toml", operation: "add declared PreToolUse and PostToolUse hooks" }),
    ]));
    expect(view.state === "generated" && view.writes.some(w => w.path.includes("extensions/hooks"))).toBe(false);
  });

  it("lists service commands and version requirements without probing either", () => {
    const files = fixture();
    files.set("rig.yaml", files.get("rig.yaml")! + "services:\n  kind: compose\n  compose_file: compose.yaml\n  checkpoints:\n  - id: db\n    export_command: ./export-db.sh\n");
    files.set("compose.yaml", "services: {}\n");
    const view = inspect(files, { manifest: { ...manifest, compatibility: { min_cli_version: "0.6.6" } } });
    expect(view.state === "generated" && view.alsoRuns).toEqual(expect.arrayContaining([
      expect.objectContaining({ pathOrRef: "compose.yaml", resolution: "archive" }),
      expect.objectContaining({ pathOrRef: "./export-db.sh", trigger: "export_command" }),
    ]));
    expect(view.state === "generated" && view.needs).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "OpenRig CLI", versionConstraint: ">=0.6.6", status: "not_checked" }),
    ]));
  });

  it("does not invent a runtime when an external AgentSpec supplies its defaults", () => {
    const files = new Map([["rig.yaml", "name: demo\nversion: '1'\npods:\n- id: team\n  members:\n  - {id: worker, agent_ref: 'catalog:unavailable', profile: default, cwd: .}\n"]]);
    expect(inspect(files).state).toBe("not_generated");
    files.set("rig.yaml", files.get("rig.yaml")!.replace("catalog:unavailable", "builtin:terminal"));
    const terminal = inspect(files);
    expect(terminal.state === "generated" && terminal.team[0]?.runtime).toBe("terminal");
  });

  it("names both project content and catalog writes without reading configured host roots", () => {
    const view = inspect(fixture(), { manifest: { ...manifest, project: { id: "example", path: "project" } } });
    expect(view.state === "generated" && view.writes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "project_files", destinationBase: "workspace.projects_root", path: "example" }),
      expect.objectContaining({ kind: "project_registration", destinationBase: "workspace.catalog_path" }),
    ]));
  });

  it("is deterministic and does not borrow a configuration's identity from another view", () => {
    expect(inspect()).toEqual(inspect());
    const view = inspect();
    expect(view.identity.source).toBeNull();
    expect(view.identity.configurationId).toBeNull();
  });
});


it.each([true, false])("reports authored non-interruptive default %s separately from availability", declared => {
  for (const runtime of ["claude-code", "codex", "pi"]) {
    const files = fixture(runtime);
    files.set("rig.yaml", files.get("rig.yaml")! + `\nnon_interruptive: ${declared}\n`);
    const view = inspect(files);
    expect(view.state).toBe("generated");
    if (view.state !== "generated") throw new Error(view.reason);
    expect(view.posture[0]?.nonInterruptiveDefault).toBe(runtime === "pi" ? undefined : declared);
    expect(view.posture[0]?.permissionPrompts).toBe("off");
    expect(view.posture[0]?.nativeEffect).toBe("unknown");
    expect(view.posture[0]?.firstRunWarnings).toEqual(runtime === "claude-code" && !declared ? { claudeBypass: "harness_asks_once" } : undefined);
  }
});

it("writes a subagent the stock profile selects by qualified name and a wrapper subagent of the same file name to two files (#4352)", () => {
  const files = fixture();
  files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
  files.set("agents/worker/agent.yaml", files.get("agents/worker/agent.yaml")!
    .replace("profiles:\n", "imports:\n  - ref: local:../shared\nprofiles:\n")
    .replace("      guidance: [role]", "      guidance: [role]\n      subagents: [shared:rev]"));
  files.set("agents/shared/agent.yaml", "name: shared\nversion: '1'\nresources:\n  subagents:\n  - {id: rev, path: agents/rev.md}\n");
  files.set("agents/mine/agent.yaml", "name: mine\nversion: '1'\nwraps:\n  ref: local:../worker\nresources:\n  subagents:\n  - {id: rev, path: other/rev.md}\nprofiles:\n  default:\n    adds:\n      uses:\n        subagents: [rev]\n");
  files.set("agents/shared/agents/rev.md", "Inherited");
  files.set("agents/mine/other/rev.md", "Added");
  const view = inspect(files);
  if (view.state !== "generated") throw new Error(view.reason);
  expect({
    writes: view.writes.filter(entry => entry.path.startsWith(".claude/agents/"))
      .map(entry => [entry.path, entry.sourceRefs[0]?.path]).sort(),
    conflict: view.unknownBeforeLaunch.some(entry => entry.reason.includes("same file name")),
  }).toEqual({ writes: [[".claude/agents/mine-rev.md", "agents/mine/agent.yaml"], [".claude/agents/rev.md", "agents/shared/agent.yaml"]], conflict: false });
});

it("writes two wrapper-only subagents of one file name to two files (#4352)", () => {
  const files = fixture();
  files.set("rig.yaml", files.get("rig.yaml")!.replace("local:agents/worker", "local:agents/mine"));
  files.set("agents/mine/agent.yaml", `name: mine
version: "1"
wraps:
  ref: local:../worker
resources:
  subagents:
    - { id: first, path: one/rev.md }
    - { id: second, path: two/rev.md }
profiles:
  default:
    adds:
      uses:
        subagents: [first, second]
`);
  files.set("agents/mine/one/rev.md", "First");
  files.set("agents/mine/two/rev.md", "Second");
  const view = inspect(files);
  if (view.state !== "generated") throw new Error(view.reason);
  expect({
    writes: view.writes.filter(entry => entry.path.startsWith(".claude/agents/")).map(entry => entry.path).sort(),
    conflict: view.unknownBeforeLaunch.some(entry => entry.reason.includes("same file name")),
  }).toEqual({ writes: [".claude/agents/rev.md", ".claude/agents/second.md"], conflict: false });

  // The same files through the resolver and planner a launch uses: each destination holds the same subagent as the preview says.
  const store: Record<string, string> = Object.fromEntries([...files].map(([name, text]) => [`/pkg/${name}`, text]));
  const fsOps = { readFile: (path: string) => { if (path in store) return store[path]!; throw new Error(`Not found: ${path}`); }, exists: (path: string) => path in store };
  const resolvedRef = resolveAgentRef("local:agents/mine", "/pkg", fsOps);
  if (!resolvedRef.ok) throw new Error(JSON.stringify(resolvedRef));
  const member = { id: "worker", agentRef: "local:agents/mine", profile: "default", runtime: "claude-code", cwd: "." };
  const pod = { id: "build", label: "Build", members: [member], edges: [] };
  const resolvedConfig = resolveNodeConfig({ baseSpec: resolvedRef.resolved, importedSpecs: resolvedRef.imports, collisions: resolvedRef.collisions, profileName: "default", member, pod,
    rig: { version: "0.2", name: "demo", pods: [pod], edges: [] }, homedir: "/home/nobody" });
  if (!resolvedConfig.ok) throw new Error(resolvedConfig.errors.join("; "));
  const planned = planProjection({ config: resolvedConfig.config, collisions: resolvedRef.collisions, fsOps });
  if (!planned.ok) throw new Error(planned.errors.join("; "));
  const launch = planned.plan.entries.filter(entry => entry.category === "subagent")
    .map(entry => [`.claude/agents/${entry.fileName ?? path.basename(entry.absolutePath)}`, `resources.subagents.${entry.effectiveId}`] as const).sort();
  const preview = view.writes.filter(entry => entry.path.startsWith(".claude/agents/"))
    .map(entry => [entry.path, entry.sourceRefs[0]?.field] as const).sort();
  // First claims rev.md, second moves to second.md: in the preview and at launch alike.
  expect(launch).toEqual([[".claude/agents/rev.md", "resources.subagents.first"], [".claude/agents/second.md", "resources.subagents.second"]]);
  expect(preview).toEqual(launch);
});
