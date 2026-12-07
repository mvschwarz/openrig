import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentRef, specStartupRoot, type AgentResolverFsOps } from "../src/domain/agent-resolver.js";
import { resolveNodeConfig, type ResolutionContext } from "../src/domain/profile-resolver.js";
import { parseAgentSpec, validateAgentSpec, normalizeAgentSpec } from "../src/domain/agent-manifest.js";
import type { RigSpec, RigSpecPod, RigSpecPodMember } from "../src/domain/types.js";
import { planProjection } from "../src/domain/projection-planner.js";
import { resolveDesiredClaudeActivityHooks } from "../src/domain/desired-claude-activity-hooks.js";

// #4314: a wrapper spec (`wraps:`) extends one stock agent spec with its own resources and profile additions.

function mockFs(files: Record<string, string>): AgentResolverFsOps {
  return {
    readFile: (path) => { if (path in files) return files[path]!; throw new Error(`File not found: ${path}`); },
    exists: (path) => path in files,
  };
}

const SHARED = `name: shared
version: "1.0"
resources:
  skills:
    - { id: review, path: skills/review }
    - { id: tdd, path: skills/shared-tdd }
  guidance:
    - { id: norms, path: guidance/norms.md }
profiles: {}
`;

const STOCK = `name: implementer
version: "1.0"
imports:
  - ref: path:/stock/shared
defaults:
  runtime: claude-code
  model: opus
startup:
  files:
    - { path: startup/stock.md, delivery_hint: auto, required: true, applies_on: [fresh_start, restore] }
resources:
  skills:
    - { id: tdd, path: skills/tdd }
    - { id: debug, path: skills/debug }
  guidance:
    - { id: role, path: guidance/role.md }
profiles:
  default:
    startup:
      files:
        - { path: startup/default-profile.md, delivery_hint: auto, required: true, applies_on: [fresh_start] }
    uses:
      skills: [tdd, shared:review]
      guidance: [role, shared:norms]
  reviewer:
    uses:
      skills: [debug]
`;

const WRAPPER = `name: local-builder
version: "1.0"
wraps:
  ref: path:/stock/implementer
resources:
  skills:
    - { id: unslop, path: skills/unslop }
  runtime_resources:
    - { id: seat-hook, runtime: claude-code, type: claude_settings_fragment, path: hooks/seat.json }
profiles:
  default:
    adds:
      uses:
        skills: [unslop]
        runtime_resources: [seat-hook]
`;

const FILES = {
  "/stock/shared/agent.yaml": SHARED,
  "/stock/implementer/agent.yaml": STOCK,
  "/mine/local-builder/agent.yaml": WRAPPER,
};

function resolve(files: Record<string, string> = FILES, ref = "path:/mine/local-builder") {
  const result = resolveAgentRef(ref, "/mine", mockFs(files));
  if (!result.ok) throw new Error(`resolve failed: ${JSON.stringify(result)}`);
  return result;
}

function ctxFor(result: ReturnType<typeof resolve>, profileName = "default", runtime = "claude-code"): ResolutionContext {
  const member: RigSpecPodMember = { id: "impl", agentRef: "path:/mine/local-builder", profile: profileName, runtime, cwd: "." };
  const pod: RigSpecPod = { id: "dev", label: "Dev", members: [member], edges: [] };
  const rig: RigSpec = { version: "0.2", name: "r", pods: [pod], edges: [] };
  return {
    baseSpec: result.resolved, importedSpecs: result.imports, collisions: result.collisions, profileName, member, pod, rig,
    homedir: mkdtempSync(join(tmpdir(), "wrap-home-")),
  };
}

function select(files: Record<string, string> = FILES, profileName = "default") {
  const resolved = resolveNodeConfig(ctxFor(resolve(files), profileName));
  if (!resolved.ok) throw new Error(`select failed: ${resolved.errors.join("; ")}`);
  return resolved.config;
}

const ids = (list: Array<{ effectiveId: string }>) => list.map((r) => r.effectiveId);

// A stock skill that is not declared in any spec but found in the runtime's user skill folder (discovery).
describe("wraps: a discovered stock skill keeps its source (#4314)", () => {
  const STOCK_DISCOVERED = `name: discoverer
version: "1.0"
profiles:
  default:
    uses:
      skills: [dynamic]
`;
  const wrapperOver = (declares: boolean, selects: boolean) => `name: local-builder
version: "1.0"
wraps:
  ref: path:/stock/discoverer
resources:
  skills:
    - { id: extra, path: skills/extra }${declares ? "\n    - { id: dynamic, path: skills/dynamic }" : ""}
profiles:
  default:
    adds:
      uses:
        skills: [extra${selects ? ", dynamic" : ""}]
`;
  const filesFor = (declares: boolean, selects: boolean) => ({
    "/stock/discoverer/agent.yaml": STOCK_DISCOVERED,
    "/mine/local-builder/agent.yaml": wrapperOver(declares, selects),
  });
  // Where each runtime's discovery looks in the user's home (skill-discovery.listScanRoots).
  const userFolder = { "claude-code": ".claude", codex: ".agents" } as const;

  function homeWithSkill(runtime: keyof typeof userFolder): string {
    const home = mkdtempSync(join(tmpdir(), "wrap-disc-"));
    const dir = join(home, userFolder[runtime], "skills", "dynamic");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: dynamic\ndescription: Discovered skill\n---\nBody\n");
    return home;
  }
  function run(runtime: keyof typeof userFolder, home: string, files: Record<string, string>) {
    return resolveNodeConfig({ ...ctxFor(resolve(files), "default", runtime), homedir: home });
  }

  it.each(["claude-code", "codex"] as const)("%s: the stock spec alone resolves its discovered skill (control)", (runtime) => {
    const home = homeWithSkill(runtime);
    const result = resolveNodeConfig({ ...ctxFor(resolve({ "/stock/discoverer/agent.yaml": STOCK_DISCOVERED }, "path:/stock/discoverer"), "default", runtime), homedir: home });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const dynamic = result.config.selectedResources.skills.find((s) => s.effectiveId === "dynamic")!;
    expect(dynamic.sourceSpec).toBe("discovered");
    expect(dynamic.sourcePath).toBe(join(home, userFolder[runtime], "skills", "dynamic"));
  });

  it.each(["claude-code", "codex"] as const)("%s: a wrapper that declares but does not select the same name still resolves the discovered skill from its own source", (runtime) => {
    const home = homeWithSkill(runtime);
    const result = run(runtime, home, filesFor(true, false));
    expect(result.ok, result.ok ? "" : result.errors.join("; ")).toBe(true);
    if (!result.ok) return;
    const skills = result.config.selectedResources.skills;
    expect(ids(skills)).toEqual(["dynamic", "extra"]);
    const dynamic = skills.find((s) => s.effectiveId === "dynamic")!;
    expect(dynamic.sourceSpec).toBe("discovered");
    expect(dynamic.sourcePath).toBe(join(home, userFolder[runtime], "skills", "dynamic"));
    // The wrapper's own `dynamic` was never selected.
    expect(skills.some((s) => s.sourceSpec === "local-builder" && s.effectiveId === "dynamic")).toBe(false);
  });

  it.each(["claude-code", "codex"] as const)("%s: control, the wrapper without a same-name declaration is unchanged", (runtime) => {
    const home = homeWithSkill(runtime);
    const result = run(runtime, home, filesFor(false, false));
    expect(result.ok).toBe(true);
    if (result.ok) expect(ids(result.config.selectedResources.skills)).toEqual(["dynamic", "extra"]);
  });

  it.each(["claude-code", "codex"] as const)("%s: when the wrapper really selects its own same-name skill, both stay: the discovered one keeps its name and the wrapper's takes the wrapper's (#4352)", (runtime) => {
    const home = homeWithSkill(runtime);
    const result = run(runtime, home, filesFor(true, true));
    expect(result.ok, result.ok ? "" : result.errors.join("; ")).toBe(true);
    if (!result.ok) return;
    const skills = result.config.selectedResources.skills;
    expect(skills.filter((s) => s.sourceSpec === "discovered").map((s) => s.effectiveId)).toEqual(["dynamic"]);
    expect(skills.filter((s) => s.sourceSpec === "local-builder").map((s) => s.effectiveId)).toContain("local-builder:dynamic");
  });
});

describe("wraps: parse and validate", () => {
  const parse = (yaml: string) => validateAgentSpec(parseAgentSpec(yaml));

  it("accepts one base with an optional exact version and profile additions", () => {
    expect(parse(WRAPPER).valid).toBe(true);
    expect(parse(WRAPPER.replace("ref: path:/stock/implementer", 'ref: path:/stock/implementer\n  version: "1.0"')).valid).toBe(true);
    const spec = normalizeAgentSpec(parseAgentSpec(WRAPPER));
    expect(spec.wraps).toEqual({ ref: "path:/stock/implementer" });
    expect(spec.profiles["default"]!.adds).toEqual({ skills: ["unslop"], guidance: [], subagents: [], plugins: [], runtimeResources: ["seat-hook"] });
  });

  it("refuses what would replace the stock declaration: a startup layer, defaults, and profile fields other than adds", () => {
    const withExtra = (extra: string) => parse(WRAPPER.replace("profiles:", `${extra}\nprofiles:`));
    expect(withExtra("startup:\n  files: []").errors.join(" ")).toContain("no startup layer");
    expect(withExtra("defaults:\n  model: haiku").errors.join(" ")).toContain("keeps its base's defaults");
    const profileFields = parse(WRAPPER.replace("    adds:", "    startup:\n      files: []\n    preferences:\n      model: haiku\n    uses:\n      skills: [x]\n    adds:"));
    expect(profileFields.errors.join(" ")).toContain("profiles.default.startup");
    expect(profileFields.errors.join(" ")).toContain("profiles.default.preferences");
    expect(profileFields.errors.join(" ")).toContain("profiles.default.uses");
  });

  it("refuses a bad base ref, a version range, an unknown key, and a second base", () => {
    expect(parse(WRAPPER.replace("path:/stock/implementer", "https://x")).errors.join(" ")).toContain("wraps.ref");
    expect(parse(WRAPPER.replace("ref: path:/stock/implementer", 'ref: path:/stock/implementer\n  version: "^1.0"')).errors.join(" ")).toContain("wraps.version");
    expect(parse(WRAPPER.replace("ref: path:/stock/implementer", "ref: path:/stock/implementer\n  extra: 1")).errors.join(" ")).toContain("wraps.extra");
    expect(parse(WRAPPER.replace("wraps:\n  ref: path:/stock/implementer", "wraps:\n  - ref: path:/stock/implementer")).errors.join(" ")).toContain("wraps: must be an object");
  });

  it("warns about a wrapper's adds.uses the way it does for an ordinary profile's uses, and a clean wrapper warns of nothing", () => {
    expect(parse(WRAPPER).advisories).toBeUndefined();
    const typo = parse(WRAPPER.replace("        skills: [unslop]", "        skils: [unslop]\n        guidance: 7\n        skills: [unslop, '']"));
    expect(typo.valid).toBe(true);
    expect(typo.advisories).toEqual(expect.arrayContaining([
      expect.stringContaining("profiles.default.adds.uses.skils: unknown key ignored"),
      expect.stringContaining("profiles.default.adds.uses.guidance: expected an array of resource IDs; ignored"),
      expect.stringContaining("profiles.default.adds.uses.skills[1]: expected a non-empty resource ID"),
    ]));
    // The same mistakes in an ordinary profile say the same things.
    const ordinary = parse(STOCK.replace("      skills: [tdd, shared:review]\n      guidance: [role, shared:norms]", "      skils: [tdd]\n      guidance: 7\n      skills: [tdd, '']"));
    expect(ordinary.advisories).toEqual(expect.arrayContaining([
      expect.stringContaining("profiles.default.uses.skils: unknown key ignored"),
      expect.stringContaining("profiles.default.uses.guidance: expected an array of resource IDs; ignored"),
      expect.stringContaining("profiles.default.uses.skills[1]: expected a non-empty resource ID"),
    ]));
  });

  it("still refuses a malformed qualified ref in adds.uses", () => {
    const result = parse(WRAPPER.replace("skills: [unslop]", "skills: [unslop, 'a:']"));
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("profiles.default.adds.uses.skills: invalid qualified ref");
  });

  it("does not refuse a colon in the wrapper's own name: it never becomes a qualifier, and an ordinary spec may have one", () => {
    const colon = WRAPPER.replace("name: local-builder", "name: team:builder");
    expect(parse(colon).valid).toBe(true);
    expect(parse(STOCK.replace("name: implementer", "name: team:implementer")).valid).toBe(true);
    // It resolves, and what it selects is exactly what the same wrapper without the colon selects.
    const plain = select();
    const withColon = select({ ...FILES, "/mine/local-builder/agent.yaml": colon });
    expect(ids(withColon.selectedResources.skills)).toEqual(ids(plain.selectedResources.skills));
    expect(withColon.selectedResources.skills.map((s) => s.sourcePath)).toEqual(plain.selectedResources.skills.map((s) => s.sourcePath));
  });

  it("leaves an ordinary spec unchanged: no wraps, no adds", () => {
    const spec = normalizeAgentSpec(parseAgentSpec(STOCK));
    expect("wraps" in spec).toBe(false);
    expect("adds" in spec.profiles["default"]!).toBe(false);
  });
});

describe("wraps: resolution keeps the stock declaration whole", () => {
  it("takes the stock defaults, profiles, startup and role metadata, under the wrapper's name", () => {
    const result = resolve();
    expect(result.resolved.spec.name).toBe("local-builder");
    expect(result.resolved.spec.defaults).toEqual(normalizeAgentSpec(parseAgentSpec(STOCK)).defaults);
    expect(result.resolved.spec.startup).toEqual(normalizeAgentSpec(parseAgentSpec(STOCK)).startup);
    expect(Object.keys(result.resolved.spec.profiles)).toEqual(["default", "reviewer"]);
    expect(result.resolved.spec.profiles["default"]!.uses.skills).toEqual(["tdd", "shared:review"]);
    expect(result.resolved.spec.profiles["default"]!.startup).toEqual(normalizeAgentSpec(parseAgentSpec(STOCK)).profiles["default"]!.startup);
    expect(result.resolved.spec.profiles["reviewer"]!.adds).toBeUndefined();
  });

  it("lists the base, the base's own imports and the wrapper's imports once each, each at its own source", () => {
    const withImport = { ...FILES,
      "/mine/local-builder/agent.yaml": WRAPPER.replace("resources:", "imports:\n  - ref: local:../extra\n  - ref: path:/stock/shared\nresources:"),
      "/mine/extra/agent.yaml": `name: extra\nversion: "1.0"\nresources:\n  skills:\n    - { id: more, path: skills/more }\nprofiles: {}\n`,
    };
    const result = resolve(withImport);
    expect(result.imports.map((i) => [i.spec.name, i.sourcePath])).toEqual([
      ["implementer", "/stock/implementer"], ["shared", "/stock/shared"], ["extra", "/mine/extra"],
    ]);
  });

  it("selects the stock profile exactly as the stock spec alone does, then appends the additions", () => {
    const stockAlone = resolveAgentRef("path:/stock/implementer", "/mine", mockFs(FILES));
    if (!stockAlone.ok) throw new Error("stock failed");
    const alone = resolveNodeConfig({ ...ctxFor(resolve()), baseSpec: stockAlone.resolved, importedSpecs: stockAlone.imports });
    if (!alone.ok) throw new Error(alone.errors.join("; "));
    const wrapped = select();
    for (const category of ["skills", "guidance"] as const) {
      const stockEntries = alone.config.selectedResources[category].map((r) => [r.effectiveId, r.sourcePath, (r.resource as { id: string }).id]);
      const wrappedEntries = wrapped.selectedResources[category].map((r) => [r.effectiveId, r.sourcePath, (r.resource as { id: string }).id]);
      for (const entry of stockEntries) expect(wrappedEntries).toContainEqual(entry);
    }
    expect(ids(wrapped.selectedResources.skills)).toEqual(["shared:review", "tdd", "unslop"]);
    expect(ids(wrapped.selectedResources.runtimeResources)).toEqual(["seat-hook"]);
    expect(wrapped.selectedResources.runtimeResources[0]!.sourcePath).toBe("/mine/local-builder");
    expect(wrapped.startup).toEqual(alone.config.startup);
    expect(wrapped.runtime).toBe(alone.config.runtime);
    expect(wrapped.model).toBe("opus");
    expect(wrapped.resolvedSpecName).toBe("local-builder");
  });

  it.each(["claude-code", "codex"])("%s: selects the same inherited and added resources and keeps the stock startup", (runtime) => {
    const result = resolveNodeConfig(ctxFor(resolve(), "default", runtime));
    if (!result.ok) throw new Error(result.errors.join("; "));
    expect(result.config.runtime).toBe(runtime);
    expect(ids(result.config.selectedResources.skills)).toEqual(["shared:review", "tdd", "unslop"]);
    expect(ids(result.config.selectedResources.guidance)).toEqual(["role", "shared:norms"]);
    expect(ids(result.config.selectedResources.runtimeResources)).toEqual(["seat-hook"]);
    expect(result.config.startup.files.map((f) => f.path)).toEqual(["startup/stock.md", "startup/default-profile.md"]);
  });

  it("leaves a profile the wrapper does not mention exactly as the stock has it", () => {
    const config = select(FILES, "reviewer");
    expect(ids(config.selectedResources.skills)).toEqual(["debug"]);
    expect(config.selectedResources.runtimeResources).toEqual([]);
  });
});

describe("wraps: every resource keeps its own origin", () => {
  it("keeps a base-import resource in that import's namespace and source root", () => {
    const config = select();
    const review = config.selectedResources.skills.find((s) => s.effectiveId === "shared:review")!;
    expect(review.sourceSpec).toBe("shared");
    expect(review.sourcePath).toBe("/stock/shared");
    const tdd = config.selectedResources.skills.find((s) => s.effectiveId === "tdd")!;
    expect(tdd.sourceSpec).toBe("implementer");
    expect(tdd.sourcePath).toBe("/stock/implementer");
  });

  it("lets the wrapper add a base resource or a base-import resource by its qualified name, without a second copy", () => {
    const files = { ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("skills: [unslop]", "skills: [unslop, implementer:tdd, implementer:debug, shared:review, shared:tdd]") };
    const config = select(files);
    expect(ids(config.selectedResources.skills)).toEqual(["implementer:debug", "shared:review", "shared:tdd", "tdd", "unslop"]);
    expect(config.selectedResources.skills.filter((s) => (s.resource as { id: string }).id === "tdd" && s.sourcePath === "/stock/implementer")).toHaveLength(1);
    expect(config.selectedResources.skills.filter((s) => s.sourcePath === "/stock/shared" && (s.resource as { id: string }).id === "review")).toHaveLength(1);
  });

  it("a repeated selection of the same resource adds nothing and warns of nothing", () => {
    const files = { ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("skills: [unslop]", "skills: [unslop, unslop, implementer:tdd, shared:review]") };
    const config = select(files);
    expect(ids(config.selectedResources.skills)).toEqual(["shared:review", "tdd", "unslop"]);
    expect(config.skillWarnings ?? []).toEqual([]);
  });

  it("a wrapper resource with the same short name does not change what the stock selection means", () => {
    const sameName = { ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("- { id: unslop, path: skills/unslop }", "- { id: unslop, path: skills/unslop }\n    - { id: tdd, path: skills/my-tdd }") };
    // Not selecting the wrapper's `tdd`: the stock `tdd` is still the stock's.
    const config = select(sameName);
    const tdd = config.selectedResources.skills.filter((s) => s.effectiveId === "tdd");
    expect(tdd).toHaveLength(1);
    expect(tdd[0]!.sourcePath).toBe("/stock/implementer");
    expect((tdd[0]!.resource as { path: string }).path).toBe("skills/tdd");
  });

  // Both resources declare the id `tdd`, and the profile selects both: the stock's by its own selection, the wrapper's by adds.
  const bothTdd = (selection = "skills: [unslop, tdd]") => ({ ...FILES, "/mine/local-builder/agent.yaml": WRAPPER
    .replace("- { id: unslop, path: skills/unslop }", "- { id: unslop, path: skills/unslop }\n    - { id: tdd, path: skills/my-tdd }")
    .replace("skills: [unslop]", selection) });

  it("selecting an id that both the stock and the wrapper declare keeps both: the stock's under its spec's name, the wrapper's as written", () => {
    const config = select(bothTdd());
    const skills = config.selectedResources.skills;
    expect(ids(skills)).toEqual(["implementer:tdd", "shared:review", "tdd", "unslop"]);
    const stock = skills.find((s) => s.effectiveId === "implementer:tdd")!;
    expect([stock.sourceSpec, stock.sourcePath, (stock.resource as { path: string }).path]).toEqual(["implementer", "/stock/implementer", "skills/tdd"]);
    const mine = skills.find((s) => s.effectiveId === "tdd")!;
    expect([mine.sourceSpec, mine.sourcePath, (mine.resource as { path: string }).path]).toEqual(["local-builder", "/mine/local-builder", "skills/my-tdd"]);
    expect(config.skillWarnings ?? []).toEqual([]);
  });

  it("naming the stock resource by its qualified name as well still gives one copy of each, in either order", () => {
    for (const selection of ["skills: [unslop, tdd, implementer:tdd]", "skills: [unslop, implementer:tdd, tdd]"]) {
      const skills = select(bothTdd(selection)).selectedResources.skills;
      expect(ids(skills)).toEqual(["implementer:tdd", "shared:review", "tdd", "unslop"]);
    }
  });

  it("each of the two is projected to its own folder and source, so neither overwrites the other", () => {
    const result = resolve(bothTdd());
    const resolved = resolveNodeConfig(ctxFor(result));
    if (!resolved.ok) throw new Error(resolved.errors.join("; "));
    const plan = planProjection({ config: resolved.config, collisions: result.collisions, fsOps: { readFile: () => "{}", exists: () => true } });
    if (!plan.ok) throw new Error(plan.errors.join("; "));
    const tdd = plan.plan.entries.filter((e) => e.category === "skill" && (e.effectiveId === "tdd" || e.effectiveId === "implementer:tdd"));
    expect(tdd.map((e) => [e.effectiveId, e.absolutePath]).sort()).toEqual([["implementer:tdd", "/stock/implementer/skills/tdd"], ["tdd", "/mine/local-builder/skills/my-tdd"]]);
    expect(new Set(plan.plan.entries.map((e) => `${e.category}:${e.effectiveId}`)).size).toBe(plan.plan.entries.length);
  });

  describe("subagents are projected as one file named after their source file", () => {
    const withSubagent = (wrapperFile: string, wrapperId = "rev") => ({
      ...FILES,
      "/stock/implementer/agent.yaml": STOCK.replace("resources:\n  skills:", "resources:\n  subagents:\n    - { id: rev, path: agents/rev.md }\n  skills:").replace("      guidance: [role, shared:norms]", "      guidance: [role, shared:norms]\n      subagents: [rev]"),
      "/mine/local-builder/agent.yaml": WRAPPER.replace("resources:\n  skills:", `resources:\n  subagents:\n    - { id: ${wrapperId}, path: ${wrapperFile} }\n  skills:`).replace("        skills: [unslop]", `        skills: [unslop]\n        subagents: [${wrapperId}]`),
    });
    const projected = (files: Record<string, string>) => {
      // The shared spec's own `tdd` is left out: this is about subagents, not the stock/shared skill ambiguity.
      const result = resolve({ ...files, "/stock/shared/agent.yaml": SHARED.replace("    - { id: tdd, path: skills/shared-tdd }\n", "") });
      const resolved = resolveNodeConfig(ctxFor(result));
      if (!resolved.ok) throw new Error(resolved.errors.join("; "));
      const plan = planProjection({ config: resolved.config, collisions: result.collisions, fsOps: { readFile: () => "{}", exists: () => true } });
      if (!plan.ok) throw new Error(plan.errors.join("; "));
      return plan.plan.entries.filter((e) => e.category === "subagent").map((e) => [e.effectiveId, e.absolutePath, e.fileName] as const).sort();
    };

    it("keeps both when their files have different names", () => {
      const config = select(withSubagent("agents/mine-rev.md"));
      expect(ids(config.selectedResources.subagents)).toEqual(["implementer:rev", "rev"]);
    });

    it("writes the one the wrapper adds under its own name when both files are named alike, and the stock one as it is (#4352)", () => {
      expect(projected(withSubagent("other/rev.md", "mine"))).toEqual([
        ["mine", "/mine/local-builder/other/rev.md", "mine.md"],
        ["rev", "/stock/implementer/agents/rev.md", undefined],
      ]);
    });

    it("falls back to the wrapper's name and then an unused suffix when both preferred names are held", () => {
      expect(projected(withSubagent("other/rev.md"))).toEqual([
        ["implementer:rev", "/stock/implementer/agents/rev.md", undefined],
        ["rev", "/mine/local-builder/other/rev.md", "local-builder-rev.md"],
      ]);
      const held = { ...withSubagent("other/rev.md"), "/stock/implementer/agent.yaml": withSubagent("x")["/stock/implementer/agent.yaml"].replace("- { id: rev, path: agents/rev.md }", "- { id: rev, path: agents/rev.md }\n    - { id: other, path: agents/local-builder-rev.md }").replace("subagents: [rev]", "subagents: [rev, other]") };
      const result = resolveNodeConfig(ctxFor(resolve(held)));
      if (!result.ok) throw new Error(result.errors.join("; "));
      expect(result.config.selectedResources.subagents.find(entry => entry.sourceSpec === "local-builder")?.projectedFile).toBe("local-builder-rev-2.md");
    });
  });

  it("a stock skill found on disk and a selected wrapper skill of the same name both stay: the stock one keeps its name and the wrapper's takes the wrapper's (#4352)", () => {
    const home = mkdtempSync(join(tmpdir(), "wrap-disc2-"));
    mkdirSync(join(home, ".claude", "skills", "dynamic"), { recursive: true });
    writeFileSync(join(home, ".claude", "skills", "dynamic", "SKILL.md"), "---\nname: dynamic\ndescription: Found\n---\nBody\n");
    const files = {
      "/stock/discoverer/agent.yaml": `name: discoverer\nversion: "1.0"\nprofiles:\n  default:\n    uses:\n      skills: [dynamic]\n`,
      "/mine/local-builder/agent.yaml": `name: local-builder\nversion: "1.0"\nwraps:\n  ref: path:/stock/discoverer\nresources:\n  skills:\n    - { id: dynamic, path: skills/dynamic }\nprofiles:\n  default:\n    adds:\n      uses:\n        skills: [dynamic]\n`,
    };
    const result = resolveNodeConfig({ ...ctxFor(resolve(files)), homedir: home });
    expect(result.ok, result.ok ? "" : result.errors.join("; ")).toBe(true);
    if (!result.ok) return;
    const skills = result.config.selectedResources.skills;
    expect(skills.map((s) => [s.effectiveId, s.sourceSpec]).sort()).toEqual([["dynamic", "discovered"], ["local-builder:dynamic", "local-builder"]]);
  });

  it("keeps both when the stock qualifier is already taken, the wrapper's resource taking the wrapper's own name (#4352)", () => {
    const skill = (id: string, path: string) => `    - { id: "${id}", path: ${path} }\n`;
    const files = {
      // The stock spec declares `plain:tdd` and `tdd`, so `plain:tdd` is not free to name the stock `tdd` by.
      "/stock/plain/agent.yaml": `name: plain\nversion: "1"\nresources:\n  skills:\n${skill("plain:tdd", "skills/a")}${skill("tdd", "skills/b")}profiles:\n  default:\n    uses:\n      skills: ["plain:tdd", tdd]\n`,
      "/mine/local-builder/agent.yaml": `name: local-builder\nversion: "1"\nwraps:\n  ref: path:/stock/plain\nresources:\n  skills:\n${skill("tdd", "skills/c")}profiles:\n  default:\n    adds:\n      uses:\n        skills: [tdd]\n`,
    };
    const result = resolve(files);
    const resolved = resolveNodeConfig(ctxFor(result));
    if (!resolved.ok) throw new Error(resolved.errors.join("; "));
    expect(resolved.config.selectedResources.skills.map((s) => [s.effectiveId, (s.resource as { path: string }).path]).sort())
      .toEqual([["local-builder:tdd", "skills/c"], ["plain:tdd", "skills/a"], ["tdd", "skills/b"]]);
  });

  it("a name no spec declares and a name two specs declare keep their own errors, the second with the qualified-name remedy", () => {
    const missing = resolveNodeConfig(ctxFor(resolve({ ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("skills: [unslop]", "skills: [unslop, nothing]") })));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.errors.join(" ")).toContain('Profile adds skills: "nothing" not found in resource pool');
    const twice = resolveNodeConfig(ctxFor(resolve({ ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("skills: [unslop]", "skills: [unslop, review]"),
      "/stock/implementer/agent.yaml": STOCK.replace("- { id: debug, path: skills/debug }", "- { id: debug, path: skills/debug }\n    - { id: review, path: skills/own-review }") })));
    expect(twice.ok).toBe(false);
    if (!twice.ok) expect(twice.errors.join(" ")).toMatch(/"review" is ambiguous .*Use a qualified id like "specname:review"/);
  });

  it("an unqualified name that the stock and one of its imports both declare is the existing ambiguity error; the qualified names work", () => {
    const files = { ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("skills: [unslop]", "skills: [unslop, tdd]") };
    const result = resolveNodeConfig(ctxFor(resolve(files)));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toContain('"tdd" is ambiguous (declared in: implementer, shared)');
  });

  it("a short name that two of the base's imports declare stays addressable by the qualified names", () => {
    const files = { ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("resources:", "imports:\n  - ref: path:/stock/other\nresources:").replace("skills: [unslop]", "skills: [unslop, other:review]"),
      "/stock/other/agent.yaml": `name: other\nversion: "1.0"\nresources:\n  skills:\n    - { id: review, path: skills/other-review }\nprofiles: {}\n` };
    const config = select(files);
    const reviews = config.selectedResources.skills.filter((s) => (s.resource as { id: string }).id === "review");
    expect(reviews.map((s) => [s.effectiveId, s.sourcePath]).sort()).toEqual([["other:review", "/stock/other"], ["shared:review", "/stock/shared"]]);
  });
});

describe("wraps: refusals at resolution", () => {
  const err = (files: Record<string, string>) => {
    const result = resolveAgentRef("path:/mine/local-builder", "/mine", mockFs(files));
    if (result.ok) throw new Error("expected a refusal");
    return `${result.code}: ${"errors" in result ? result.errors.join(" ") : result.error}`;
  };

  it("refuses a profile the base does not have", () => {
    expect(err({ ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("  default:\n    adds:", "  reviewr:\n    adds:") })).toContain('Profile "reviewr"');
  });
  it("refuses a missing base and a base version that is not the one pinned", () => {
    expect(err({ ...FILES, "/stock/implementer/agent.yaml": "" })).toContain("path:/stock/implementer");   // names the wraps ref it could not use
    expect(err({ ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("ref: path:/stock/implementer", 'ref: path:/stock/implementer\n  version: "2.0"') })).toContain("version_mismatch");
  });
  it("refuses a base that is itself a wrapper, and a wrapper named like its base", () => {
    const chained = { ...FILES, "/stock/implementer/agent.yaml": WRAPPER.replace("name: local-builder", "name: implementer").replace("path:/stock/implementer", "path:/stock/base2"), "/stock/base2/agent.yaml": STOCK.replace("name: implementer", "name: base2") };
    expect(err(chained)).toContain("wrap");
    expect(err({ ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("name: local-builder", "name: implementer") })).toContain("named");
  });
  it("refuses an import that is itself a wrapper", () => {
    expect(err({ ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("resources:", "imports:\n  - ref: path:/mine/wrapper2\nresources:"), "/mine/wrapper2/agent.yaml": WRAPPER.replace("name: local-builder", "name: wrapper2") })).toContain("wrap");
  });
});

describe("wraps: the seat's startup and role come from the stock spec", () => {
  it("reads startup files from the stock spec's folder, and from the spec's own folder when it is ordinary", () => {
    expect(specStartupRoot(resolve().resolved)).toBe("/stock/implementer");
    const stock = resolveAgentRef("path:/stock/implementer", "/mine", mockFs(FILES));
    expect(stock.ok && specStartupRoot(stock.resolved)).toBe("/stock/implementer");
    expect(resolve().resolved.sourcePath).toBe("/mine/local-builder");
  });

  it("keeps a startup file's role orientation and the profile's startup, and the member's resolved startup carries both", () => {
    const withRole = { ...FILES, "/stock/implementer/agent.yaml": STOCK.replace("delivery_hint: auto, required: true, applies_on: [fresh_start, restore] }", "delivery_hint: auto, required: true, applies_on: [fresh_start, restore], orientation: role }") };
    const config = select(withRole);
    const files = config.startup.files;
    expect(files.map((f) => f.path)).toEqual(["startup/stock.md", "startup/default-profile.md"]);
    expect(files[0]!.orientation).toBe("role");
  });
});

describe("wraps: a saved seat re-resolves its wrapper like any spec", () => {
  const HOOKS = WRAPPER.replace("type: claude_settings_fragment", "type: claude_activity_hooks");

  it("finds the wrapper's addition, and the stock spec alone does not select it", () => {
    const fs = mockFs({ ...FILES, "/mine/local-builder/agent.yaml": HOOKS });
    expect(resolveDesiredClaudeActivityHooks("path:/mine/local-builder", "default", fs)).toEqual({ status: "known", selected: true });
    expect(resolveDesiredClaudeActivityHooks("path:/stock/implementer", "default", fs)).toEqual({ status: "known", selected: false });
  });

  it("finds a wrapper by a recorded local ref and name, and reports a profile the stock spec has dropped instead of guessing", () => {
    const files = { ...FILES, "/rig/agents/local-builder/agent.yaml": HOOKS };
    const saved = { resolvedSpecName: "local-builder", resolvedStartupFiles: [], rigRoot: "/rig" };
    expect(resolveDesiredClaudeActivityHooks("local:agents/local-builder", "default", mockFs(files), saved)).toEqual({ status: "known", selected: true });
    const dropped = { ...files, "/stock/implementer/agent.yaml": STOCK.replace("  default:", "  main:") };
    expect(resolveDesiredClaudeActivityHooks("local:agents/local-builder", "default", mockFs(dropped), saved).status).toBe("unknown");
  });
});

describe("wraps: identity", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");

  it("is the wrapper and the base together: either one changing changes it", () => {
    const first = resolve().resolved.hash;
    expect(first).not.toBe(sha(WRAPPER));
    expect(resolve({ ...FILES, "/stock/implementer/agent.yaml": STOCK.replace("model: opus", "model: sonnet") }).resolved.hash).not.toBe(first);
    expect(resolve({ ...FILES, "/mine/local-builder/agent.yaml": WRAPPER.replace("[unslop]", "[unslop, implementer:debug]") }).resolved.hash).not.toBe(first);
    expect(resolve().resolved.hash).toBe(first);
  });

  it("leaves an ordinary spec's hash as it was: the digest of its own text", () => {
    const stock = resolveAgentRef("path:/stock/implementer", "/mine", mockFs(FILES));
    expect(stock.ok && stock.resolved.hash).toBe(sha(STOCK));
    expect(stock.ok && stock.imports[0]!.hash).toBe(sha(SHARED));
  });

  it("the member's recorded identity names the wrapper and its combined hash", () => {
    const config = select();
    expect(config.resolvedSpecName).toBe("local-builder");
    expect(config.resolvedSpecHash).toBe(resolve().resolved.hash);
  });
});

describe("wraps: a stock update reaches the wrapper by ordinary re-resolution", () => {
  it("picks up the stock's new selection and keeps the wrapper's additions", () => {
    const updated = { ...FILES, "/stock/implementer/agent.yaml": STOCK.replace("skills: [tdd, shared:review]", "skills: [tdd, shared:review, debug]") };
    expect(ids(select(updated).selectedResources.skills)).toEqual(["debug", "shared:review", "tdd", "unslop"]);
    expect(ids(select().selectedResources.skills)).toEqual(["shared:review", "tdd", "unslop"]);
  });

  it("refuses with the profile's name when the stock drops a profile the wrapper adds to", () => {
    const dropped = { ...FILES, "/stock/implementer/agent.yaml": STOCK.replace("  default:", "  main:") };
    const result = resolveAgentRef("path:/mine/local-builder", "/mine", mockFs(dropped));
    expect(result.ok).toBe(false);
    expect(!result.ok && "errors" in result && result.errors.join(" ")).toContain('Profile "default"');
  });
});

describe("wraps: two selected resources never share a destination", () => {
  it("plans an inherited stock-owned short name in its original scope even when a stock import declares it too", () => {
    const result = resolve(FILES);
    const resolved = resolveNodeConfig(ctxFor(result));
    if (!resolved.ok) throw new Error(resolved.errors.join("; "));
    const plan = planProjection({ config: resolved.config, collisions: result.collisions, fsOps: { readFile: () => "{}", exists: () => true } });
    if (!plan.ok) throw new Error(plan.errors.join("; "));
    expect(plan.plan.entries.filter(entry => entry.category === "skill" && entry.effectiveId === "tdd").map(entry => entry.absolutePath)).toEqual(["/stock/implementer/skills/tdd"]);
  });

  it("a stock selection repeated twice is one copy, and only that copy is qualified against the wrapper's same-id resource", () => {
    const result = resolve({
      ...FILES,
      "/stock/implementer/agent.yaml": STOCK.replace("skills: [tdd, shared:review]", "skills: [tdd, tdd, shared:review]"),
      "/mine/local-builder/agent.yaml": WRAPPER
        .replace("    - { id: unslop, path: skills/unslop }", "    - { id: unslop, path: skills/unslop }\n    - { id: tdd, path: skills/my-tdd }")
        .replace("skills: [unslop]", "skills: [unslop, tdd]"),
    });
    const resolved = resolveNodeConfig(ctxFor(result));
    if (!resolved.ok) throw new Error(resolved.errors.join("; "));
    const plan = planProjection({ config: resolved.config, collisions: result.collisions, fsOps: { readFile: () => "{}", exists: () => true } });
    if (!plan.ok) throw new Error(plan.errors.join("; "));
    expect(plan.plan.entries.filter(entry => entry.category === "skill" && entry.effectiveId.endsWith("tdd"))
      .map(({ effectiveId, absolutePath }) => [effectiveId, absolutePath]).sort()).toEqual([
      ["implementer:tdd", "/stock/implementer/skills/tdd"],
      ["tdd", "/mine/local-builder/skills/my-tdd"],
    ]);
  });

  it("writes a stock subagent selected by its qualified name and a wrapper subagent of the same file name to different files (#4352)", () => {
    const files = {
      ...FILES,
      "/stock/shared/agent.yaml": SHARED.replace("    - { id: tdd, path: skills/shared-tdd }\n", "").replace("resources:\n", "resources:\n  subagents:\n    - { id: rev, path: agents/rev.md }\n"),
      "/stock/implementer/agent.yaml": STOCK.replace("      guidance: [role, shared:norms]", "      guidance: [role, shared:norms]\n      subagents: [shared:rev]"),
      "/mine/local-builder/agent.yaml": WRAPPER
        .replace("resources:\n", "resources:\n  subagents:\n    - { id: rev, path: other/rev.md }\n")
        .replace("        skills: [unslop]", "        skills: [unslop]\n        subagents: [rev]"),
    };
    const result = resolve(files);
    const resolved = resolveNodeConfig(ctxFor(result));
    if (!resolved.ok) throw new Error(resolved.errors.join("; "));
    const plan = planProjection({ config: resolved.config, collisions: result.collisions, fsOps: { readFile: () => "{}", exists: () => true } });
    if (!plan.ok) throw new Error(plan.errors.join("; "));
    expect(plan.plan.entries.filter(entry => entry.category === "subagent").map(entry => [entry.effectiveId, entry.absolutePath, entry.fileName]).sort())
      .toEqual([["rev", "/mine/local-builder/other/rev.md", "local-builder-rev.md"], ["shared:rev", "/stock/shared/agents/rev.md", undefined]]);
  });
});

describe("wraps: same-id Claude settings fragments", () => {
  const plan = (stockFragment: object, wrapperFragment: object) => {
    const result = resolve({
      ...FILES,
      "/stock/shared/agent.yaml": SHARED.replace("    - { id: tdd, path: skills/shared-tdd }\n", ""),
      "/stock/implementer/agent.yaml": STOCK
        .replace("resources:\n", "resources:\n  runtime_resources:\n    - { id: seat-hook, runtime: claude-code, type: claude_settings_fragment, path: hooks/stock.json }\n")
        .replace("      guidance: [role, shared:norms]", "      guidance: [role, shared:norms]\n      runtime_resources: [seat-hook]"),
    });
    const resolved = resolveNodeConfig(ctxFor(result));
    if (!resolved.ok) throw new Error(resolved.errors.join("; "));
    const files = new Map<string, string>([
      ["/stock/implementer/hooks/stock.json", JSON.stringify(stockFragment)],
      ["/mine/local-builder/hooks/seat.json", JSON.stringify(wrapperFragment)],
    ]);
    return { resolved, plan: planProjection({ config: { ...resolved.config, cwd: "/review-seat" }, collisions: result.collisions, fsOps: { readFile: path => files.get(path) ?? "{}", exists: () => true } }) };
  };

  it("keeps both under their own names when they set different things, so the settings file gets both", () => {
    const { resolved, plan: planned } = plan({ model: "m", permissions: { allow: ["a"] } }, { env: { X: "1" }, permissions: { allow: ["b"] } });
    expect(resolved.config.selectedResources.runtimeResources.map(entry => entry.effectiveId).sort()).toEqual(["implementer:seat-hook", "seat-hook"]);
    expect(planned.ok).toBe(true);
  });

  it("merges nonoverlapping environment keys even when one has a name inherited by a JavaScript object", () => {
    const { plan: planned } = plan({ env: { toString: "a" } }, { env: { X: "1" } });
    if (!planned.ok) throw new Error(planned.errors.join("; "));
    expect(planned.plan.entries.filter(entry => entry.category === "runtime_resource")).toHaveLength(2);
  });

  it("plans both, with no refusal, when they set one value differently: the merge into the settings file stays as it is (#4352)", () => {
    const { plan: planned } = plan({ model: "stock-model" }, { model: "wrapper-model" });
    if (!planned.ok) throw new Error(planned.errors.join("; "));
    expect(planned.plan.entries.filter(entry => entry.category === "runtime_resource").map(entry => entry.effectiveId).sort()).toEqual(["implementer:seat-hook", "seat-hook"]);
  });
});

it("keeps different declared resource IDs with a common suffix in an ordinary spec", () => {
  const result = resolve({
    "/stock/plain/agent.yaml": `name: plain
version: "1"
resources:
  runtime_resources:
    - { id: alpha:config, runtime: claude-code, type: claude_settings_fragment, path: one.json }
    - { id: config, runtime: claude-code, type: claude_settings_fragment, path: two.json }
profiles:
  default:
    uses:
      runtime_resources: [alpha:config, config]
`,
  }, "path:/stock/plain");
  const resolved = resolveNodeConfig(ctxFor(result));
  if (!resolved.ok) throw new Error(resolved.errors.join("; "));
  expect(resolved.config.selectedResources.runtimeResources.map(item => item.resource.id)).toEqual(["alpha:config", "config"]);
  const planned = planProjection({ config: resolved.config, collisions: result.collisions,
    fsOps: { readFile: path => JSON.stringify({ model: path.endsWith("one.json") ? "first" : "second" }), exists: () => true } });
  if (!planned.ok) throw new Error(planned.errors.join("; "));
  expect(planned.plan.entries.map(entry => entry.effectiveId)).toEqual(["alpha:config", "config"]);
});

it("plans two imports that both declare the id config as it does on main: each under its own spec's name, both applied (#4352)", () => {
  const fragment = (id: string) => `name: ${id}\nversion: "1"\nresources:\n  runtime_resources:\n    - { id: config, runtime: claude-code, type: claude_settings_fragment, path: ${id}.json }\n`;
  const result = resolve({
    "/stock/alpha/agent.yaml": fragment("alpha"),
    "/stock/beta/agent.yaml": fragment("beta"),
    "/stock/plain/agent.yaml": `name: plain
version: "1"
imports:
  - ref: path:/stock/alpha
  - ref: path:/stock/beta
profiles:
  default:
    uses:
      runtime_resources: [alpha:config, beta:config]
`,
  }, "path:/stock/plain");
  const resolved = resolveNodeConfig(ctxFor(result));
  if (!resolved.ok) throw new Error(resolved.errors.join("; "));
  expect(resolved.config.selectedResources.runtimeResources.map(item => [item.effectiveId, item.resource.id])).toEqual([["alpha:config", "config"], ["beta:config", "config"]]);
  // Two settings fragments that set one value differently are merged, never refused.
  const planned = planProjection({ config: resolved.config, collisions: result.collisions,
    fsOps: { readFile: path => JSON.stringify({ model: path.endsWith("alpha.json") ? "first" : "second" }), exists: () => true } });
  if (!planned.ok) throw new Error(planned.errors.join("; "));
  expect(planned.plan.entries.map(entry => [entry.effectiveId, entry.absolutePath])).toEqual([["alpha:config", "/stock/alpha/alpha.json"], ["beta:config", "/stock/beta/beta.json"]]);
});
