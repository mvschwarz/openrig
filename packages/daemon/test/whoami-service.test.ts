import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { snapshotsSchema } from "../src/db/migrations/004_snapshots.js";
import { checkpointsSchema } from "../src/db/migrations/005_checkpoints.js";
import { resumeMetadataSchema } from "../src/db/migrations/006_resume_metadata.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { discoverySchema } from "../src/db/migrations/012_discovery.js";
import { discoveryFkFix } from "../src/db/migrations/013_discovery_fk_fix.js";
import { agentspecRebootSchema } from "../src/db/migrations/014_agentspec_reboot.js";
import { podNamespaceSchema } from "../src/db/migrations/017_pod_namespace.js";
import { externalCliAttachmentSchema } from "../src/db/migrations/019_external_cli_attachment.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { WhoamiService, ROSTER_BUILDING_NOTE } from "../src/domain/whoami-service.js";
import { markRigBuilding, unmarkRigBuilding } from "../src/domain/rigs-being-built.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { closeEndedNetworkInstructions, NETWORK_INSTRUCTIONS_TAG, networkInstructionsKey } from "../src/domain/network/network-instructions.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";

function setupDb(): Database.Database {
  return createFullTestDb();
}

describe("WhoamiService", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let transcriptStore: TranscriptStore;
  let svc: WhoamiService;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    transcriptStore = new TranscriptStore({ transcriptsRoot: "/tmp/transcripts", enabled: true });
    svc = new WhoamiService({ db, rigRepo, sessionRegistry, transcriptStore });
  });

  afterEach(() => { db.close(); });

  function seedRig() {
    const rig = rigRepo.createRig("my-rig");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-dev", rig.id, "dev", "Development");
    const nodeA = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code", label: "Implementer", podId: "pod-dev" });
    const nodeB = rigRepo.addNode(rig.id, "dev.qa", { role: "reviewer", runtime: "codex", label: "QA", podId: "pod-dev" });
    rigRepo.addEdge(rig.id, nodeA.id, nodeB.id, "delegates_to");

    const sessA = sessionRegistry.registerSession(nodeA.id, "dev-impl@my-rig");
    sessionRegistry.updateStatus(sessA.id, "running");
    sessionRegistry.updateBinding(nodeA.id, { tmuxSession: "dev-impl@my-rig" });

    const sessB = sessionRegistry.registerSession(nodeB.id, "dev-qa@my-rig");
    sessionRegistry.updateStatus(sessB.id, "running");
    sessionRegistry.updateBinding(nodeB.id, { tmuxSession: "dev-qa@my-rig" });

    return { rig, nodeA, nodeB, sessA, sessB };
  }

  it("resolve by nodeId returns full identity including memberLabel, peers, edges", () => {
    const { nodeA } = seedRig();
    const result = svc.resolve({ nodeId: nodeA.id });

    expect(result).not.toBeNull();
    expect(result!.resolvedBy).toBe("node_id");
    expect(result!.identity.logicalId).toBe("dev.impl");
    expect(result!.identity.memberId).toBe("impl");
    expect(result!.identity.memberLabel).toBe("Implementer");
    expect(result!.identity.podNamespace).toBe("dev");
    expect(result!.identity.sessionName).toBe("dev-impl@my-rig");
    expect(result!.identity.runtime).toBe("claude-code");
    expect(result!.identity.rigName).toBe("my-rig");
  });

  it("resolve by sessionName returns same result", () => {
    seedRig();
    const result = svc.resolve({ sessionName: "dev-impl@my-rig" });

    expect(result).not.toBeNull();
    expect(result!.resolvedBy).toBe("session_name");
    expect(result!.identity.logicalId).toBe("dev.impl");
  });

  it("edges classified correctly as outgoing/incoming relative to queried node", () => {
    const { nodeA } = seedRig();
    const result = svc.resolve({ nodeId: nodeA.id });

    // nodeA delegates_to nodeB → outgoing from A's perspective
    expect(result!.edges.outgoing).toHaveLength(1);
    expect(result!.edges.outgoing[0]!.kind).toBe("delegates_to");
    expect(result!.edges.outgoing[0]!.to.logicalId).toBe("dev.qa");
    expect(result!.edges.incoming).toHaveLength(0);
  });

  it("projects local-node escalation edges but omits deferred address targets", () => {
    const { rig, nodeA, nodeB } = seedRig();
    const otherRig = rigRepo.createRig("other-rig");
    rigRepo.addNode(otherRig.id, "review.lead", { runtime: "codex" });
    rigRepo.addEdge(rig.id, nodeA.id, nodeB.id, "escalates_to");
    rigRepo.addEdge(rig.id, nodeA.id, "review-lead@other-rig", "escalates_to");
    rigRepo.addEdge(rig.id, nodeA.id, "dev-qa@my-rig", "escalates_to");

    const result = svc.resolve({ nodeId: nodeA.id });

    expect(rigRepo.getRig(rig.id)!.edges.filter(edge => edge.kind === "escalates_to")).toHaveLength(3);
    expect(result!.edges.outgoing.filter(edge => edge.kind === "escalates_to")).toEqual([
      { kind: "escalates_to", to: { logicalId: "dev.qa", sessionName: "dev-qa@my-rig" } },
    ]);
  });

  it("peers list excludes the queried node itself, uses current sessions", () => {
    const { nodeA } = seedRig();
    const result = svc.resolve({ nodeId: nodeA.id });

    expect(result!.peers).toHaveLength(1);
    expect(result!.peers[0]!.logicalId).toBe("dev.qa");
    expect(result!.peers[0]!.sessionName).toBe("dev-qa@my-rig");
    expect(result!.peers[0]!.podNamespace).toBe("dev");
    // Should NOT include self
    expect(result!.peers.find((p) => p.logicalId === "dev.impl")).toBeUndefined();
  });

  // OPR.99.0.6.1 — the peers[] roster contract, stated and asserted.
  it("peers[] is the same-rig roster excluding self, independent of directional edges (the contract)", () => {
    const { rig, nodeA } = seedRig();
    // A third node with NO edge to/from the queried node: still a peer.
    rigRepo.addNode(rig.id, "dev.unedged", { role: "worker", runtime: "terminal", podId: "pod-dev" });

    const result = svc.resolve({ nodeId: nodeA.id });

    const peerIds = result!.peers.map((p) => p.logicalId).sort();
    expect(peerIds).toEqual(["dev.qa", "dev.unedged"]);
    // dev.unedged has no directional relationship to dev.impl - membership in
    // peers[] is roster-based, not edge-based.
    expect(result!.edges.outgoing.find((e) => e.to.logicalId === "dev.unedged")).toBeUndefined();
    expect(result!.edges.incoming.find((e) => e.from.logicalId === "dev.unedged")).toBeUndefined();
    // Shape compat: the peer entry keys are unchanged (no rename/removal).
    expect(Object.keys(result!.peers[0]!).sort()).toEqual(
      ["logicalId", "memberId", "podId", "podNamespace", "runtime", "sessionName"],
    );
  });

  it("result carries the additive peersNote stating the corrected meaning", () => {
    const { nodeA } = seedRig();
    const result = svc.resolve({ nodeId: nodeA.id });

    expect(result!.peersNote).toContain("roster excluding self");
    expect(result!.peersNote).toContain("edges");
    expect(result!.peersNote).toContain("rig ps --nodes");
  });

  it("emits NO roster/podRoster field (advisor ruling: peers[] already IS the roster)", () => {
    const { nodeA } = seedRig();
    const result = svc.resolve({ nodeId: nodeA.id }) as unknown as Record<string, unknown>;

    expect(result["roster"]).toBeUndefined();
    expect(result["podRoster"]).toBeUndefined();
  });

  // #2871: the building state belongs to the rig being built, by id, never to another rig with the same name.
  it("only the rig being built says so; a running rig with the same name answers as before", () => {
    const { nodeA } = seedRig();
    const newRig = rigRepo.createRig("my-rig");
    const newNode = rigRepo.addNode(newRig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    markRigBuilding(db, newRig.id);

    const running = svc.resolve({ nodeId: nodeA.id })!;
    expect(running).not.toHaveProperty("rosterState");
    expect(running.peersNote).toBe("peers = this rig's roster excluding self (no edge filter); edges = directional relationships; use `rig ps --nodes` for node inventory including self + live state");

    const building = svc.resolve({ nodeId: newNode.id })!;
    expect(building.rosterState).toBe("building");
    expect(building.peersNote.startsWith(ROSTER_BUILDING_NOTE)).toBe(true);

    unmarkRigBuilding(db, newRig.id);
    expect(svc.resolve({ nodeId: newNode.id })).not.toHaveProperty("rosterState");
  });

  it("unknown nodeId returns null", () => {
    seedRig();
    const result = svc.resolve({ nodeId: "nonexistent" });
    expect(result).toBeNull();
  });

  it("session name matching multiple rigs returns ambiguous error", () => {
    // Create two rigs with same session name
    const rig1 = rigRepo.createRig("rig-a");
    const node1 = rigRepo.addNode(rig1.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node1.id, "dev-impl@shared");

    const rig2 = rigRepo.createRig("rig-b");
    const node2 = rigRepo.addNode(rig2.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node2.id, "dev-impl@shared");

    expect(() => svc.resolve({ sessionName: "dev-impl@shared" })).toThrow(/ambiguous/i);
  });

  it("resolve surfaces external_cli attachment type and external session name", () => {
    const rig = rigRepo.createRig("rigged-buildout");
    const node = rigRepo.addNode(rig.id, "orch1.lead", { role: "orchestrator", runtime: "claude-code" });
    sessionRegistry.registerClaimedSession(node.id, "orch1-lead@rigged-buildout");
    sessionRegistry.updateBinding(node.id, {
      attachmentType: "external_cli",
      externalSessionName: "orch1-lead@rigged-buildout",
    });

    const result = svc.resolve({ nodeId: node.id });

    expect(result).not.toBeNull();
    expect(result!.identity.attachmentType).toBe("external_cli");
    expect(result!.identity.sessionName).toBe("orch1-lead@rigged-buildout");
  });

  it("resolve returns null session and no transcript affordances for an unbound node", () => {
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", {
      role: "worker",
      runtime: "claude-code",
    });

    const result = svc.resolve({ nodeId: node.id });

    expect(result).not.toBeNull();
    expect(result!.identity.sessionName).toBeNull();
    expect(result!.transcript.enabled).toBe(false);
    expect(result!.transcript.path).toBeNull();
    expect(result!.transcript.tailCommand).toBeNull();
    expect(result!.transcript.grepCommand).toBeNull();
    expect(result!.commands.sendExamples).toEqual([]);
    expect(result!.commands.captureExamples).toEqual([]);
  });

  // --- PL-012 Token / Context Usage Surface v0: runtimeContext block ---

  it("PL-012: claude-code seat surfaces runtimeContext with resumeToken from sessions table", () => {
    const { nodeA, sessA } = seedRig();
    db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run("claude-resume-abc", sessA.id);
    const result = svc.resolve({ nodeId: nodeA.id });
    expect(result).not.toBeNull();
    expect(result!.runtimeContext).not.toBeNull();
    expect(result!.runtimeContext?.runtime).toBe("claude-code");
    if (result!.runtimeContext?.runtime === "claude-code") {
      expect(result!.runtimeContext.resumeToken).toBe("claude-resume-abc");
    }
  });

  it("PL-012: codex seat with no captured thread surfaces threadId null", () => {
    const { nodeB } = seedRig();
    const result = svc.resolve({ nodeId: nodeB.id });
    expect(result).not.toBeNull();
    expect(result!.runtimeContext?.runtime).toBe("codex");
    if (result!.runtimeContext?.runtime === "codex") {
      expect(result!.runtimeContext.threadId).toBeNull();
      expect(result!.runtimeContext.conversationId).toBeNull();
    }
  });

  it("#122: codex seat surfaces its captured thread id from the stored resume token", () => {
    const { nodeB, sessB } = seedRig();
    sessionRegistry.updateResumeToken(sessB.id, "codex_id", "019a-codex-thread");
    const result = svc.resolve({ nodeId: nodeB.id });
    expect(result!.runtimeContext?.runtime).toBe("codex");
    if (result!.runtimeContext?.runtime === "codex") {
      expect(result!.runtimeContext.threadId).toBe("019a-codex-thread");
      expect(result!.runtimeContext.conversationId).toBeNull();
    }
  });

  it("#122: codex seat keeps threadId null for an unverified resume attempt or a failed probe", () => {
    const { nodeB, sessB } = seedRig();
    sessionRegistry.recordResumeAttempt(sessB.id, "codex_id", "019a-attempted");
    const attempted = svc.resolve({ nodeId: nodeB.id });
    expect(attempted!.runtimeContext?.runtime).toBe("codex");
    if (attempted!.runtimeContext?.runtime === "codex") {
      expect(attempted!.runtimeContext.threadId).toBeNull();
    }

    sessionRegistry.markResumeProbeResult(sessB.id, "not_resumable");
    const failed = svc.resolve({ nodeId: nodeB.id });
    if (failed!.runtimeContext?.runtime === "codex") {
      expect(failed!.runtimeContext.threadId).toBeNull();
    }
  });

  it("PL-012: terminal runtime surfaces null runtimeContext (no conversation)", () => {
    const rig = rigRepo.createRig("term-rig");
    const node = rigRepo.addNode(rig.id, "tools.shell", { role: "worker", runtime: "terminal", label: "Shell" });
    const result = svc.resolve({ nodeId: node.id });
    expect(result).not.toBeNull();
    expect(result!.runtimeContext).toBeNull();
  });

  it("PL-012: unknown runtime surfaces null runtimeContext (honest degradation)", () => {
    const rig = rigRepo.createRig("future-rig");
    const node = rigRepo.addNode(rig.id, "future.experimental", { role: "worker", runtime: "future-runtime-xyz", label: "Future" });
    const result = svc.resolve({ nodeId: node.id });
    expect(result).not.toBeNull();
    expect(result!.runtimeContext).toBeNull();
  });

  // --- OPR.0.4.0.27 AC-4: compact skips the contextUsage/runtimeContext compute ---

  const sampleContextUsage = {
    availability: "known",
    totalInputTokens: 10,
    totalOutputTokens: 5,
    sampledAt: "2026-06-20T00:00:00Z",
  };

  it("AC-4: compact resolve does NOT call the contextUsageStore lookup and omits contextUsage/runtimeContext", () => {
    const getForNode = vi.fn(() => sampleContextUsage as never);
    const svcWithCtx = new WhoamiService({ db, rigRepo, sessionRegistry, transcriptStore, contextUsageStore: { getForNode } as never });
    const { nodeA } = seedRig();

    const result = svcWithCtx.resolve({ nodeId: nodeA.id, compact: true });

    expect(result).not.toBeNull();
    // The look-above win: the per-call contextUsageStore lookup is never performed.
    expect(getForNode).not.toHaveBeenCalled();
    expect(result!.contextUsage).toBeUndefined();
    expect(result!.runtimeContext).toBeUndefined();
  });

  it("AC-4 back-compat: full (no compact) performs the contextUsage lookup and builds runtimeContext", () => {
    const getForNode = vi.fn(() => sampleContextUsage as never);
    const svcWithCtx = new WhoamiService({ db, rigRepo, sessionRegistry, transcriptStore, contextUsageStore: { getForNode } as never });
    const { nodeA } = seedRig();

    const result = svcWithCtx.resolve({ nodeId: nodeA.id });

    expect(result).not.toBeNull();
    expect(getForNode).toHaveBeenCalledTimes(1);
    expect(result!.contextUsage).toEqual(sampleContextUsage);
    // nodeA is claude-code -> runtimeContext is built (not skipped).
    expect(result!.runtimeContext).not.toBeNull();
    expect(result!.runtimeContext?.runtime).toBe("claude-code");
  });

  // A connected seat is told so: the binding id, its address on the network, its connection and network (once the hub
  // has said them), and the hub, query hidden; not the peer list.
  function bind(nodeId: string, id: string, state: "active" | "revoked" | "disconnected", hubUrl = "https://hub.example/mcp?key=secret",
    ids: { connection: string | null; network: string | null } = { connection: `con_${id.slice(-2)}`, network: "net7f3a9c" }) {
    db.prepare(`INSERT INTO network_bindings (id, node_id, local_session, hub_url, hub_seat, connection_id, network_id, state, created_at, updated_at)
      VALUES (?, ?, 'dev-impl@my-rig', ?, 'dev-impl@my-rig@host-1a2b3c4d', ?, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`)
      .run(id, nodeId, hubUrl, ids.connection, ids.network, state);
  }

  it("names the seat's active network binding in its identity: its address, connection and network, with the hub's query hidden", () => {
    const { nodeA, nodeB } = seedRig();
    bind(nodeA.id, "netb-00000000000000000001", "disconnected");
    bind(nodeA.id, "netb-00000000000000000002", "active");
    expect(svc.resolve({ nodeId: nodeA.id })!.identity.networkBinding).toEqual({
      id: "netb-00000000000000000002", hubSeat: "dev-impl@my-rig@host-1a2b3c4d", connection: "con_02", network: "net7f3a9c",
      hubUrl: "https://hub.example/mcp (query hidden)", requestExample: "rig network request <peer> --id <request-id> --body-file <file>" });
    // A seat with no binding, or only an ended one, has no networkBinding key at all.
    expect(svc.resolve({ nodeId: nodeB.id })!.identity).not.toHaveProperty("networkBinding");
    db.prepare("UPDATE network_bindings SET state = 'revoked' WHERE id = 'netb-00000000000000000002'").run();
    expect(svc.resolve({ nodeId: nodeA.id })!.identity).not.toHaveProperty("networkBinding");
  });

  it("names the standing instructions OpenRig gave the seat for its network, so it can read them again", () => {
    const { nodeA } = seedRig();
    bind(nodeA.id, "netb-00000000000000000003", "active");
    expect(svc.resolve({ nodeId: nodeA.id })!.identity.networkBinding).not.toHaveProperty("instructions");
    const key = networkInstructionsKey({ nodeId: nodeA.id, connectionId: "con_03", networkId: "net7f3a9c" })!;
    const notice = (id: string, at: string) => db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, tags)
      VALUES (?, ?, ?, 'daemon@kernel', 'dev-impl@my-rig', 'pending', 'Standing instructions', ?)`).run(id, at, at,
      JSON.stringify([NETWORK_INSTRUCTIONS_TAG, "network-binding:netb-00000000000000000003"]));
    notice(`${key}-00000001`, "2026-01-02T00:00:00.000Z");
    notice(`${key}-00000002`, "2026-01-03T00:00:00.000Z");
    // The latest one; red before: whoami named none.
    expect(svc.resolve({ nodeId: nodeA.id })!.identity.networkBinding).toMatchObject({ id: "netb-00000000000000000003", instructions: `${key}-00000002` });
  });

  it("names no standing instructions while the only notice for the connection closed when an earlier binding ended; one the seat closed itself stays named", async () => {
    const { nodeA } = seedRig();
    const ids = { connection: "con_04", network: "net7f3a9c" };
    const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const key = networkInstructionsKey({ nodeId: nodeA.id, connectionId: ids.connection, networkId: ids.network })!;
    const give = (id: string, binding: string) => queueRepo.create({ qitemId: id, sourceSession: "daemon@kernel", destinationSession: "dev-impl@my-rig",
      body: "Standing instructions", tags: [NETWORK_INSTRUCTIONS_TAG, `network-binding:${binding}`], nudge: false });
    // An earlier binding on the same seat, connection and network had a notice, which closed when that binding ended.
    bind(nodeA.id, "netb-00000000000000000004", "disconnected", undefined, ids);
    await give(`${key}-00000001`, "netb-00000000000000000004");
    expect(closeEndedNetworkInstructions({ db, queueRepo }, { id: "netb-00000000000000000004", nodeId: nodeA.id, connectionId: ids.connection,
      networkId: ids.network, state: "disconnected", awaitingReconnectAt: null } as never)).toBeNull();
    expect(queueRepo.getById(`${key}-00000001`)).toMatchObject({ state: "done", closureReason: "canceled" });
    // The later binding, before its first pass gives its own: none named. Red before: whoami named the closed one.
    bind(nodeA.id, "netb-00000000000000000005", "active", undefined, ids);
    expect(svc.resolve({ nodeId: nodeA.id })!.identity.networkBinding).not.toHaveProperty("instructions");
    // Its own notice, which the seat read and closed itself, stays named.
    await give(`${key}-00000002`, "netb-00000000000000000005");
    queueRepo.update({ qitemId: `${key}-00000002`, actorSession: "dev-impl@my-rig", state: "done", closureReason: "no-follow-on", resolution: "Read." });
    expect(svc.resolve({ nodeId: nodeA.id })!.identity.networkBinding).toMatchObject({ id: "netb-00000000000000000005", instructions: `${key}-00000002` });
  });

  it("names only the notice given to this binding: a later binding on the same connection has none until its own, even when the seat read the earlier one", async () => {
    const { nodeA } = seedRig();
    const ids = { connection: "con_06", network: "net7f3a9c" };
    const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const key = networkInstructionsKey({ nodeId: nodeA.id, connectionId: ids.connection, networkId: ids.network })!;
    const give = (id: string, binding: string) => queueRepo.create({ qitemId: id, sourceSession: "daemon@kernel", destinationSession: "dev-impl@my-rig",
      body: "Standing instructions", tags: [NETWORK_INSTRUCTIONS_TAG, `network-binding:${binding}`], nudge: false });
    // The earlier binding's notice, which the seat read and closed; then that binding ended.
    bind(nodeA.id, "netb-00000000000000000006", "disconnected", undefined, ids);
    await give(`${key}-00000001`, "netb-00000000000000000006");
    queueRepo.update({ qitemId: `${key}-00000001`, actorSession: "dev-impl@my-rig", state: "done", closureReason: "no-follow-on", resolution: "Read." });
    // The later binding on the same connection, before its first pass: none. Red before: whoami named the earlier one's.
    bind(nodeA.id, "netb-00000000000000000007", "active", undefined, ids);
    expect(svc.resolve({ nodeId: nodeA.id })!.identity.networkBinding).not.toHaveProperty("instructions");
    await give(`${key}-00000002`, "netb-00000000000000000007");
    expect(svc.resolve({ nodeId: nodeA.id })!.identity.networkBinding).toMatchObject({ id: "netb-00000000000000000007", instructions: `${key}-00000002` });
  });

  it("a binding still waiting for the hub's ids says so with a null connection and network", () => {
    const { nodeA } = seedRig();
    bind(nodeA.id, "netb-00000000000000000005", "active", "https://hub.example/mcp", { connection: null, network: null });
    expect(svc.resolve({ nodeId: nodeA.id })!.identity.networkBinding).toMatchObject({
      id: "netb-00000000000000000005", hubSeat: "dev-impl@my-rig@host-1a2b3c4d", connection: null, network: null, hubUrl: "https://hub.example/mcp" });
  });

  it("hides a hub URL's fragment as well as its query, since whoami lands in transcripts", () => {
    const { nodeA, nodeB } = seedRig();
    bind(nodeA.id, "netb-00000000000000000003", "active", "https://hub.example/mcp#key=secret");
    bind(nodeB.id, "netb-00000000000000000004", "active", "https://hub.example/mcp?key=secret#also=secret");
    expect(svc.resolve({ nodeId: nodeA.id })!.identity.networkBinding!.hubUrl).toBe("https://hub.example/mcp (fragment hidden)");
    expect(svc.resolve({ nodeId: nodeB.id })!.identity.networkBinding!.hubUrl).toBe("https://hub.example/mcp (query and fragment hidden)");
    expect(JSON.stringify([svc.resolve({ nodeId: nodeA.id }), svc.resolve({ nodeId: nodeB.id })])).not.toContain("secret");
  });

  it("reads no binding from a database that predates the network connector", () => {
    const { nodeA } = seedRig();
    db.pragma("foreign_keys = OFF");
    db.exec("DROP TABLE network_bindings");
    expect(svc.resolve({ nodeId: nodeA.id })!.identity).not.toHaveProperty("networkBinding");
  });
});
