import { memoryProjectionFiles } from "./helpers/omp-files.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { savedProjectionEntry, type ProjectionPlan } from "../src/domain/projection-planner.js";

// #4352: two subagents whose source files share a name are written to two files; the file name the resolver chose has to
// survive the seat's saved startup context, so a restore writes the same two files and neither overwrites the other.

const root = "/fixture/replay";
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

const STOCK = `name: implementer
version: "1"
resources:
  subagents:
    - { id: rev, path: agents/rev.md }
profiles:
  default:
    uses:
      subagents: [rev]
`;
const WRAPPER = `name: local-builder
version: "1"
wraps:
  ref: path:${root}/stock
resources:
  subagents:
    - { id: rev, path: other/rev.md }
profiles:
  default:
    adds:
      uses:
        subagents: [rev]
`;

function memoryFs(files: Record<string, string>): ClaudeAdapterFsOps & { _store: Record<string, string> } {
  const store = { ...files };
  return {
    ...memoryProjectionFiles(store),
    readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[p] = c; },
    exists: (p: string) => p in store,
    mkdirp: () => {},
    listFiles: (dir: string) => Object.keys(store).filter((k) => k.startsWith(dir + "/")).map((k) => k.slice(dir.length + 1)),
    _store: store,
  } as ClaudeAdapterFsOps & { _store: Record<string, string> };
}

async function launchedCollidingPair(overrides: Record<string, string> = {}) {
  const db = createFullTestDb();
  closers.push(() => db.close());
  const files: Record<string, string> = {
    [root]: "",
    [`${root}/stock/agent.yaml`]: STOCK, [`${root}/stock/agents/rev.md`]: "stock rev",
    [`${root}/agent/agent.yaml`]: WRAPPER, [`${root}/agent/other/rev.md`]: "wrapper rev",
    ...overrides,
  };
  const adapter: RuntimeAdapter = {
    runtime: "claude-code",
    listInstalled: vi.fn(async () => []),
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
    checkReady: vi.fn(async () => ({ ready: true })),
    launchHarness: vi.fn(async () => ({ ok: true })),
  };
  const tmux = mockTmuxAdapter();
  const setup = createTestApp(db, { tmux, adapters: { "claude-code": adapter },
    podInstantiatorFsOps: { exists: path => path in files, readFile: path => { if (!(path in files)) throw new Error(`Missing ${path}`); return files[path]!; } } });
  const rig = setup.rigRepo.createRig("replay");
  expect((await setup.rigExpansionService.expand({ rigId: rig.id, pod: { id: "dev", label: "Dev", members: [{ id: "sibling", agentRef: "builtin:terminal", profile: "none", runtime: "terminal", cwd: root }], edges: [] } })).ok).toBe(true);
  const added = await setup.podInstantiator.addMemberToPod(rig.id, "dev",
    { id: "impl", agent_ref: "local:agent", profile: "default", runtime: "claude-code", cwd: root }, root);
  expect(added, JSON.stringify(added)).toMatchObject({ ok: true, result: { node: { status: "launched", logicalId: "dev.impl" } } });
  const node = setup.rigRepo.getRig(rig.id)!.nodes.find((n) => n.logicalId === "dev.impl")!;
  return { ...setup, db, tmux, node, files, adapter };
}

describe("a colliding subagent pair's file names survive the saved startup context (#4352)", () => {
  it.each(["renamed aliases", "one source with two destinations", "two sources with one destination"])(
    "projects each source/destination group independently: %s", async scenario => {
      const stock = "---\nname: rev\ndescription: stock\n---\nStock body\n";
      const wrapper = "---\nname: rev\ndescription: wrapper\n---\nWrapper body\n";
      const f = await launchedCollidingPair({
        [`${root}/stock/agents/rev.md`]: stock, [`${root}/agent/other/rev.md`]: wrapper,
      });
      const lifecycle = new SeatLifecycleService({ ...f, db: f.db, tmuxAdapter: f.tmux });
      const context = lifecycle.readStartupContext(f.node.id, root);
      if (!context.ok) throw new Error(JSON.stringify(context));
      const stockEntry = context.context.plan.entries.find(e => e.absolutePath === `${root}/stock/agents/rev.md`);
      const wrapperEntry = context.context.plan.entries.find(e => e.absolutePath === `${root}/agent/other/rev.md`);
      if (!stockEntry || !wrapperEntry) throw new Error("The real launch did not preserve both source entries");
      const entries = scenario === "one source with two destinations"
        ? [{ ...stockEntry, fileName: "one.md" }, { ...stockEntry, effectiveId: "second", fileName: "two.md" }]
        : scenario === "two sources with one destination"
          ? [{ ...stockEntry, fileName: "same.md" }, { ...wrapperEntry, fileName: "same.md" }]
          : [{ ...stockEntry, fileName: "occupied.md" }, { ...wrapperEntry, fileName: "renamed.md" },
            { ...wrapperEntry, effectiveId: "wrapper-alias", fileName: "renamed.md" }];
      const replay: ProjectionPlan = { ...context.context.plan, cwd: "/project", entries };
      const memory = memoryFs(f.files);
      const adapter = new ClaudeCodeAdapter({ tmux: mockTmuxAdapter(), fsOps: memory });
      const binding = { id: "b1", nodeId: f.node.id, tmuxSession: "s", tmuxWindow: null, tmuxPane: null,
        cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project" };
      const expected = scenario === "one source with two destinations"
        ? { "one.md": stock, "two.md": "---\nname: two\ndescription: stock\n---\nStock body\n" }
        : scenario === "two sources with one destination"
          ? { "same.md": "---\nname: same\ndescription: wrapper\n---\nWrapper body\n" }
          : { "occupied.md": stock, "renamed.md": "---\nname: renamed\ndescription: wrapper\n---\nWrapper body\n" };
      for (let pass = 0; pass < 2; pass++) {
        expect((await adapter.project(replay, binding)).failed).toEqual([]);
        expect(Object.fromEntries(Object.entries(memory._store)
          .filter(([file]) => file.startsWith("/project/.claude/agents/"))
          .map(([file, content]) => [file.slice("/project/.claude/agents/".length), content]))).toEqual(expected);
      }
    });

  it("keeps one authored name when two aliases select the same source and destination", async () => {
    const content = "---\nname: rev\ndescription: shared\n---\nShared body\n";
    const f = await launchedCollidingPair({
      [`${root}/stock/agent.yaml`]: "name: implementer\nversion: '1'\nimports:\n  - ref: local:../shared\nprofiles:\n  default:\n    uses:\n      subagents: [rev, shared:rev]\n",
      [`${root}/shared/agent.yaml`]: "name: shared\nversion: '1'\nresources:\n  subagents:\n    - {id: rev, path: agents/rev.md}\nprofiles: {}\n",
      [`${root}/shared/agents/rev.md`]: content,
      [`${root}/agent/agent.yaml`]: `name: local-builder\nversion: '1'\nwraps:\n  ref: path:${root}/stock\nprofiles: {}\n`,
    });
    const lifecycle = new SeatLifecycleService({ ...f, db: f.db, tmuxAdapter: f.tmux });
    const context = lifecycle.readStartupContext(f.node.id, root);
    if (!context.ok) throw new Error(JSON.stringify(context));
    const memory = memoryFs(f.files);
    const replay: ProjectionPlan = { ...context.context.plan, cwd: "/project", entries: context.context.plan.entries.filter(e => e.category === "subagent") };
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmuxAdapter(), fsOps: memory });
    const binding = { id: "b1", nodeId: f.node.id, tmuxSession: "s", tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project" };
    for (let pass = 0; pass < 2; pass++) {
      expect((await adapter.project(replay, binding)).failed).toEqual([]);
      expect(Object.fromEntries(Object.entries(memory._store).filter(([file]) => file.startsWith("/project/.claude/agents/"))))
        .toEqual({ "/project/.claude/agents/rev.md": content });
    }
  });

  it.each([false, true])("preserves every subagent through saved replay when both preferred files and an optional suffix are occupied (%s)", async suffixTaken => {
    const stock = STOCK.replace("    - { id: rev, path: agents/rev.md }", [
      "    - { id: rev, path: agents/rev.md }",
      "    - { id: other, path: agents/local-builder-rev.md }",
      ...(suffixTaken ? ["    - { id: extra, path: agents/local-builder-rev-2.md }"] : []),
    ].join("\n")).replace("subagents: [rev]", `subagents: [rev, other${suffixTaken ? ", extra" : ""}]`);
    const f = await launchedCollidingPair({
      [`${root}/stock/agent.yaml`]: stock,
      [`${root}/stock/agents/local-builder-rev.md`]: "other stock source",
      [`${root}/stock/agents/local-builder-rev-2.md`]: "third stock source",
    });
    const lifecycle = new SeatLifecycleService({ ...f, db: f.db, tmuxAdapter: f.tmux });
    const context = lifecycle.readStartupContext(f.node.id, root);
    if (!context.ok) throw new Error(JSON.stringify(context));
    const memory = memoryFs(f.files);
    const replay: ProjectionPlan = { ...context.context.plan, cwd: "/project", entries: context.context.plan.entries.filter(e => e.category === "subagent") };
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmuxAdapter(), fsOps: memory });
    const binding = { id: "b1", nodeId: f.node.id, tmuxSession: "s", tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project" };
    for (let pass = 0; pass < 2; pass++) {
      expect((await adapter.project(replay, binding)).failed).toEqual([]);
      const written = Object.fromEntries(Object.entries(memory._store).filter(([path]) => path.startsWith("/project/.claude/agents/")));
      expect(written).toEqual({
        "/project/.claude/agents/rev.md": "stock rev",
        "/project/.claude/agents/local-builder-rev.md": "other stock source",
        ...(suffixTaken ? { "/project/.claude/agents/local-builder-rev-2.md": "third stock source" } : {}),
        [`/project/.claude/agents/local-builder-rev-${suffixTaken ? 3 : 2}.md`]: "wrapper rev",
      });
    }
  });

  it("preserves all skill content and saves distinct ids when both preferred ids are occupied", async () => {
    const f = await launchedCollidingPair({
      [`${root}/stock/agent.yaml`]: `name: plain\nversion: "1"\nresources:\n  skills:\n    - { id: "plain:tdd", path: skills/a }\n    - { id: "local-builder:tdd", path: skills/b }\n    - { id: tdd, path: skills/c }\nprofiles:\n  default:\n    uses:\n      skills: ["plain:tdd", "local-builder:tdd", tdd]\n`,
      [`${root}/agent/agent.yaml`]: `name: local-builder\nversion: "1"\nwraps:\n  ref: path:${root}/stock\nresources:\n  skills:\n    - { id: tdd, path: skills/d }\nprofiles:\n  default:\n    adds:\n      uses:\n        skills: [tdd]\n`,
      [`${root}/stock/skills/a/SKILL.md`]: "stock a",
      [`${root}/stock/skills/b/SKILL.md`]: "stock b",
      [`${root}/stock/skills/c/SKILL.md`]: "stock c",
      [`${root}/agent/skills/d/SKILL.md`]: "wrapper d",
    });
    const launchedPlan = vi.mocked(f.adapter.project).mock.calls[0]?.[0];
    if (!launchedPlan) throw new Error("Launch did not project its plan");
    const saved = f.db.prepare("SELECT projection_entries_json FROM node_startup_context WHERE node_id = ?").get(f.node.id) as { projection_entries_json: string };
    expect(JSON.parse(saved.projection_entries_json)).toEqual(launchedPlan.entries.map(savedProjectionEntry));
    const memory = memoryFs(f.files);
    // Skills are deliberately omitted by readStartupContext: today's managed loadout owns restore selection.
    // Exercise the launch's real plan and prove its saved selection, rather than bypassing that restore policy.
    const replay: ProjectionPlan = { ...launchedPlan, cwd: "/project", entries: launchedPlan.entries.filter(e => e.category === "skill") };
    expect(replay.entries.map(entry => entry.effectiveId)).toEqual(["local-builder:tdd", "local-builder:tdd-2", "plain:tdd", "tdd"]);
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmuxAdapter(), fsOps: memory });
    const binding = { id: "b1", nodeId: f.node.id, tmuxSession: "s", tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project" };
    for (let pass = 0; pass < 2; pass++) {
      expect((await adapter.project(replay, binding)).failed).toEqual([]);
      expect(Object.fromEntries(Object.entries(memory._store).filter(([path]) => path.startsWith("/project/.claude/skills/")))).toEqual({
        "/project/.claude/skills/plain:tdd/SKILL.md": "stock a",
        "/project/.claude/skills/local-builder:tdd/SKILL.md": "stock b",
        "/project/.claude/skills/tdd/SKILL.md": "stock c",
        "/project/.claude/skills/local-builder:tdd-2/SKILL.md": "wrapper d",
      });
    }
  });

  it.each([false, true])("keeps unique Claude frontmatter names and distinguishes only duplicate names through replay (%s)", async duplicate => {
    const stock = "---\nname: rev\ndescription: stock\n---\nStock body\n";
    const wrapper = `---\nname: ${duplicate ? "rev" : "wrapper-reader"}\ndescription: wrapper\n---\nWrapper body\n`;
    const f = await launchedCollidingPair({ [`${root}/stock/agents/rev.md`]: stock, [`${root}/agent/other/rev.md`]: wrapper });
    const lifecycle = new SeatLifecycleService({ ...f, db: f.db, tmuxAdapter: f.tmux });
    const context = lifecycle.readStartupContext(f.node.id, root);
    if (!context.ok) throw new Error(JSON.stringify(context));
    const memory = memoryFs(f.files);
    const replay: ProjectionPlan = { ...context.context.plan, cwd: "/project", entries: context.context.plan.entries.filter(e => e.category === "subagent") };
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmuxAdapter(), fsOps: memory });
    const binding = { id: "b1", nodeId: f.node.id, tmuxSession: "s", tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project" };
    for (let pass = 0; pass < 2; pass++) {
      expect((await adapter.project(replay, binding)).failed).toEqual([]);
      expect(memory._store["/project/.claude/agents/rev.md"]).toBe(stock);
      expect(memory._store["/project/.claude/agents/local-builder-rev.md"]).toBe(duplicate
        ? "---\nname: local-builder-rev\ndescription: wrapper\n---\nWrapper body\n" : wrapper);
    }
  });

  it("are saved by the launch, read back for a restore, and written as two files with their own content", async () => {
    const f = await launchedCollidingPair();
    const saved = JSON.parse((f.db.prepare("SELECT projection_entries_json FROM node_startup_context WHERE node_id = ?").get(f.node.id) as { projection_entries_json: string }).projection_entries_json) as Array<{ category: string; effectiveId: string; fileName?: string }>;
    // Written by the launch itself, not seeded: the stock one is written as it is, the added one under a name of its own.
    expect(saved.filter((e) => e.category === "subagent").map((e) => [e.effectiveId, e.fileName]).sort()).toEqual([["implementer:rev", undefined], ["rev", "local-builder-rev.md"]]);

    // What a restore reads back, then the real adapter on it.
    const lifecycle = new SeatLifecycleService({ ...f, db: f.db, tmuxAdapter: f.tmux });
    const context = lifecycle.readStartupContext(f.node.id, root);
    if (!context.ok) throw new Error(JSON.stringify(context));
    const memory = memoryFs({ [`${root}/stock/agents/rev.md`]: "stock rev", [`${root}/agent/other/rev.md`]: "wrapper rev" });
    const replay: ProjectionPlan = { ...context.context.plan, cwd: "/project", entries: context.context.plan.entries.filter((e) => e.category === "subagent") };
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmuxAdapter(), fsOps: memory });
    await adapter.project(replay, { id: "b1", nodeId: f.node.id, tmuxSession: "s", tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project" });
    expect(memory._store["/project/.claude/agents/rev.md"]).toBe("stock rev");
    expect(memory._store["/project/.claude/agents/local-builder-rev.md"]).toBe("wrapper rev");
  });

  // The launch and a runtime switch both save their plan through this one function, so neither can leave a property out alone.
  it("the one serializer the launch and a runtime switch share keeps the file name and the follow-source choice, and leaves absent ones absent", () => {
    const base = { category: "subagent" as const, effectiveId: "rev", sourceSpec: "local-builder", sourcePath: "/a", resourcePath: "other/rev.md", absolutePath: "/a/other/rev.md", classification: "safe_projection" as const };
    expect(savedProjectionEntry({ ...base, fileName: "local-builder-rev.md", onRestore: "follow_source" })).toEqual({
      category: "subagent", effectiveId: "rev", sourceSpec: "local-builder", sourcePath: "/a", resourcePath: "other/rev.md", absolutePath: "/a/other/rev.md",
      resourceType: undefined, mergeStrategy: undefined, target: undefined, fileName: "local-builder-rev.md", onRestore: "follow_source",
    });
    expect(Object.keys(savedProjectionEntry(base))).not.toEqual(expect.arrayContaining(["fileName", "onRestore"]));
  });
});
