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
    readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[p] = c; },
    exists: (p: string) => p in store,
    mkdirp: () => {},
    copyFile: () => {},
    listFiles: (dir: string) => Object.keys(store).filter((k) => k.startsWith(dir + "/")).map((k) => k.slice(dir.length + 1)),
    _store: store,
  } as ClaudeAdapterFsOps & { _store: Record<string, string> };
}

async function launchedCollidingPair() {
  const db = createFullTestDb();
  closers.push(() => db.close());
  const files: Record<string, string> = {
    [root]: "",
    [`${root}/stock/agent.yaml`]: STOCK, [`${root}/stock/agents/rev.md`]: "stock rev",
    [`${root}/agent/agent.yaml`]: WRAPPER, [`${root}/agent/other/rev.md`]: "wrapper rev",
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
