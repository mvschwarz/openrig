import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { ClaimService } from "../src/domain/claim-service.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { openHandoverAttempt } from "../src/domain/seat-handover-attempts.js";
import { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { SEAT_HANDOVER_SOURCE_CAPABILITIES } from "../src/domain/seat-handover-planner.js";
import { ROUTE_DECLARATIONS } from "../src/domain/connection-contract.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { observeCodexSandbox } from "../src/domain/permission-drift.js";
import { buildRebuildPrimingChain } from "../src/domain/rebuild-priming-chain.js";
import { listRecapChain, snapshotRecapHistory, retireRebuildRecapHistory, writeSeatRecap } from "../src/domain/context-packs/seat-recap-store.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync, utimesSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// OPR.0.5.5.5 (05-handover-sources-real) — fork/rebuild handover sources EXECUTE
// the plan they print. The v0 B3 refusal (`source_not_supported`) is replaced by
// real execution: fork carries incumbent context through the native-fork launch
// seam (launchHarness forkSource), rebuild primes a fresh successor from the
// seat's durable artifact chain and records exactly what it found. Every pin
// here runs the REAL service path over a real DB — fakes only at tmux/adapter.
describe("SeatHandoverService source execution (OPR.0.5.5.5)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let discoveryRepo: DiscoveryRepository;
  let eventBus: EventBus;
  let hasSession: ReturnType<typeof vi.fn>;
  let createSession: ReturnType<typeof vi.fn>;
  let listPanes: ReturnType<typeof vi.fn>;
  let killSession: ReturnType<typeof vi.fn>;
  let respawnPane: ReturnType<typeof vi.fn>;
  let setRemainOnExit: ReturnType<typeof vi.fn>;
  let signalPaneProcess: ReturnType<typeof vi.fn>;
  let isPaneDead: ReturnType<typeof vi.fn>;
  let sendText: ReturnType<typeof vi.fn>;
  let sendKeys: ReturnType<typeof vi.fn>;
  let capturePaneScreen: ReturnType<typeof vi.fn>;
  let launchHarness: ReturnType<typeof vi.fn>;
  let checkReady: ReturnType<typeof vi.fn>;
  let readSidecar: ReturnType<typeof vi.fn>;
  let captureCodexThreadId: ReturnType<typeof vi.fn>;
  let getDefaultShell: ReturnType<typeof vi.fn>;
  let getPaneCommand: ReturnType<typeof vi.fn>;
  let rebuildChain: ReturnType<typeof vi.fn>;
  let artifactExists: ReturnType<typeof vi.fn>;
  let service: SeatHandoverService;
  const getSessionEnv = vi.fn<TmuxAdapter["getSessionEnv"]>();

  beforeEach(() => {
    vi.stubEnv("OPENRIG_OUTPUT_REBUILD_RECAPS", "3");
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    discoveryRepo = new DiscoveryRepository(db);
    eventBus = new EventBus(db);
    hasSession = vi.fn(async () => true);
    createSession = vi.fn(async () => ({ ok: true }));
    listPanes = vi.fn(async () => [{ id: "%9", index: 0, cwd: "/project", width: 80, height: 24, active: true }]);
    killSession = vi.fn(async () => ({ ok: true }));
    respawnPane = vi.fn(async () => ({ ok: true }));
    setRemainOnExit = vi.fn(async () => ({ ok: true }));
    signalPaneProcess = vi.fn(async () => ({ ok: true }));
    isPaneDead = vi.fn(async () => true);
    sendText = vi.fn(async () => ({ ok: true }));
    sendKeys = vi.fn(async () => ({ ok: true }));
    capturePaneScreen = vi.fn(async () => "predecessor screen tail");
    launchHarness = vi.fn(async () => ({
      ok: true,
      resumeToken: "post-launch-tok",
      resumeType: "codex_id",
      appliedLaunch: observeCodexSandbox(" -s workspace-write"),
    }));
    checkReady = vi.fn(async () => ({ ready: true }));
    readSidecar = vi.fn(() => ({ ok: true, data: { session_id: "claude-sid-123" } }));
    captureCodexThreadId = vi.fn(async () => "codex-discovered-tok");
    getDefaultShell = vi.fn(async () => "/bin/zsh");
    getPaneCommand = vi.fn(async () => "zsh");
    getSessionEnv.mockReset().mockResolvedValue(undefined);
    rebuildChain = vi.fn(() => ({
      artifacts: [
        { address: "/seats/dev-impl/RECAP.md", label: "authored recap (chain depth 2)" },
        { address: "/seats/dev-impl/LEARNED.md", label: "seat lineage lessons" },
      ],
    }));
    artifactExists = vi.fn(() => true);
    service = newService();
  });

  afterEach(() => {
    db.close();
    vi.unstubAllEnvs();
  });

  function tmux(): TmuxAdapter {
    return { hasSession, createSession, listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, sendText, sendKeys, capturePaneScreen, getDefaultShell, getPaneCommand,
      getSessionEnv, setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}) } as unknown as TmuxAdapter;
  }

  function codexAdapter(): RuntimeAdapter {
    return { runtime: "codex", launchHarness, checkReady } as unknown as RuntimeAdapter;
  }

  function newService(extra: Partial<ConstructorParameters<typeof SeatHandoverService>[0]> = {}): SeatHandoverService {
    return new SeatHandoverService({
      ...extra,
      db,
      rigRepo,
      sessionRegistry,
      discoveryRepo,
      eventBus,
      tmuxAdapter: tmux(),
      now: () => new Date("2026-04-24T18:30:00.000Z"),
      newSuccessorId: () => "01SUCCID0",
      runtimeAdapters: { codex: codexAdapter() },
      contextUsageStore: { readSidecar } as never,
      resumeTokenCapturer: { captureCodexThreadId } as never,
      rebuildPrimingResolver: rebuildChain as never,
      rebuildArtifactExists: artifactExists as never,
      readinessTimeoutMs: 50,
      sleep: async () => {},
    });
  }

  function seedSeat(opts?: { resumeToken?: string | null }) {
    const rig = rigRepo.createRig("seat-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: "/project" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@seat-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateStartupStatus(session.id, "ready", "2026-04-20T12:00:00Z");
    sessionRegistry.updateBinding(node.id, { tmuxSession: "dev-impl@seat-rig", tmuxPane: "%0" });
    if (opts?.resumeToken) {
      sessionRegistry.updateResumeToken(session.id, "codex_id", opts.resumeToken, "scrape");
    }
    return { rig, node, sessionId: session.id };
  }

  function nodeRow(nodeId: string) {
    return db.prepare("SELECT continuity_outcome, handover_result FROM nodes WHERE id = ?").get(nodeId) as Record<string, string | null>;
  }

  it("rebuild handover uses the cwd selected through set-cwd for the same seat", async () => {
    const { node, rig, sessionId } = seedSeat();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openrig-handover-cwd-")));
    const cwd = join(root, "isolated seat");
    db.prepare(`INSERT INTO node_startup_context
      (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime)
      VALUES (?, '[]', '[]', '[]', 'codex')`).run(node.id);
    const lifecycle = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux(),
      runtimeAdapters: { codex: { ...codexAdapter(),
        project: async () => ({ projected: [], skipped: [], failed: [] }),
        deliverStartup: async () => ({ delivered: 0, failed: [] }),
      } } });
    try {
      expect(await lifecycle.setCwd({ seatRef: "dev-impl@seat-rig", cwd, reason: "isolate workspace" })).toMatchObject({ ok: true });
      expect(launchHarness).not.toHaveBeenCalled();
      expect(await service.handover({ seatRef: "dev-impl@seat-rig", source: "rebuild", reason: "carry durable context" })).toMatchObject({ ok: true });
      expect(respawnPane).toHaveBeenCalledWith("%9", expect.any(String), expect.objectContaining({ cwd }));
      expect(launchHarness).toHaveBeenCalledWith(expect.objectContaining({ nodeId: node.id, cwd }), expect.any(Object));
      expect(rigRepo.getRig(rig.id)!.nodes.map(n => n.id)).toEqual([node.id]);
      expect(sessionRegistry.getSessionsForRig(rig.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: sessionId, status: "superseded" }),
      ]));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // ── Mini-req 1: FORK EXECUTES ────────────────────────────────────────────

  it("fork: executes the cutover with the incumbent's native id carried through the fork launch seam, records continuity_outcome=forked", async () => {
    const { node } = seedSeat({ resumeToken: "native-abc" });

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fork:dev-impl@seat-rig",
      operator: "orch-lead@seat-rig",
    });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    // Seat identity preserved: the successor occupies the SAME seat session name
    // (cutover-in-place), the binding moved, the seat/occupant split stays honest.
    expect(result.result).toMatchObject({
      ok: true,
      mutated: true,
      source: { mode: "fork", ref: "dev-impl@seat-rig" },
      currentStatus: { continuityOutcome: "forked", handoverResult: "complete" },
    });
    expect(nodeRow(node.id)).toEqual({ continuity_outcome: "forked", handover_result: "complete" });
    // The launch was a FORK launch: the adapter received the resolved native id,
    // never a blank fresh launch silently reported as a fork.
    const launchOpts = launchHarness.mock.calls.at(-1)?.[1];
    expect(launchOpts).toMatchObject({ forkSource: { kind: "native_id", value: "native-abc" } });
    // The NEW post-fork token (adapter result) is what commit persists — never
    // the parent's token.
    const successor = sessionRegistry.getBindingForNode(node.id);
    expect(successor?.tmuxSession).toBe("dev-impl@seat-rig");
  });

  it("fork: drops a removed key from the departing session and carries the saved value to the successor", async () => {
    const { rig } = seedSeat({ resumeToken: "native-abc" });
    rigRepo.setRigEnv(rig.id, { MODE: "new" });
    const departing: Record<string, string | undefined> = {
      OPENRIG_SEAT_ENV_KEYS: "MODE,RETIRED", MODE: "old", RETIRED: "remove me", AMBIENT: "leave me alone",
    };
    getSessionEnv.mockImplementation(async (_session, key) => departing[key]);

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig", source: "fork:dev-impl@seat-rig", reason: "changed environment",
    });

    expect(result).toMatchObject({ ok: true });
    expect(respawnPane).toHaveBeenCalledWith("%9", expect.any(String), expect.objectContaining({
      seatEnvironment: { set: { MODE: "new", OPENRIG_SEAT_ENV_KEYS: "MODE" }, remove: ["RETIRED"] },
    }));
    expect(launchHarness.mock.calls.at(-1)?.[1]).toMatchObject({
      forkSource: { kind: "native_id", value: "native-abc" },
    });
  });

  it("fork: refuses honestly BEFORE any respawn when no native resume id is discoverable — no successor is created, the seat is untouched", async () => {
    seedSeat({ resumeToken: null });

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fork:dev-impl@seat-rig",
    });

    expect(result).toMatchObject({ ok: false, code: "resume_token_unavailable" });
    if (result.ok) throw new Error("expected refusal");
    expect(result.message).toContain("dev-impl@seat-rig");
    // Honest refusal is PRE-mutation: the departing pane was never respawned and
    // no harness launch was attempted.
    expect(respawnPane).not.toHaveBeenCalled();
    expect(launchHarness).not.toHaveBeenCalled();
  });

  // ── Mini-req 2: REBUILD EXECUTES ─────────────────────────────────────────

  it("rebuild: executes a fresh launch primed from the durable chain, records the exact priming artifacts and continuity_outcome=rebuilt", async () => {
    const { node } = seedSeat();

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "degraded-incumbent",
      source: "rebuild",
    });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    expect(result.result).toMatchObject({
      ok: true,
      mutated: true,
      source: { mode: "rebuild" },
      currentStatus: { continuityOutcome: "rebuilt", handoverResult: "complete" },
    });
    expect(nodeRow(node.id)).toEqual({ continuity_outcome: "rebuilt", handover_result: "complete" });
    // The recorded priming set is EXACTLY what resolved on disk.
    expect(result.result.sourceOutcome).toMatchObject({
      primedArtifacts: [
        expect.objectContaining({ address: "/seats/dev-impl/RECAP.md" }),
        expect.objectContaining({ address: "/seats/dev-impl/LEARNED.md" }),
      ],
      gaps: [],
    });
    // The delivered priming packet names the artifacts (delivered via the same
    // shipped tmux delivery seam as the fresh restore packet).
    const delivered = sendText.mock.calls.map((call) => String(call[1] ?? call[0])).join("\n");
    expect(delivered).toContain("/seats/dev-impl/RECAP.md");
    expect(delivered).toContain("/seats/dev-impl/LEARNED.md");
    // Rebuild is a fresh runtime conversation — never a fork/resume launch.
    const launchOpts = launchHarness.mock.calls.at(-1)?.[1];
    expect(launchOpts?.forkSource).toBeUndefined();
    expect(launchOpts?.resumeToken).toBeUndefined();
  });

  it("rebuild: a declared artifact missing on disk is recorded as a GAP, not silently dropped and not fatal", async () => {
    seedSeat();
    artifactExists.mockImplementation((path: string) => !String(path).includes("LEARNED"));

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "degraded-incumbent",
      source: "rebuild",
    });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    expect(result.result.sourceOutcome).toMatchObject({
      primedArtifacts: [expect.objectContaining({ address: "/seats/dev-impl/RECAP.md" })],
      gaps: ["/seats/dev-impl/LEARNED.md"],
    });
  });

  it.each([true, false])("retires only the physically ended generation's history (replacement=%s)", async (replacement) => {
    const { node } = seedSeat();
    const predecessor = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
    const seatDir = mkdtempSync(join(tmpdir(), "rebuild-retirement-"));
    try {
      await writeSeatRecap({ seatDir, content: "## Decisions\nold" });
      await writeSeatRecap({ seatDir, content: "## Decisions\ncurrent" });
      const obsolete = await snapshotRecapHistory(seatDir, predecessor);
      const delayed = await snapshotRecapHistory(seatDir, "unproven-reader");
      const retire = vi.fn((_seatRef: string, generation: string) => retireRebuildRecapHistory(seatDir, generation));
      service = newService({ retireRebuildHistory: retire });
      isPaneDead.mockImplementation(async () => {
        expect(readFileSync(obsolete[0]!.path, "utf8")).toContain("old");
        return replacement;
      });
      respawnPane.mockImplementation(async () => {
        expect(existsSync(obsolete[0]!.path)).toBe(false);
        return { ok: true };
      });
      const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "recover work", source: "rebuild" });
      expect(result).toMatchObject({ ok: replacement });
      expect(retire).toHaveBeenCalledTimes(replacement ? 1 : 0);
      if (replacement) expect(retire).toHaveBeenCalledWith("dev-impl@seat-rig", predecessor);
      expect(existsSync(obsolete[0]!.path)).toBe(!replacement);
      expect(readFileSync(delayed[0]!.path, "utf8")).toContain("old");
    } finally { rmSync(seatDir, { recursive: true, force: true }); }
  });

  it.each([true, false])("recap retention continues through rebuild delivery (%s)", async (delivered) => {
    vi.stubEnv("OPENRIG_RETENTION_RECAPS_KEEP", "1");
    seedSeat();
    const topologyRoot = mkdtempSync(join(tmpdir(), "rebuild-retention-"));
    const seatDir = join(topologyRoot, "rigs", "seat-rig", "seats", "dev-impl");
    try {
      mkdirSync(seatDir, { recursive: true });
      const recap = (n: number) => `## Decisions\nrecap ${n}`;
      const write = (n: number, keepSuperseded = 0) => writeSeatRecap({ seatDir, content: recap(n), now: () => n, keepSuperseded });
      for (let n = 0; n < 4; n++) await write(n);
      rebuildChain.mockImplementation((seatRef: string, generation: string) =>
        buildRebuildPrimingChain(seatRef, { topologyRoot, openrigHome: topologyRoot }, generation));
      artifactExists.mockImplementation(existsSync);
      sendText.mockImplementationOnce(async () => {
        await write(4, 1);
        expect(listRecapChain(seatDir).map(entry => readFileSync(entry.path, "utf8"))).toEqual([recap(3)]);
        return delivered ? { ok: true } : { ok: false, message: "could not deliver rebuild packet" };
      });

      expect(await service.handover({ seatRef: "dev-impl@seat-rig", reason: "recover work", source: "rebuild" })).toMatchObject({ ok: delivered });
      await write(5, 1);
      const remaining = listRecapChain(seatDir).map(entry => readFileSync(entry.path, "utf8"));
      expect(remaining).toEqual([recap(4)]);
    } finally {
      rmSync(topologyRoot, { recursive: true, force: true });
    }
  });

  it("keeps the selected recap bytes readable after submission and a later prune", async () => {
    vi.stubEnv("OPENRIG_RETENTION_RECAPS_KEEP", "1");
    seedSeat();
    const topologyRoot = realpathSync(mkdtempSync(join(tmpdir(), "rebuild-delayed-history-")));
    const seatDir = join(topologyRoot, "rigs", "seat-rig", "seats", "dev-impl");
    try {
      mkdirSync(seatDir, { recursive: true });
      const recap = (n: number) => `## Decisions\nrecap ${n}`;
      const write = (n: number, keepSuperseded = 0) => writeSeatRecap({ seatDir, content: recap(n), now: () => n, keepSuperseded });
      for (let n = 0; n < 4; n++) await write(n);
      rebuildChain.mockImplementation((seatRef: string, generation: string) =>
        buildRebuildPrimingChain(seatRef, { topologyRoot, openrigHome: topologyRoot }, generation));
      artifactExists.mockImplementation(existsSync);

      const outcome = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "recover work", source: "rebuild" });
      if (!outcome.ok || !("result" in outcome) || outcome.result.sourceOutcome.mode !== "rebuild") {
        throw new Error("expected a delivered rebuild");
      }
      const selected = outcome.result.sourceOutcome.primedArtifacts.filter(artifact => artifact.optional);
      const prompt = sendText.mock.calls.map(call => String(call[1] ?? call[0])).join("\n");
      expect(selected).toHaveLength(3);
      for (const artifact of selected) expect(prompt).toContain(artifact.address);

      // The successor has received the paths but has not opened them yet.
      await write(4, 1);
      expect(listRecapChain(seatDir).map(entry => readFileSync(entry.path, "utf8"))).toEqual([recap(3)]);
      expect(selected.map(artifact => readFileSync(artifact.address, "utf8"))).toEqual([2, 1, 0].map(recap));
    } finally {
      rmSync(topologyRoot, { recursive: true, force: true });
    }
  });

  it("rebuild: superseded recaps are briefed as optional history after the required artifacts, never under 'read each'", async () => {
    seedSeat();
    rebuildChain.mockImplementation(() => ({
      artifacts: [
        { address: "/seats/dev-impl/RECAP.md", label: "authored seat recap (highest trust)" },
        { address: "/seats/dev-impl/LEARNED.md", label: "seat lineage lessons" },
        { address: "/seats/dev-impl/recap-superseded/RECAP-2000.md", label: "superseded recap (1 generation back)", optional: true },
        { address: "/seats/dev-impl/recap-superseded/RECAP-1000.md", label: "superseded recap (2 generations back)", optional: true },
      ],
    }));

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "degraded-incumbent", source: "rebuild" });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    // The record still names every artifact the packet carried.
    expect(result.result.sourceOutcome).toMatchObject({
      primedArtifacts: [
        expect.objectContaining({ address: "/seats/dev-impl/RECAP.md" }),
        expect.objectContaining({ address: "/seats/dev-impl/LEARNED.md" }),
        expect.objectContaining({ address: "/seats/dev-impl/recap-superseded/RECAP-2000.md", optional: true }),
        expect.objectContaining({ address: "/seats/dev-impl/recap-superseded/RECAP-1000.md", optional: true }),
      ],
      gaps: [],
    });
    const delivered = sendText.mock.calls.map((call) => String(call[1] ?? call[0])).join("\n");
    const requiredHeading = "Priming artifacts (read each, in order):";
    const historyHeading = "Older recaps, newest first (read these only if you need the seat's history):";
    expect(delivered.indexOf(requiredHeading)).toBeGreaterThanOrEqual(0);
    expect(delivered.indexOf(historyHeading)).toBeGreaterThan(delivered.indexOf(requiredHeading));
    const required = delivered.split(requiredHeading)[1]!.split("\n\n")[0]!;
    expect(required).toContain("/seats/dev-impl/RECAP.md");
    expect(required).toContain("/seats/dev-impl/LEARNED.md");
    expect(required).not.toContain("recap-superseded");
    const history = delivered.split(historyHeading)[1]!;
    expect(history.indexOf("RECAP-2000.md")).toBeGreaterThanOrEqual(0);
    expect(history.indexOf("RECAP-2000.md")).toBeLessThan(history.indexOf("RECAP-1000.md"));
  });

  it("rebuild captures the departing identity before launch replaces it", async () => {
    seedSeat({ resumeToken: "departing-id" });
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "rebuild" });
    expect(result).toMatchObject({ ok: true });
    expect(launchHarness).toHaveBeenCalled();
    expect(rebuildChain).toHaveBeenCalledWith("dev-impl@seat-rig", expect.any(String), { sessionId: "departing-id", transcriptPath: null });
    expect(rebuildChain.mock.invocationCallOrder[0]).toBeGreaterThan(launchHarness.mock.invocationCallOrder[0]!);
  });

  it.each([
    { lagged: false, archived: false }, { lagged: true, archived: false },
    { lagged: false, archived: true }, { lagged: true, archived: true },
  ])("Claude rebuild uses its own transcript-stamped packet (row lags /clear=$lagged, newer archived row=$archived)", async ({ lagged, archived }) => {
    const old = archived ? rigRepo.createRig("seat-rig") : null;
    const oldNode = old ? rigRepo.addNode(old.id, "dev.impl", { runtime: "claude-code", cwd: "/project" }) : null;
    if (old && oldNode) {
      sessionRegistry.updateStatus(sessionRegistry.registerSession(oldNode.id, "dev-impl@seat-rig").id, "exited");
      rigRepo.archiveRig(old.id);
    }
    const { node, sessionId } = seedSeat();
    db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = ?").run(node.id);
    const beforeClear = "11111111-1111-4111-8111-111111111111";
    const afterClear = "22222222-2222-4222-8222-222222222222";
    sessionRegistry.updateResumeToken(sessionId, "claude_id", beforeClear, "hook");
    const generation = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rebuild-transcript-identity-")));
    try {
      const seatDir = join(root, "rigs", "seat-rig", "seats", "dev-impl");
      const packetDir = join(root, "packet");
      const transcriptPath = join(root, `${beforeClear}.jsonl`);
      mkdirSync(seatDir, { recursive: true });
      mkdirSync(packetDir);
      mkdirSync(join(root, "compaction", "restore-pending"), { recursive: true });
      writeFileSync(join(seatDir, "RECAP.md"), "current recap");
      writeFileSync(join(seatDir, "LEARNED.md"), "seat lessons");
      writeFileSync(transcriptPath, "");
      // The production Claude marker names both the conversation and its transcript.
      writeFileSync(join(root, "compaction", "restore-pending", "dev-impl@seat-rig.json"), JSON.stringify({
        version: 1, sessionId: beforeClear, transcriptPath, outputDir: packetDir,
      }));
      db.prepare(`INSERT INTO context_usage (node_id, session_id, session_name, occupant_generation, transcript_path)
        VALUES (?, ?, ?, ?, ?)`).run(node.id, beforeClear, "dev-impl@seat-rig", generation, transcriptPath);
      // /clear keeps the occupant but the SessionStart hook advances its conversation before telemetry catches up.
      if (lagged) sessionRegistry.updateResumeToken(sessionId, "claude_id", afterClear, "hook");
      if (old && oldNode) {
        sessionRegistry.updateStatus(sessionId, "exited");
        rigRepo.unarchiveRig(old.id);
        await new Promise(resolve => setTimeout(resolve, 2));
        const newer = sessionRegistry.registerSession(oldNode.id, "dev-impl@seat-rig");
        sessionRegistry.updateResumeToken(newer.id, "claude_id", "44444444-4444-4444-8444-444444444444", "hook");
        sessionRegistry.updateStatus(newer.id, "exited");
        rigRepo.archiveRig(old.id);
      }
      launchHarness.mockResolvedValue({ ok: true, resumeToken: "33333333-3333-4333-8333-333333333333", resumeType: "claude_id" });
      capturePaneScreen.mockResolvedValue("Claude Code\n❯ \n────────────────────\n  ⏵⏵ accept edits on (shift+tab to cycle)");
      const handover = new SeatHandoverService({
        db, rigRepo, sessionRegistry, discoveryRepo, eventBus, tmuxAdapter: tmux(),
        runtimeAdapters: { "claude-code": { runtime: "claude-code", launchHarness, checkReady } as unknown as RuntimeAdapter },
        now: () => new Date("2026-04-24T18:30:00.000Z"), newSuccessorId: () => "01SUCCID0",
        rebuildPrimingResolver: (seatRef, successorGeneration, predecessor) =>
          buildRebuildPrimingChain(seatRef, { topologyRoot: root, openrigHome: root }, successorGeneration, predecessor),
        rebuildArtifactExists: existsSync, readinessTimeoutMs: 50, sleep: async () => {},
      });

      const result = await handover.handover({ seatRef: "dev-impl@seat-rig", source: "rebuild", reason: "recover work" });

      expect(result).toMatchObject({ ok: true });
      if (!result.ok || !("result" in result) || result.result.sourceOutcome.mode !== "rebuild") throw new Error("expected a rebuilt seat");
      const { primedArtifacts, gaps } = result.result.sourceOutcome;
      expect(primedArtifacts.map(artifact => artifact.address)).toEqual([
        join(seatDir, "RECAP.md"), join(seatDir, "LEARNED.md"), ...(!lagged ? [packetDir] : []),
      ]);
      const delivered = sendText.mock.calls.map(call => String(call[1])).join("\n");
      expect(delivered).toContain(join(seatDir, "RECAP.md"));
      expect(delivered).toContain(join(seatDir, "LEARNED.md"));
      if (lagged) {
        expect(gaps).toEqual([expect.stringContaining(`Restore packet ${packetDir} omitted: predecessor identity could not be established`)]);
        expect(delivered).toContain(gaps[0]);
      } else {
        expect(gaps).toEqual([]);
        expect(delivered).toContain(`- ${packetDir} — latest restore packet from the compaction seam`);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["retired-id", null])("rebuild delivers the recap and reports an omitted packet (%s)", async markerSession => {
    seedSeat({ resumeToken: "departing-id" });
    const root = mkdtempSync(join(tmpdir(), "priming-identity-"));
    try {
      mkdirSync(join(root, "compaction", "restore-pending"), { recursive: true });
      writeFileSync(join(root, "compaction", "restore-pending", "dev-impl@seat-rig.json"), JSON.stringify({ outputDir: "/retired-packet", sessionId: markerSession }));
      rebuildChain.mockImplementation((seatRef: string, generation: string, predecessor: Parameters<typeof buildRebuildPrimingChain>[3]) =>
        buildRebuildPrimingChain(seatRef, { topologyRoot: root, openrigHome: root }, generation, predecessor));
      artifactExists.mockReturnValue(true);
      const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "rebuild" });
      expect(result).toMatchObject({ ok: true, result: { sourceOutcome: { mode: "rebuild", gaps: [expect.stringContaining("Restore packet /retired-packet omitted")] } } });
      const delivered = sendText.mock.calls.map(call => String(call[1])).join("\n");
      expect(delivered).toContain("RECAP.md");
      expect(delivered).toContain("LEARNED.md");
      expect(delivered).toContain("Restore packet /retired-packet omitted");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    ["older marker", "2026-08-27T10:30:00Z", 0, true],
    ["older marker, many older recaps", "2026-08-27T12:30:00+02:00", 5, true],
    ["marker one nanosecond earlier", "2026-08-27T11:59:59.999999999Z", 0, true],
    ["marker one nanosecond earlier, positive offset", "2026-08-27T13:59:59.999999999+02:00", 5, true],
    ["equal marker, nanosecond spelling", "2026-08-27T12:00:00.000000000Z", 0, false],
    ["marker one nanosecond newer", "2026-08-27T12:00:00.000000001Z", 5, false],
    ["equal marker", "2026-08-27T14:00:00+02:00", 0, false],
    ["newer marker", "2026-08-27T13:00:00Z", 5, false],
    ["zoneless marker", "2026-08-27T10:30:00", 0, false],
  ] as const)("rebuild: the real builder's packet hint reaches the briefing instruction (#4324, %s)", async (_name, createdAt, olderRecaps, hinted) => {
    seedSeat({ resumeToken: "departing-id" });
    const topologyRoot = mkdtempSync(join(tmpdir(), "i4324-topo-"));
    const openrigHome = mkdtempSync(join(tmpdir(), "i4324-home-"));
    try {
      const seatDir = join(topologyRoot, "rigs", "seat-rig", "seats", "dev-impl");
      mkdirSync(join(seatDir, "recap-superseded"), { recursive: true });
      writeFileSync(join(seatDir, "RECAP.md"), "recap");
      writeFileSync(join(seatDir, "LEARNED.md"), "lessons");
      const mtime = new Date("2026-08-27T12:00:00Z");
      utimesSync(join(seatDir, "RECAP.md"), mtime, mtime);
      for (let index = 0; index < olderRecaps; index++) writeFileSync(join(seatDir, "recap-superseded", `RECAP-${1000 + index}.md`), "older");
      const packetDir = join(openrigHome, "packet");
      mkdirSync(packetDir);
      mkdirSync(join(openrigHome, "compaction", "restore-pending"), { recursive: true });
      writeFileSync(join(openrigHome, "compaction", "restore-pending", "dev-impl@seat-rig.json"), JSON.stringify({ version: 1, sessionId: "departing-id", createdAt, outputDir: packetDir }));
      rebuildChain.mockImplementation((seatRef: string, generation: string, predecessor: Parameters<typeof buildRebuildPrimingChain>[3]) =>
        buildRebuildPrimingChain(seatRef, { topologyRoot, openrigHome }, generation, predecessor));
      artifactExists.mockImplementation((path: string) => existsSync(path));

      const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "degraded-incumbent", source: "rebuild" });

      expect(result.ok).toBe(true);
      const delivered = sendText.mock.calls.map((call) => String(call[1] ?? call[0])).join("\n");
      const heading = hinted
        ? "Priming artifacts (in order; read each, except an item marked \"read if needed\", which you read only if you need it):"
        : "Priming artifacts (read each, in order):";
      expect(delivered).toContain(heading);
      const required = delivered.split(heading)[1]!.split("\n\n")[0]!.trim().split("\n");
      const hint = " — packet marker predates this recap file's recorded modification time; read if needed";
      expect(required).toEqual([
        `- ${join(seatDir, "RECAP.md")} — authored seat recap (highest trust)`,
        `- ${join(seatDir, "LEARNED.md")} — seat lineage lessons`,
        `- ${packetDir} — latest restore packet from the compaction seam (marker created ${createdAt})${hinted ? hint : ""}`,
      ]);
      expect(delivered.includes("read if needed")).toBe(hinted);
      // Older recaps keep their section, cap and folder pointer.
      expect(delivered.includes("Older recaps, newest first")).toBe(olderRecaps > 0);
      expect(delivered.includes(`All ${olderRecaps} older recaps: ${join(seatDir, "recap-superseded")}`)).toBe(olderRecaps > 3);
    } finally {
      rmSync(topologyRoot, { recursive: true, force: true });
      rmSync(openrigHome, { recursive: true, force: true });
    }
  });

  it.each(["shared folder", "different folder", "relative paths"])("rebuild: long optional history remains reachable (%s)", async (layout) => {
    seedSeat();
    const required = [
      { address: "/seats/dev-impl/RECAP.md", label: "authored seat recap" },
      { address: "/seats/dev-impl/LEARNED.md", label: "seat lineage lessons" },
      { address: "/restore/packet", label: "latest restore packet" },
    ];
    const history = Array.from({ length: 20 }, (_, index) => ({
      address: `${layout === "relative paths" ? "" : "/"}seats/dev-impl/${layout === "different folder" && index === 19 ? "archive" : "recap-superseded"}/RECAP-${2000 - index}.md`,
      label: `superseded recap (${index + 1} generations back)`,
      optional: true as const,
    }));
    rebuildChain.mockReturnValue({ artifacts: [...required, ...history] });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "degraded-incumbent", source: "rebuild" });

    expect(result.ok).toBe(true);
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    expect(result.result.sourceOutcome).toMatchObject({ primedArtifacts: [...required, ...history], gaps: [] });
    const delivered = sendText.mock.calls.map((call) => String(call[1] ?? call[0])).join("\n");
    const requiredSection = delivered.split("Priming artifacts (read each, in order):")[1]!.split("\n\n")[0]!;
    expect(requiredSection.trim().split("\n")).toEqual(required.map((artifact) => `- ${artifact.address} — ${artifact.label}`));
    if (layout === "shared folder") {
      for (const artifact of history.slice(0, 3)) expect(delivered).toContain(`- ${artifact.address} — ${artifact.label}`);
      for (const artifact of history.slice(3)) expect(delivered).not.toContain(artifact.address);
      expect(delivered).toContain("All 20 older recaps: /seats/dev-impl/recap-superseded/");
    } else {
      for (const artifact of history) expect(delivered).toContain(`- ${artifact.address} — ${artifact.label}`);
      expect(delivered).not.toContain("All 20 older recaps:");
    }
  });

  it.each(["2", "0"])("rebuild: optional recap limit %s changes only the briefing", async (limit) => {
    vi.stubEnv("OPENRIG_OUTPUT_REBUILD_RECAPS", limit);
    seedSeat();
    const artifacts = Array.from({ length: 5 }, (_, index) => ({
      address: `/seats/dev-impl/recap-superseded/RECAP-${5000 - index}.md`,
      label: `superseded recap (${index + 1} generations back)`,
      optional: true as const,
    }));
    rebuildChain.mockReturnValue({ artifacts });
    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "degraded-incumbent", source: "rebuild" });
    expect(result.ok).toBe(true);
    const delivered = sendText.mock.calls.map((call) => String(call[1] ?? call[0])).join("\n");
    expect(delivered).not.toContain("Priming artifacts (read each, in order):");
    expect(delivered).toContain(artifacts[0]!.address);
    expect(delivered).toContain(artifacts[1]!.address);
    expect(delivered.includes(artifacts[2]!.address)).toBe(limit === "0");
    expect(delivered.includes("All 5 older recaps:")).toBe(limit !== "0");
  });

  it.each(["malformed config", "removed context setting"])("rebuild: preview settings failure preserves delivery and successor binding with the default limit (%s)", async (failure) => {
    seedSeat();
    vi.stubEnv("OPENRIG_OUTPUT_REBUILD_RECAPS", "0");
    const configPath = new SettingsStore().configPath;
    const originalConfig = existsSync(configPath) ? readFileSync(configPath) : undefined;
    const artifacts = Array.from({ length: 5 }, (_, index) => ({
      address: `/seats/dev-impl/recap-superseded/RECAP-${5000 - index}.md`,
      label: `superseded recap (${index + 1} generations back)`,
      optional: true as const,
    }));
    const required = { address: "/seats/dev-impl/RECAP.md", label: "authored seat recap" };
    rebuildChain.mockReturnValue({ artifacts: [required, ...artifacts] });
    checkReady.mockImplementation(async () => {
      if (failure === "malformed config") writeFileSync(configPath, "{malformed");
      else vi.stubEnv("OPENRIG_CONTEXT_PACKS_ROOT", "/retired/context-packs");
      return { ready: true };
    });
    try {
      const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "degraded-incumbent", source: "rebuild" });
      expect(result).toMatchObject({
        ok: true,
        result: {
          currentStatus: { continuityOutcome: "rebuilt", handoverResult: "complete" },
          sourceOutcome: { primedArtifacts: [required, ...artifacts], gaps: [] },
        },
      });
      const delivered = sendText.mock.calls.map((call) => String(call[1] ?? call[0])).join("\n");
      expect(delivered).toContain(`- ${required.address} — ${required.label}`);
      for (const artifact of artifacts.slice(0, 3)) expect(delivered).toContain(artifact.address);
      for (const artifact of artifacts.slice(3)) expect(delivered).not.toContain(artifact.address);
      expect(delivered).toContain("All 5 older recaps: /seats/dev-impl/recap-superseded/");
    } finally {
      if (originalConfig === undefined) rmSync(configPath, { force: true });
      else writeFileSync(configPath, originalConfig);
    }
  });

  it("rebuild: an EMPTY durable chain still executes and says so by name — in the result AND in the delivered packet", async () => {
    const { node } = seedSeat();
    rebuildChain.mockImplementation(() => ({ emptyReason: "no recap chain, no LEARNED, no restore packet for this seat" }));

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "degraded-incumbent",
      source: "rebuild",
    });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error("expected handover result");
    expect(nodeRow(node.id)).toEqual({ continuity_outcome: "rebuilt", handover_result: "complete" });
    expect(result.result.sourceOutcome).toMatchObject({
      primedArtifacts: [],
      gaps: [],
      emptyChainReason: "no recap chain, no LEARNED, no restore packet for this seat",
    });
    const delivered = sendText.mock.calls.map((call) => String(call[1] ?? call[0])).join("\n");
    expect(delivered).toContain("no recap chain, no LEARNED, no restore packet for this seat");
  });

  // ── Mini-req 3: PLAN AND EXECUTION AGREE ─────────────────────────────────

  it("plan/executor equality: no source the dry-run plan renders a mutation plan for is refused by execution as source_not_supported", async () => {
    const sources = ["fresh", "fork:dev-impl@seat-rig", "rebuild"];
    for (const source of sources) {
      seedSeat({ resumeToken: "native-abc" });
      const plan = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source, dryRun: true });
      expect(plan, `dry-run plan for --source ${source}`).toMatchObject({ ok: true });
      const executed = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });
      if (!executed.ok) {
        expect(executed.code, `execution of --source ${source} refused a source its own plan promised`).not.toBe("source_not_supported");
      }
      db.close();
      db = createFullTestDb();
      rigRepo = new RigRepository(db);
      sessionRegistry = new SessionRegistry(db);
      discoveryRepo = new DiscoveryRepository(db);
      eventBus = new EventBus(db);
      service = newService();
    }
  });

  it("the ONE shared source-capability table: every source mode has a row, and the dry-run plan renders its create-successor step FROM the table", async () => {
    // Exhaustive Record over SeatHandoverSourceMode — a new mode cannot compile
    // without declaring a row; this pin makes the row's truth reach the plan.
    expect(Object.keys(SEAT_HANDOVER_SOURCE_CAPABILITIES).sort()).toEqual(["discovered", "fork", "fresh", "rebuild"]);
    for (const row of Object.values(SEAT_HANDOVER_SOURCE_CAPABILITIES)) {
      expect(row.executes).toBe(true);
    }
    for (const source of ["fresh", "rebuild", "fork:dev-impl@seat-rig"]) {
      seedSeat({ resumeToken: "native-abc" });
      const planned = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source, dryRun: true });
      expect(planned.ok).toBe(true);
      if (!planned.ok || !("plan" in planned)) throw new Error("expected plan");
      const step = planned.plan.phases.flatMap((phase) => phase.steps).find((candidate) => candidate.id === "create-successor");
      const mode = source.startsWith("fork") ? "fork" : source;
      expect(step?.description).toContain(SEAT_HANDOVER_SOURCE_CAPABILITIES[mode as keyof typeof SEAT_HANDOVER_SOURCE_CAPABILITIES].contextCarrier);
      db.close();
      db = createFullTestDb();
      rigRepo = new RigRepository(db);
      sessionRegistry = new SessionRegistry(db);
      discoveryRepo = new DiscoveryRepository(db);
      eventBus = new EventBus(db);
      service = newService();
    }
  });


  // ── Fix round B2: the durable event IS the audit trail ───────────────────

  function lastHandoverEventPayload(): Record<string, unknown> {
    const row = db.prepare("SELECT payload FROM events WHERE type = 'seat.handover_completed' ORDER BY seq DESC LIMIT 1").get() as { payload: string } | undefined;
    if (!row) throw new Error("no persisted seat.handover_completed event");
    return JSON.parse(row.payload);
  }

  it("B2: a rebuild's exact primed set and gaps persist on the seat.handover_completed EVENT, not just the transient response", async () => {
    seedSeat();
    artifactExists.mockImplementation((path: string) => !String(path).includes("LEARNED"));

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "degraded-incumbent", source: "rebuild" });

    expect(result).toMatchObject({ ok: true });
    expect(lastHandoverEventPayload().sourceOutcome).toMatchObject({
      mode: "rebuild",
      primedArtifacts: [expect.objectContaining({ address: "/seats/dev-impl/RECAP.md" })],
      gaps: ["/seats/dev-impl/LEARNED.md"],
    });
  });

  it("B2: an empty rebuild chain's named reason persists on the durable event", async () => {
    seedSeat();
    rebuildChain.mockImplementation(() => ({ emptyReason: "no recap chain, no LEARNED, no restore packet for this seat" }));

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "degraded-incumbent", source: "rebuild" });

    expect(result).toMatchObject({ ok: true });
    expect(lastHandoverEventPayload().sourceOutcome).toMatchObject({
      mode: "rebuild",
      primedArtifacts: [],
      emptyChainReason: "no recap chain, no LEARNED, no restore packet for this seat",
    });
  });

  it("B2: fork provenance persists on the durable event in the same shape", async () => {
    seedSeat({ resumeToken: "native-abc" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fork:dev-impl@seat-rig" });

    expect(result).toMatchObject({ ok: true });
    expect(lastHandoverEventPayload().sourceOutcome).toMatchObject({ mode: "fork", forkedFrom: "dev-impl@seat-rig" });
  });

  // ── Mini-req 4: MID-SWAP FAILURE IS HONEST ───────────────────────────────

  it("fork: an induced launch failure mid-swap reports the failing step, leaves the binding unchanged and the seat recoverable — never a false complete", async () => {
    const { node } = seedSeat({ resumeToken: "native-abc" });
    launchHarness.mockImplementation(async () => ({ ok: false, error: "induced: harness died mid-launch" }));

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fork:dev-impl@seat-rig",
    });

    expect(result).toMatchObject({ ok: false, code: "successor_create_failed" });
    if (result.ok) throw new Error("expected failure");
    expect(result.message).toContain("induced: harness died mid-launch");
    // Recorded partial state: the registry binding never moved and the node row
    // records no false completion.
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    expect(nodeRow(node.id).handover_result).not.toBe("complete");
    expect(result.guidance).toMatch(/re-wakeable|binding is unchanged/);
    // #2985: the harness launch itself failed, so nothing was sent into the pane: the failure keeps the generic
    // guidance and doesn't claim a successor was launched.
    expect(result).not.toHaveProperty("replacementStarted");
    expect(result).not.toHaveProperty("successorPane");
    expect(result.guidance).not.toContain("a successor was launched");
  });

  it("rebuild: an induced priming-delivery failure unwinds the successor candidate and reports the step — binding unchanged", async () => {
    const { node } = seedSeat();
    sendText.mockImplementation(async () => ({ ok: false, error: "induced: tmux delivery down" }));

    const result = await service.handover({
      seatRef: "dev-impl@seat-rig",
      reason: "degraded-incumbent",
      source: "rebuild",
    });

    expect(result).toMatchObject({ ok: false, code: "context_delivery_failed" });
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    expect(nodeRow(node.id).handover_result).not.toBe("complete");
  });

  // #981: each composer handover respawns into the seat's own pane (%9 here). The first commit claims
  // that pane's discovery row for this node, and a rescan upsert keeps the claim (#237).
  function liveSessionId(nodeId: string) {
    const row = db.prepare("SELECT id FROM sessions WHERE node_id = ? AND status NOT IN ('superseded', 'detached', 'exited') ORDER BY id DESC").get(nodeId) as { id: unknown } | undefined;
    return row?.id;
  }
  function seatPaneRows() {
    return db.prepare("SELECT id, status, claimed_node_id FROM discovered_sessions WHERE tmux_session = ? AND tmux_pane = ?").all("dev-impl@seat-rig", "%9");
  }

  it.each(["rebuild", "fresh"] as const)("%s twice in a row: the second handover succeeds and the seat follows each new occupant (#981)", async (source) => {
    const { node, sessionId } = seedSeat();

    const first = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "a", source });
    expect(first).toMatchObject({ ok: true, result: { mutated: true } });
    const firstOccupant = liveSessionId(node.id);
    expect(firstOccupant).not.toBe(sessionId);
    expect(seatPaneRows()).toEqual([expect.objectContaining({ status: "claimed", claimed_node_id: node.id })]);

    const second = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "b", source });
    expect(second).toMatchObject({ ok: true, result: { mutated: true } });
    const secondOccupant = liveSessionId(node.id);
    expect(secondOccupant).not.toBe(firstOccupant);
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
    expect(seatPaneRows()).toEqual([expect.objectContaining({ status: "claimed", claimed_node_id: node.id })]);
    expect(respawnPane).toHaveBeenCalledTimes(2);
  });

  it.each(["fresh", "fork:dev-impl@seat-rig", "rebuild"])("%s: the successor is told once of messages held for its seat, and the result names them (#2431)", async (source) => {
    const { node } = seedSeat(source.startsWith("fork") ? { resumeToken: "native-abc" } : undefined);
    db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql); // as the guard suites add the held-message store
    new OutboxHandler(db).retain({ outboxId: "held-1", senderSession: "orch-lead@seat-rig", destinationSession: "dev-impl@seat-rig", body: "Real work for you" },
      { nodeId: node.id, session: "dev-impl@seat-rig", occupant: null, pane: null });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });

    const notice = "1 held message was kept for this seat and not delivered: read it with rig seat held-messages dev-impl@seat-rig.";
    expect(result).toMatchObject({ ok: true, result: { mutated: true, warnings: [notice] } });
    expect(sendText.mock.calls.filter(([, text]) => text === notice)).toEqual([["dev-impl@seat-rig", notice]]);
    expect(sendKeys).toHaveBeenLastCalledWith("dev-impl@seat-rig", ["Enter"]);
  });

  // A successor this handover launched records the process it started, so a later no-launch reconcile can prove the seat's live
  // process is still this launch's; a discovered successor, which OpenRig didn't launch, records none.
  it.each(["rebuild", "discovered"] as const)("a %s successor's launch process is recorded only when the handover launched it", async (mode) => {
    const { node } = seedSeat();
    const started = "Fri Apr 24 18:29:30 2026";
    const rows = [
      { pid: 900, ppid: 1, pgid: 900, tpgid: 901, executableName: "zsh", command: "-zsh", startedAt: started },
      { pid: 901, ppid: 900, pgid: 901, tpgid: 901, executableName: "codex", command: "codex -C /project", argv: ["codex", "-C", "/project"], startedAt: started },
    ];
    const handover = new SeatHandoverService({
      db, rigRepo, sessionRegistry, discoveryRepo, eventBus,
      tmuxAdapter: { ...tmux(), getPanePid: vi.fn(async () => 900) } as unknown as TmuxAdapter,
      now: () => new Date("2026-04-24T18:30:00.000Z"), newSuccessorId: () => "01SUCCID0",
      runtimeAdapters: { codex: codexAdapter() },
      contextUsageStore: { readSidecar } as never, resumeTokenCapturer: { captureCodexThreadId } as never,
      rebuildPrimingResolver: rebuildChain as never, rebuildArtifactExists: artifactExists as never,
      readinessTimeoutMs: 50, sleep: async () => {},
      listProcesses: async () => rows as never,
    });
    const source = mode === "rebuild" ? "rebuild"
      : `discovered:${discoveryRepo.upsertDiscoveredSession({ tmuxSession: "successor-session", tmuxPane: "%1", tmuxWindow: "0", runtimeHint: "codex", confidence: "high", cwd: "/project" }).id}`;
    const result = await handover.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });
    expect(result).toMatchObject({ ok: true, result: { mutated: true } });
    const row = db.prepare("SELECT origin, launch_process FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(node.id) as
      { origin: string; launch_process: string | null };
    if (mode === "rebuild") expect({ origin: row.origin, launch: JSON.parse(row.launch_process!) }).toEqual({ origin: "launched", launch: { pid: 901, startedAt: started } });
    else expect(row).toEqual({ origin: "claimed", launch_process: null });
    // A later no-launch reconcile of the same live process keeps the launched successor's ownership; the discovered one, which
    // OpenRig didn't launch, is claimed.
    const claims = new ClaimService({ db, rigRepo, sessionRegistry, discoveryRepo, eventBus,
      tmuxAdapter: { ...tmux(), getPanePid: vi.fn(async () => 900), probeSession: vi.fn(async () => ({ state: "present" })),
        setSessionOption: vi.fn(async () => ({ ok: true })), startPipePane: vi.fn(async () => ({ ok: true })) } as unknown as TmuxAdapter,
      transcriptStore: new TranscriptStore({ enabled: false }), listProcesses: async () => rows as never });
    const reconciled = await claims.reconcileSession({ sessionName: "dev-impl@seat-rig" });
    expect(reconciled.ok, JSON.stringify(reconciled)).toBe(true);
    if (!reconciled.ok) return;
    if (mode === "rebuild") expect(reconciled.result.launchOwnership).toMatchObject({ kept: true });
    else {
      // The seat's earlier launch recorded no process that's this one, so it's claimed, saying so.
      expect(reconciled.result.launchOwnership).toMatchObject({ kept: false });
      expect((reconciled.result.launchOwnership as { why: string }).why).toContain("no launch OpenRig recorded for this seat names the live process (pid 901");
    }
    const after = db.prepare("SELECT origin FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(node.id) as { origin: string };
    expect(after.origin).toBe(mode === "rebuild" ? "launched" : "claimed");
  });

  it("discovered: a live session OpenRig didn't launch gets no typed notice, and the result still names the held messages (#2431)", async () => {
    const { node } = seedSeat();
    db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
    new OutboxHandler(db).retain({ outboxId: "held-1", senderSession: "orch-lead@seat-rig", destinationSession: "dev-impl@seat-rig", body: "Real work for you" },
      { nodeId: node.id, session: "dev-impl@seat-rig", occupant: null, pane: null });
    const discovered = discoveryRepo.upsertDiscoveredSession({ tmuxSession: "successor-session", tmuxPane: "%1", tmuxWindow: "0", runtimeHint: "codex", confidence: "high", cwd: "/project" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: `discovered:${discovered.id}` });

    expect(result).toMatchObject({ ok: true, result: { mutated: true, warnings: [expect.stringContaining("1 held message was kept for this seat and not delivered")] } });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  function seedForeignPaneClaim(opts: { archived: boolean; status: "running" | "superseded" | "detached" | "exited" }) {
    const rig = rigRepo.createRig("seat-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: "/project" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@seat-rig");
    sessionRegistry.updateStatus(session.id, opts.status);
    sessionRegistry.updateBinding(node.id, { tmuxSession: "dev-impl@seat-rig", tmuxPane: "%9" });
    const discovered = discoveryRepo.upsertDiscoveredSession({ tmuxSession: "dev-impl@seat-rig", tmuxPane: "%9", runtimeHint: "codex", confidence: "high" });
    discoveryRepo.markClaimed(discovered.id, node.id);
    if (opts.archived) rigRepo.archiveRig(rig.id);
    return { rig, node, session, discovered };
  }

  it.each(["fresh", "fork:dev-impl@seat-rig", "rebuild"])("%s reclaims the pane from an exited owner in an archived rig (#2861)", async (source) => {
    const previous = seedForeignPaneClaim({ archived: true, status: "exited" });
    const { node, sessionId } = seedSeat({ resumeToken: "native-abc" });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });

    expect(result).toMatchObject({ ok: true, result: { mutated: true, currentStatus: { handoverResult: "complete" } } });
    expect(liveSessionId(node.id)).not.toBe(sessionId);
    expect(sessionRegistry.getBindingForNode(node.id)).toMatchObject({ tmuxSession: "dev-impl@seat-rig", tmuxPane: "%9" });
    expect(discoveryRepo.getDiscoveredSession(previous.discovered.id)).toMatchObject({ status: "claimed", claimedNodeId: node.id });
  });

  it.each(["superseded", "detached"] as const)("reclaims the pane from a %s owner in an archived rig (#2861)", async (status) => {
    const previous = seedForeignPaneClaim({ archived: true, status });
    const { node } = seedSeat();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "rebuild" });

    expect(result).toMatchObject({ ok: true, result: { mutated: true } });
    expect(discoveryRepo.getDiscoveredSession(previous.discovered.id)).toMatchObject({ status: "claimed", claimedNodeId: node.id });
  });

  it("reclaims a pane claim whose owner node was deleted (#2861)", async () => {
    const previous = seedForeignPaneClaim({ archived: true, status: "exited" });
    db.prepare("DELETE FROM nodes WHERE id = ?").run(previous.node.id);
    expect(discoveryRepo.getDiscoveredSession(previous.discovered.id)).toMatchObject({ status: "claimed", claimedNodeId: null });
    const { node } = seedSeat();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "rebuild" });

    expect(result).toMatchObject({ ok: true, result: { mutated: true } });
    expect(discoveryRepo.getDiscoveredSession(previous.discovered.id)).toMatchObject({ status: "claimed", claimedNodeId: node.id });
  });

  it("reclaims a pane recorded as claimed without a claimant (#2861)", async () => {
    const { node } = seedSeat();
    const row = discoveryRepo.upsertDiscoveredSession({ tmuxSession: "dev-impl@seat-rig", tmuxPane: "%9", runtimeHint: "codex", confidence: "high" });
    db.prepare("UPDATE discovered_sessions SET status = 'claimed' WHERE id = ?").run(row.id);

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "rebuild" });

    expect(result).toMatchObject({ ok: true, result: { mutated: true } });
    expect(discoveryRepo.getDiscoveredSession(row.id)).toMatchObject({ status: "claimed", claimedNodeId: node.id });
  });

  it("an archived claim owner with a newer running session still refuses (#2861)", async () => {
    const previous = seedForeignPaneClaim({ archived: true, status: "exited" });
    const running = sessionRegistry.registerSession(previous.node.id, "dev-impl@seat-rig");
    sessionRegistry.updateStatus(running.id, "running");
    const { node, sessionId } = seedSeat();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "rebuild" });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_active" });
    expect(liveSessionId(node.id)).toBe(sessionId);
    expect(discoveryRepo.getDiscoveredSession(previous.discovered.id)?.claimedNodeId).toBe(previous.node.id);
  });

  it("an exited owner outside an archived rig still refuses (#2861)", async () => {
    const { rig, node, sessionId } = seedSeat();
    const other = rigRepo.addNode(rig.id, "dev.other", { runtime: "codex" });
    const exited = sessionRegistry.registerSession(other.id, "dev-other@seat-rig");
    sessionRegistry.updateStatus(exited.id, "exited");
    const row = discoveryRepo.upsertDiscoveredSession({ tmuxSession: "dev-impl@seat-rig", tmuxPane: "%9", runtimeHint: "codex", confidence: "high" });
    discoveryRepo.markClaimed(row.id, other.id);

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "rebuild" });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_active" });
    expect(liveSessionId(node.id)).toBe(sessionId);
    expect(discoveryRepo.getDiscoveredSession(row.id)?.claimedNodeId).toBe(other.id);
  });

  it("a Codex seat's finalization refusal records no attempt and offers no --recover, which adopts Claude only (#2861 item 2)", async () => {
    const { rig, node } = seedSeat();
    const other = rigRepo.addNode(rig.id, "dev.other", { runtime: "codex" });
    const exited = sessionRegistry.registerSession(other.id, "dev-other@seat-rig");
    sessionRegistry.updateStatus(exited.id, "exited");
    const row = discoveryRepo.upsertDiscoveredSession({ tmuxSession: "dev-impl@seat-rig", tmuxPane: "%9", runtimeHint: "codex", confidence: "high" });
    discoveryRepo.markClaimed(row.id, other.id);

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "rebuild" });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_active" });
    if (result.ok) throw new Error("expected a refusal");
    expect(result.guidance).not.toContain("--recover");
    expect(openHandoverAttempt(db, node.id)).toBeNull();
  });

  it("discovered-source adoption does not reclaim an archived owner's pane (#2861)", async () => {
    const previous = seedForeignPaneClaim({ archived: true, status: "exited" });
    const { node, sessionId } = seedSeat();

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "adopt", source: `discovered:${previous.discovered.id}` });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_active" });
    expect(liveSessionId(node.id)).toBe(sessionId);
    expect(discoveryRepo.getDiscoveredSession(previous.discovered.id)?.claimedNodeId).toBe(previous.node.id);
  });

  it("does not reclaim when the archived owner resumes during the presence probe (#2861)", async () => {
    const previous = seedForeignPaneClaim({ archived: true, status: "exited" });
    const { node, sessionId } = seedSeat();
    hasSession.mockImplementation(async () => {
      sessionRegistry.updateStatus(previous.session.id, "running");
      return true;
    });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "rebuild" });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_active" });
    expect(liveSessionId(node.id)).toBe(sessionId);
    expect(discoveryRepo.getDiscoveredSession(previous.discovered.id)?.claimedNodeId).toBe(previous.node.id);
  });

  it.each([false, true])("does not overwrite a new claim during the presence probe; original owner deleted=%s (#2861)", async (deleted) => {
    const previous = seedForeignPaneClaim({ archived: true, status: "exited" });
    if (deleted) db.prepare("DELETE FROM nodes WHERE id = ?").run(previous.node.id);
    const { rig, node, sessionId } = seedSeat();
    const other = rigRepo.addNode(rig.id, "dev.other", { runtime: "codex" });
    const running = sessionRegistry.registerSession(other.id, "dev-other@seat-rig");
    sessionRegistry.updateStatus(running.id, "running");
    hasSession.mockImplementation(async () => {
      discoveryRepo.markClaimed(previous.discovered.id, other.id);
      return true;
    });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "rebuild" });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_active" });
    expect(liveSessionId(node.id)).toBe(sessionId);
    expect(discoveryRepo.getDiscoveredSession(previous.discovered.id)?.claimedNodeId).toBe(other.id);
  });

  it.each(["fresh", "rebuild"])("%s on a runtime whose input box isn't read reports its packet accepted, not seen consumed", async (source) => {
    const { node } = seedSeat({ resumeToken: "native-abc" });
    expect((db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(node.id) as { runtime: string }).runtime).toBe("codex");

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });

    expect(result).toMatchObject({ ok: true, result: { mutated: true,
      restorePacket: { status: "accepted", reason: "codex's input box isn't read, so the packet was typed and submitted but not seen consumed" },
      // Kept for existing readers: typed and submitted is what it has always meant.
      sideEffects: { startupContextDelivered: true } } });
  });

  it("fresh: a successor whose agent has exited to its shell gets no restore packet typed", async () => {
    seedSeat({ resumeToken: "native-abc" });
    // The successor starts, then its agent exits: tmux names its shell, and that shell holds the foreground alone.
    let launched = false;
    launchHarness.mockImplementation(async () => {
      launched = true;
      return { ok: true, resumeToken: "post-launch-tok", resumeType: "codex_id", appliedLaunch: observeCodexSandbox(" -s workspace-write") };
    });
    const init = { pid: 1, ppid: 0, pgid: 1, tpgid: -1, executableName: "systemd", command: "/sbin/init", startedAt: "Fri Apr 24 17:00:00 2026" };
    const zsh = { pid: 77, ppid: 1, pgid: 77, tpgid: 77, executableName: "zsh", command: "-zsh", startedAt: "Fri Apr 24 18:29:00 2026" };
    const handover = new SeatHandoverService({
      db, rigRepo, sessionRegistry, discoveryRepo, eventBus,
      tmuxAdapter: { ...tmux(), getPanePid: vi.fn(async () => launched ? 77 : null) } as unknown as TmuxAdapter,
      now: () => new Date("2026-04-24T18:30:00.000Z"), newSuccessorId: () => "01SUCCID0",
      runtimeAdapters: { codex: codexAdapter() },
      contextUsageStore: { readSidecar } as never, resumeTokenCapturer: { captureCodexThreadId } as never,
      rebuildPrimingResolver: rebuildChain as never, rebuildArtifactExists: artifactExists as never,
      readinessTimeoutMs: 50, sleep: async () => {},
      listProcesses: async () => (launched ? [init, zsh] : [init]) as never,
    });

    const result = await handover.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });

    expect(sendText).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, code: "context_delivery_failed",
      message: expect.stringMatching(/deliver-restore-packet.*The codex agent in \S+ has exited to its shell, so nothing was typed/) });
  });

  it("reads the packet back only with Claude Code's reader: a runtime declared to support it otherwise still reports accepted", async () => {
    const codex = ROUTE_DECLARATIONS.find((d) => d.route === "typed")!.capabilities.codex!;
    codex.continuity.restorePacketConfirmation = "supported";
    try {
      seedSeat({ resumeToken: "native-abc" });
      const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source: "fresh" });
      expect(result).toMatchObject({ ok: true, result: { restorePacket: { status: "accepted" } } });
    } finally {
      codex.continuity.restorePacketConfirmation = "not-supported";
    }
  });

  it.each(["fresh", "rebuild"])("%s hands the invalidator the handed-over seat's own generation, not a newer same-name row's", async (source) => {
    // Re-running a spec archives a stopped rig and makes a new one with its name; the old one, unarchived and restored
    // while the new one is stopped, records a newer session under the seat's name, and is then archived again.
    const old = rigRepo.createRig("seat-rig");
    const oldNode = rigRepo.addNode(old.id, "dev.impl", { runtime: "codex", cwd: "/project" });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(oldNode.id, "dev-impl@seat-rig").id, "exited");
    rigRepo.archiveRig(old.id);
    const { node, sessionId } = seedSeat();
    sessionRegistry.updateStatus(sessionId, "exited");
    const retiring = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
    rigRepo.unarchiveRig(old.id);
    await new Promise((resolve) => setTimeout(resolve, 2)); // a later millisecond, so its row sorts newer
    sessionRegistry.updateStatus(sessionRegistry.registerSession(oldNode.id, "dev-impl@seat-rig").id, "exited");
    rigRepo.archiveRig(old.id);
    const newer = sessionRegistry.currentOccupantTenure(oldNode.id)!.generationUuid;
    expect(newer).not.toBe(retiring);
    expect(sessionRegistry.currentOccupantGenerationForSession("dev-impl@seat-rig")).toBe(newer);
    const invalidations: Array<{ retiringGeneration?: string }> = [];
    service = newService({ occupantInvalidator: { invalidateRetiringOccupant: (input) => { invalidations.push(input); } } });

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source });

    expect(result).toMatchObject({ ok: true, result: { mutated: true } });
    expect(invalidations).toEqual([expect.objectContaining({ retiringSessionName: "dev-impl@seat-rig", retiringGeneration: retiring })]);
  });

  it.each([false, true])("a foreign pane claim refuses with a running session present=%s (#237 holds)", async (runningSession) => {
    const { rig, node, sessionId } = seedSeat();
    const other = rigRepo.addNode(rig.id, "dev.other", { runtime: "codex", cwd: "/project" });
    if (runningSession) {
      const running = sessionRegistry.registerSession(other.id, "dev-other@seat-rig");
      sessionRegistry.updateStatus(running.id, "running");
    }
    const row = discoveryRepo.upsertDiscoveredSession({ tmuxSession: "dev-impl@seat-rig", tmuxPane: "%9", runtimeHint: "codex", confidence: "high" });
    discoveryRepo.markClaimed(row.id, other.id);

    const result = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "a", source: "rebuild" });

    expect(result).toMatchObject({ ok: false, code: "discovered_not_active" });
    expect(liveSessionId(node.id)).toBe(sessionId);
    expect(discoveryRepo.getDiscoveredSession(row.id)).toMatchObject({ status: "claimed", claimedNodeId: other.id });
  });
});


// ── Fix round B3: the production chain includes the latest restore packet ──

describe("buildRebuildPrimingChain (production resolver, OPR.0.5.5.5 fix B3)", () => {
  let topologyRoot: string;
  let openrigHome: string;
  let seatDir: string;
  const SEAT = "dev-impl@seat-rig";

  function markerPath(): string {
    return join(openrigHome, "compaction", "restore-pending", "dev-impl@seat-rig.json");
  }

  async function chain(): Promise<Array<{ address: string; label: string; optional?: true }>> {
    const result = await buildRebuildPrimingChain(SEAT, { topologyRoot, openrigHome }, undefined, { sessionId: "departing-id", transcriptPath: null });
    if (!("artifacts" in result)) throw new Error(`expected artifacts, got: ${JSON.stringify(result)}`);
    return result.artifacts;
  }

  beforeEach(() => {
    topologyRoot = mkdtempSync(join(tmpdir(), "s05b3-topo-"));
    openrigHome = mkdtempSync(join(tmpdir(), "s05b3-home-"));
    seatDir = join(topologyRoot, "rigs", "seat-rig", "seats", "dev-impl");
    mkdirSync(seatDir, { recursive: true });
    mkdirSync(join(openrigHome, "compaction", "restore-pending"), { recursive: true });
  });

  afterEach(() => {
    rmSync(topologyRoot, { recursive: true, force: true });
    rmSync(openrigHome, { recursive: true, force: true });
  });

  it("a valid restore-pending marker's packet is NAMED in the chain — after LEARNED, before the superseded recaps", async () => {
    const packetDir = join(openrigHome, "packet-x");
    mkdirSync(packetDir, { recursive: true });
    writeFileSync(markerPath(), JSON.stringify({ version: 1, sessionId: "departing-id", createdAt: "2026-08-27T00:00:00Z", outputDir: packetDir }));
    mkdirSync(join(seatDir, "recap-superseded"), { recursive: true });
    writeFileSync(join(seatDir, "recap-superseded", "RECAP-1000.md"), "old recap");

    const addresses = (await chain()).map((artifact) => artifact.address);
    expect(addresses).toEqual([
      join(seatDir, "RECAP.md"),
      join(seatDir, "LEARNED.md"),
      packetDir,
      join(seatDir, "recap-superseded", "RECAP-1000.md"),
    ]);
    const packet = (await chain()).find((artifact) => artifact.address === packetDir);
    expect(packet?.label).toContain("restore packet");
  });

  it("a marker whose packet dir is GONE still declares the address (the service records it as a named gap, never silently dropped)", async () => {
    const goneDir = join(openrigHome, "packet-deleted");
    writeFileSync(markerPath(), JSON.stringify({ version: 1, sessionId: "departing-id", outputDir: goneDir }));

    const addresses = (await chain()).map((artifact) => artifact.address);
    expect(addresses).toContain(goneDir);
  });

  it("an unparseable marker is named HONESTLY: the marker file itself is declared with an invalid label — never fabricated continuity", async () => {
    writeFileSync(markerPath(), "{not json");

    const marker = (await chain()).find((artifact) => artifact.address === markerPath());
    expect(marker, "invalid marker named, not silently skipped").toBeDefined();
    expect(marker?.label.toLowerCase()).toContain("invalid");
  });

  it("REGRESSION: absent marker leaves the existing precedence exactly as shipped (RECAP, LEARNED, superseded newest-first)", async () => {
    mkdirSync(join(seatDir, "recap-superseded"), { recursive: true });
    writeFileSync(join(seatDir, "recap-superseded", "RECAP-1000.md"), "older");
    writeFileSync(join(seatDir, "recap-superseded", "RECAP-2000.md"), "newer");

    expect((await chain()).map((artifact) => artifact.address)).toEqual([
      join(seatDir, "RECAP.md"),
      join(seatDir, "LEARNED.md"),
      join(seatDir, "recap-superseded", "RECAP-2000.md"),
      join(seatDir, "recap-superseded", "RECAP-1000.md"),
    ]);
  });

  it("superseded recaps are marked optional; the current recap, LEARNED and the restore packet are not", async () => {
    const packetDir = join(openrigHome, "packet-y");
    mkdirSync(packetDir, { recursive: true });
    writeFileSync(markerPath(), JSON.stringify({ version: 1, sessionId: "departing-id", outputDir: packetDir }));
    mkdirSync(join(seatDir, "recap-superseded"), { recursive: true });
    writeFileSync(join(seatDir, "recap-superseded", "RECAP-1000.md"), "older");

    expect((await chain()).map((artifact) => [artifact.address, artifact.optional === true])).toEqual([
      [join(seatDir, "RECAP.md"), false],
      [join(seatDir, "LEARNED.md"), false],
      [packetDir, false],
      [join(seatDir, "recap-superseded", "RECAP-1000.md"), true],
    ]);
  });

  // ── #4324: packet marker predates the current RECAP.md file's mtime ──
  const RECAP_MTIME = new Date("2026-08-27T12:00:00.000Z");

  function seedPacket(createdAt: unknown, opts: { recap?: boolean; olderRecaps?: boolean } = {}): string {
    const packetDir = join(openrigHome, "packet-z");
    mkdirSync(packetDir, { recursive: true });
    writeFileSync(markerPath(), JSON.stringify({ version: 1, sessionId: "departing-id", outputDir: packetDir, ...(createdAt === undefined ? {} : { createdAt }) }));
    if (opts.recap !== false) {
      writeFileSync(join(seatDir, "RECAP.md"), "recap");
      utimesSync(join(seatDir, "RECAP.md"), RECAP_MTIME, RECAP_MTIME);
    }
    if (opts.olderRecaps) {
      mkdirSync(join(seatDir, "recap-superseded"), { recursive: true });
      writeFileSync(join(seatDir, "recap-superseded", "RECAP-1000.md"), "older");
    }
    return packetDir;
  }

  async function packetLabel(packetDir: string): Promise<string> {
    const packet = (await chain()).find((artifact) => artifact.address === packetDir);
    if (!packet) throw new Error("packet not declared");
    return packet.label;
  }

  it.each([
    ["Z, 90 minutes earlier", "2026-08-27T10:30:00Z"],
    ["positive offset", "2026-08-27T13:59:59.999+02:00"],
    ["offset without colon", "2026-08-27T07:00:00-0400"],
    ["lowercase z", "2026-08-27t11:00:00z"],
  ])("a marker strictly earlier than RECAP.md's mtime gets the hint, same place and kind (%s)", async (_name, createdAt) => {
    for (const olderRecaps of [false, true]) {
      rmSync(join(seatDir, "recap-superseded"), { recursive: true, force: true });
      const packetDir = seedPacket(createdAt, { olderRecaps });
      const artifacts = await chain();
      expect(artifacts.map((artifact) => [artifact.address, artifact.optional === true])).toEqual([
        [join(seatDir, "RECAP.md"), false],
        [join(seatDir, "LEARNED.md"), false],
        [packetDir, false],
        ...(olderRecaps ? [[join(seatDir, "recap-superseded", "RECAP-1000.md"), true]] : []),
      ]);
      expect(await packetLabel(packetDir)).toBe(
        `latest restore packet from the compaction seam (marker created ${createdAt}) — packet marker predates this recap file's recorded modification time; read if needed`,
      );
    }
  });

  it.each([
    ["equal instant, Z", "2026-08-27T12:00:00Z"],
    ["equal instant, other offset", "2026-08-27T14:00:00.000+02:00"],
    ["newer marker", "2026-08-27T12:00:00.001Z"],
    ["zoneless (ambiguous)", "2026-08-27T10:00:00"],
    ["date only (ambiguous)", "2026-08-27"],
    ["invalid text", "yesterday"],
    ["rolled-over date", "2026-02-30T00:00:00Z"],
    ["non-string", 1_788_000_000_000],
    ["missing", undefined],
  ])("uncertain, equal or newer times keep the normal label (%s)", async (_name, createdAt) => {
    const packetDir = seedPacket(createdAt);
    const label = await packetLabel(packetDir);
    expect(label.startsWith("latest restore packet from the compaction seam")).toBe(true);
    expect(label).not.toContain("read if needed");
  });

  it("a missing RECAP.md keeps the normal label (no recap time to compare)", async () => {
    const packetDir = seedPacket("2000-01-01T00:00:00Z", { recap: false });
    expect(await packetLabel(packetDir)).toBe("latest restore packet from the compaction seam (marker created 2000-01-01T00:00:00Z)");
  });

  it.skipIf(process.getuid?.() === 0)("an unreadable RECAP.md keeps the normal label", async () => {
    const packetDir = seedPacket("2000-01-01T00:00:00Z");
    chmodSync(join(seatDir, "RECAP.md"), 0o000);
    try {
      expect(await packetLabel(packetDir)).not.toContain("read if needed");
    } finally {
      chmodSync(join(seatDir, "RECAP.md"), 0o644);
    }
  });

  it("the hint follows file metadata, not content: touching RECAP.md alone flips it", async () => {
    const packetDir = seedPacket("2026-08-27T11:00:00Z");
    expect(await packetLabel(packetDir)).toContain("read if needed");
    // Same bytes, mtime moved before the marker (e.g. a copy with preserved timestamps).
    const earlier = new Date("2026-08-27T10:00:00Z");
    utimesSync(join(seatDir, "RECAP.md"), earlier, earlier);
    expect(await packetLabel(packetDir)).not.toContain("read if needed");
  });

  it("invalid markers and a gone packet dir are unchanged by the hint", async () => {
    writeFileSync(join(seatDir, "RECAP.md"), "recap");
    writeFileSync(markerPath(), JSON.stringify({ version: 1, sessionId: "departing-id", createdAt: "2000-01-01T00:00:00Z" }));
    expect((await chain()).find((artifact) => artifact.address === markerPath())?.label).toBe(
      "restore-pending marker present but INVALID (no packet address) — inspect the marker itself",
    );
    const goneDir = join(openrigHome, "packet-gone");
    writeFileSync(markerPath(), JSON.stringify({ version: 1, sessionId: "departing-id", createdAt: "2000-01-01T00:00:00Z", outputDir: goneDir }));
    expect((await chain()).map((artifact) => artifact.address)).toEqual([join(seatDir, "RECAP.md"), join(seatDir, "LEARNED.md"), goneDir]);
  });

  it("an unparseable seat ref is a NAMED empty chain, never a guess", async () => {
    const result = await buildRebuildPrimingChain("not a canonical ref", { topologyRoot, openrigHome });
    expect(result).toMatchObject({ emptyReason: expect.stringContaining("did not parse as canonical") });
  });
});
