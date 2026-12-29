// What each agent is for: a seat's node carries `agentSummary`, one person-facing line from its resolved agent spec's
// `summary`, else its selected profile's, else null (never `description`). These read it the way a person's tools do,
// from the node list (GET /api/rigs/<id>/nodes) and the node detail (GET /api/rigs/<id>/nodes/<logicalId>), and check
// the two always agree.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { createFullTestDb, createTestApp, migrationsForFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { getNodeDetail, getNodeInventory } from "../src/domain/node-inventory.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";

const ROOT = "/project/rigs/summary";
const AGENT = `${ROOT}/agents/builder/agent.yaml`;

function agentYaml(opts: { summary?: string; description?: string; profileSummary?: string; profileDescription?: string } = {}): string {
  return [
    "name: builder",
    'version: "1.0.0"',
    ...(opts.summary !== undefined ? [`summary: ${JSON.stringify(opts.summary)}`] : []),
    ...(opts.description !== undefined ? [`description: ${JSON.stringify(opts.description)}`] : []),
    "resources:",
    "  skills: []",
    "profiles:",
    "  default:",
    ...(opts.profileSummary !== undefined ? [`    summary: ${JSON.stringify(opts.profileSummary)}`] : []),
    ...(opts.profileDescription !== undefined ? [`    description: ${JSON.stringify(opts.profileDescription)}`] : []),
    "    uses:",
    "      skills: []",
  ].join("\n");
}

function rigSpec(name: string, label?: string): Record<string, unknown> {
  return {
    version: "0.2", name,
    pods: [{ id: "dev", label: "Dev", members: [{ id: "builder", ...(label !== undefined ? { label } : {}), agent_ref: "local:agents/builder", profile: "default", runtime: "claude-code", cwd: "." }], edges: [] }],
    edges: [],
  };
}

function readyAdapter(): RuntimeAdapter {
  return {
    runtime: "claude-code",
    listInstalled: vi.fn(async () => []),
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
    checkReady: vi.fn(async () => ({ ready: true })),
    launchHarness: vi.fn(async () => ({ ok: true as const })),
  } as unknown as RuntimeAdapter;
}

let dir: string;
let db: Database.Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-summary-"));
  db = createDb(join(dir, "d.sqlite"));
  migrate(db, migrationsForFullTestDb);
});
afterEach(() => {
  if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

function fixture(yaml: string, opts: { label?: string } = {}) {
  const files: Record<string, string> = { [AGENT]: yaml };
  const fsOps = {
    readFile: (p: string) => { if (p in files) return files[p]!; throw new Error(`Not found: ${p}`); },
    exists: (p: string) => p in files,
  };
  const setup = createTestApp(db, { adapters: { "claude-code": readyAdapter() }, podInstantiatorFsOps: fsOps });
  const spec = rigSpec("summary-rig", opts.label);
  const materialize = async () => {
    const outcome = await setup.podInstantiator.materializeStructured(spec, ROOT);
    if (!outcome.ok) throw new Error(`materialize failed: ${JSON.stringify(outcome)}`);
    const node = setup.rigRepo.getRig(outcome.result.rigId)!.nodes.find((n) => n.logicalId === "dev.builder")!;
    return { rigId: outcome.result.rigId, nodeId: node.id };
  };
  // The materialized seat's launch from its spec (launchBinding), which resolves the agent spec again each time.
  const launch = async (seat: { rigId: string; nodeId: string }) => {
    const normalized = RigSpecSchema.normalize(spec);
    const pod = normalized.pods[0]!;
    const launched = await setup.podInstantiator.launchBinding({
      rigId: seat.rigId, rigSpec: normalized, rigRoot: ROOT, pod, member: pod.members[0]!, qualifiedId: "dev.builder", nodeId: seat.nodeId,
    });
    expect(launched.status, JSON.stringify(launched)).toBe("launched");
  };
  // A fresh relaunch of the stopped seat from its saved launch recipe (launchPersistedFresh, a restore's fresh launch),
  // which reads the agent spec from disk again.
  const relaunch = async (seat: { rigId: string; nodeId: string }) => {
    for (const session of setup.sessionRegistry.getSessionsForRig(seat.rigId)) {
      setup.sessionRegistry.markDetached(session.id);
      setup.sessionRegistry.clearBinding(session.nodeId);
    }
    const tmux = setup.tmuxAdapter as unknown as Record<string, unknown>;
    tmux["startServer"] = vi.fn(async () => {});
    tmux["probeSession"] = vi.fn(async () => ({ state: "absent" as const }));
    const outcome = await setup.podInstantiator.launchPersistedFresh(seat.rigId, seat.nodeId);
    expect(outcome.status, JSON.stringify(outcome)).toBe("launched");
  };
  // What the list and the detail say; they must agree.
  const seen = async (rigId: string): Promise<string | null> => {
    const list = await (await setup.app.request(`/api/rigs/${rigId}/nodes`)).json() as Array<Record<string, unknown>>;
    const fromList = list.find((n) => n["logicalId"] === "dev.builder")!;
    const fromDetail = await (await setup.app.request(`/api/rigs/${rigId}/nodes/${encodeURIComponent("dev.builder")}`)).json() as Record<string, unknown>;
    expect(fromList).toHaveProperty("agentSummary");
    expect(fromDetail["agentSummary"]).toEqual(fromList["agentSummary"]);
    return fromList["agentSummary"] as string | null;
  };
  // The member's readable name (label), as the list and the detail give it; they must agree.
  const seenLabel = async (rigId: string): Promise<string | null> => {
    const list = await (await setup.app.request(`/api/rigs/${rigId}/nodes`)).json() as Array<Record<string, unknown>>;
    const fromList = list.find((n) => n["logicalId"] === "dev.builder")!;
    const fromDetail = await (await setup.app.request(`/api/rigs/${rigId}/nodes/${encodeURIComponent("dev.builder")}`)).json() as Record<string, unknown>;
    expect(fromList).toHaveProperty("label");
    expect(fromDetail["label"]).toEqual(fromList["label"]);
    return fromList["label"] as string | null;
  };
  // rig up from the spec (instantiate: its own node creation, separate from materialize's).
  const up = async () => {
    const outcome = await setup.podInstantiator.instantiate(JSON.stringify(spec), ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    const rig = setup.rigRepo.listRigs().find((r) => r.name === "summary-rig")!;
    return { rigId: rig.id };
  };
  return { files, materialize, launch, relaunch, seen, seenLabel, up };
}

describe("agentSummary: what each agent is for, on the node list and detail", () => {
  it("shows the spec's summary, trimmed, over the profile's", async () => {
    const f = fixture(agentYaml({ summary: "  Builds the feature end to end  ", profileSummary: "Default profile", description: "A long text written for agents." }));
    const seat = await f.materialize();
    await f.launch(seat);
    expect(await f.seen(seat.rigId)).toBe("Builds the feature end to end");
  });

  it("shows the selected profile's summary when the spec has none", async () => {
    const f = fixture(agentYaml({ profileSummary: "Reviews each change before it merges" }));
    const seat = await f.materialize();
    await f.launch(seat);
    expect(await f.seen(seat.rigId)).toBe("Reviews each change before it merges");
  });

  it("is null when neither declares one, and never uses description", async () => {
    const f = fixture(agentYaml({ description: "A long text written for agents.", profileDescription: "Profile text for agents." }));
    const seat = await f.materialize();
    await f.launch(seat);
    expect(await f.seen(seat.rigId)).toBeNull();
  });

  it("treats a blank summary as none", async () => {
    const f = fixture(agentYaml({ summary: "   ", profileSummary: "Keeps the docs current" }));
    const seat = await f.materialize();
    await f.launch(seat);
    expect(await f.seen(seat.rigId)).toBe("Keeps the docs current");
  });

  it("is null for a seat that hasn't launched yet, as its resolved spec is", async () => {
    const f = fixture(agentYaml({ summary: "Builds the feature" }));
    const seat = await f.materialize();
    expect(await f.seen(seat.rigId)).toBeNull();
  });

  it("follows a changed spec at the next fresh launch, and a removed summary is cleared", async () => {
    const f = fixture(agentYaml({ summary: "First line" }));
    const seat = await f.materialize();
    await f.launch(seat);
    expect(await f.seen(seat.rigId)).toBe("First line");

    f.files[AGENT] = agentYaml({ summary: "Second line" });
    expect(await f.seen(seat.rigId)).toBe("First line"); // the running seat keeps what it launched with
    await f.relaunch(seat);
    expect(await f.seen(seat.rigId)).toBe("Second line");

    f.files[AGENT] = agentYaml({ profileSummary: "Now the profile's" });
    await f.relaunch(seat);
    expect(await f.seen(seat.rigId)).toBe("Now the profile's");

    f.files[AGENT] = agentYaml({ description: "Only a description now." });
    await f.relaunch(seat);
    expect(await f.seen(seat.rigId)).toBeNull();
  });
});

describe("agentSummary for older nodes", () => {
  it("reads null for a node that has none stored, without inventing text", () => {
    const older = createFullTestDb();
    try {
      const repo = new RigRepository(older);
      const rig = repo.createRig("older-rig");
      repo.addNode(rig.id, "dev.builder", { runtime: "claude-code", cwd: "/w", resolvedSpecName: "builder", resolvedSpecVersion: "1.0.0", resolvedSpecHash: "sha256:x" });
      expect(getNodeInventory(older, rig.id)[0]!.agentSummary).toBeNull();
      expect(getNodeDetail(older, rig.id, "dev.builder")!.agentSummary).toBeNull();
    } finally { older.close(); }
  });

  it("reads null on a database from before the column, where nothing is stored", () => {
    const older = createFullTestDb();
    try {
      older.exec("ALTER TABLE nodes DROP COLUMN agent_summary");
      const repo = new RigRepository(older);
      const rig = repo.createRig("pre-column-rig");
      const node = repo.addNode(rig.id, "dev.builder", { runtime: "claude-code", cwd: "/w", agentSummary: "Builds the feature" });
      expect(repo.setNodeAgentSummary(node.id, "Builds the feature")).toBe(false);
      expect(getNodeInventory(older, rig.id)[0]!.agentSummary).toBeNull();
      expect(getNodeDetail(older, rig.id, "dev.builder")!.agentSummary).toBeNull();
    } finally { older.close(); }
  });
});

// The member's readable name: a rig spec member's `label:` (for example "Chief of staff"), stored on the node when it's created.
describe("label: the member's readable name, on the node list and detail", () => {
  it("a member's label is on the list and the detail as written", async () => {
    const f = fixture(agentYaml({ summary: "Keeps the team's work moving" }), { label: "Chief of staff" });
    const seat = await f.materialize();
    expect(await f.seenLabel(seat.rigId)).toBe("Chief of staff");
  });

  it("a member without a label reads null", async () => {
    const f = fixture(agentYaml());
    const seat = await f.materialize();
    expect(await f.seenLabel(seat.rigId)).toBeNull();
  });

  it("rig up from the spec stores it too", async () => {
    const f = fixture(agentYaml(), { label: "Organizer" });
    const rig = await f.up();
    expect(await f.seenLabel(rig.rigId)).toBe("Organizer");
  });

  it("a launch and a fresh relaunch keep it", async () => {
    const f = fixture(agentYaml(), { label: "Chief of staff" });
    const seat = await f.materialize();
    await f.launch(seat);
    expect(await f.seenLabel(seat.rigId)).toBe("Chief of staff");
    await f.relaunch(seat);
    expect(await f.seenLabel(seat.rigId)).toBe("Chief of staff");
  });
});
