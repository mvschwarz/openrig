// #4001 — a seat relaunched with something other than its saved model or effort must show up in
// `rig health`, so an operator doesn't have to read every seat to find it.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { HealthProjectionService } from "../src/domain/health-detectors.js";
import { DEFAULT_HEALTH_POLICY, validateHealthPolicy } from "../src/domain/health-policy.js";
import { SavedSettingsHealthSource } from "../src/domain/saved-settings-health.js";
import type { ModelObservation } from "../src/domain/model-divergence/current-model-reader.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const DETECTOR = "seat.saved-setting-mismatch";

describe("saved model and effort health finding", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let lifecycle: SeatLifecycleService;
  /** The seat's pane: one native process, or none readable. */
  let processes: NativeProcessRow[];
  let model: ModelObservation;
  let source: SavedSettingsHealthSource;
  let health: HealthProjectionService;
  let clock: number;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    const tmux = { probeSession: async () => ({ state: "present" }) } as unknown as TmuxAdapter;
    lifecycle = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus: new EventBus(db), tmuxAdapter: tmux });
    processes = [];
    model = unread();
    clock = Date.now() + 3_600_000;
    source = new SavedSettingsHealthSource({
      db, sessionRegistry,
      tmux: { getPanePid: async () => 10 },
      listProcesses: async () => processes,
      observeModels: async (nodes) => nodes.map(() => model),
      now: () => new Date(clock),
    });
    health = new HealthProjectionService([source]);
  });

  afterEach(() => db.close());

  function seat(runtime: "codex" | "claude-code", opts: { model?: string; effort?: string } = {}) {
    const rig = rigRepo.createRig("saved-rig");
    const sessionName = "dev-impl@saved-rig";
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime, cwd: "/project", ...opts });
    const session = sessionRegistry.registerSession(node.id, sessionName);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: sessionName, tmuxPane: "%1" });
    return { rig, node, sessionName };
  }

  /** ps lstart form, `offsetSeconds` from the test's start. */
  function lstart(offsetSeconds: number): string {
    const [weekday, month, day, year, time] = new Date(Date.now() + offsetSeconds * 1000).toString().split(" ");
    return `${weekday} ${month} ${Number(day)} ${time} ${year}`;
  }

  function launched(runtime: "codex" | "claude-code", flags: string[], offsetSeconds = 60) {
    const argv = [runtime === "codex" ? "/opt/native/codex" : "/opt/native/claude", ...flags];
    const startedAt = lstart(offsetSeconds);
    processes = [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: argv.join(" "), argv, executableName: runtime === "codex" ? "codex" : "claude", startedAt }];
  }

  function unread(): ModelObservation {
    return { status: "unknown", model: null, source: null, observedAt: null, generation: null, reason: "no-data" };
  }

  function ran(name: string, offsetSeconds = 120): ModelObservation {
    return { status: "observed", model: name, source: "codex_turn_context", observedAt: new Date(Date.now() + offsetSeconds * 1000).toISOString(), generation: "g", reason: null };
  }

  const effortFlag = (level: string) => ["-c", `model_reasoning_effort="${level}"`];

  async function findings() {
    await source.refresh();
    return health.list().records.filter((record) => record.detector === DETECTOR);
  }

  async function saveEffort(sessionName: string, effort: string) {
    const result = await lifecycle.setEffort({ seatRef: sessionName, effort, reason: "role default" });
    if (!result.ok) throw new Error(result.message);
  }

  it("raises a finding when a Codex seat is relaunched at an effort other than its saved choice", async () => {
    const { rig, node, sessionName } = seat("codex");
    await saveEffort(sessionName, "low");
    launched("codex", effortFlag("medium"));

    const found = await findings();

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      status: "active", severity: "warning", category: "behavioral",
      scope: { type: "seat", rigId: rig.id, seatId: node.id },
      summary: `${sessionName} was launched at effort medium; its saved effort is low.`,
    });
    expect(found[0]!.suggestedInspection).toContain(`rig seat effort ${sessionName}`);
  });

  it("raises a finding when a Claude Code seat is relaunched with no effort flag", async () => {
    const { sessionName } = seat("claude-code");
    await saveEffort(sessionName, "low");
    launched("claude-code", ["--resume", "00000000-0000-4000-8000-000000000001"]);

    expect((await findings()).map((record) => record.summary))
      .toEqual([`${sessionName} was launched with no effort flag; its saved effort is low.`]);
  });

  it("raises a finding when the model that answered since the launch isn't the saved one", async () => {
    const { sessionName } = seat("codex", { model: "gpt-6.1-sol" });
    launched("codex", []);
    model = ran("gpt-6-astra");

    expect((await findings()).map((record) => record.summary))
      .toEqual([`${sessionName} answered on model gpt-6-astra; its saved model is gpt-6.1-sol.`]);
  });

  it("reports model and effort as two findings, and each clears once the seat matches", async () => {
    const { sessionName } = seat("codex", { model: "gpt-6.1-sol" });
    await saveEffort(sessionName, "low");
    launched("codex", effortFlag("medium"));
    model = ran("gpt-6-astra");
    const found = await findings();
    expect(found).toHaveLength(2);
    expect(new Set(found.map((record) => record.id)).size).toBe(2);

    launched("codex", effortFlag("low"), 90);
    model = ran("gpt-6.1-sol", 150);
    expect(await findings()).toEqual([]);
  });

  /** `ms` into the running process's start second, which is all `ps lstart` tells. */
  const inStartSecond = (ms: number) => new Date(Date.parse(processes[0]!.startedAt!) + ms).toISOString();
  const createdTwoHoursAgo = (nodeId: string) => db.prepare("UPDATE nodes SET created_at = datetime('now', '-2 hours') WHERE id = ?").run(nodeId);

  it("doesn't judge authored settings against a claimed process that predates them", async () => {
    const { node, sessionName } = seat("codex", { model: "gpt-6.1-sol", effort: "low" });
    sessionRegistry.registerClaimedSession(node.id, sessionName);
    launched("codex", effortFlag("medium"), -3600);
    model = ran("gpt-6-astra", -60);

    expect(await findings()).toEqual([]);
  });

  it("judges authored settings against a process started after the node was written", async () => {
    const { node, sessionName } = seat("codex", { effort: "low" });
    createdTwoHoursAgo(node.id);
    sessionRegistry.registerClaimedSession(node.id, sessionName);
    launched("codex", effortFlag("medium"), -3600);

    expect(await findings()).toHaveLength(1);
  });

  it("doesn't order a setting written in the process's start second", async () => {
    const { node, sessionName } = seat("codex", { effort: "high" });
    launched("codex", effortFlag("medium"));
    db.prepare("UPDATE nodes SET created_at = ? WHERE id = ?").run(inStartSecond(500), node.id);
    expect(await findings()).toEqual([]);

    createdTwoHoursAgo(node.id);
    await saveEffort(sessionName, "low");
    db.prepare("UPDATE events SET created_at = ? WHERE node_id = ? AND type = 'node.effort_changed'").run(inStartSecond(500), node.id);
    expect(await findings()).toEqual([]);
  });

  it("doesn't take a model turn from the process's start second as this process's", async () => {
    seat("codex", { model: "gpt-6.1-sol" });
    launched("codex", []);
    model = { ...ran("gpt-6-astra"), observedAt: inStartSecond(500) };
    expect(await findings()).toEqual([]);

    model = { ...ran("gpt-6-astra"), observedAt: inStartSecond(1000) };
    expect(await findings()).toHaveLength(1);
  });

  it("stays quiet for a setting saved after the running process started: it hasn't been relaunched yet", async () => {
    const { node, sessionName } = seat("codex", { model: "gpt-6.1-sol" });
    createdTwoHoursAgo(node.id);
    launched("codex", effortFlag("medium"), -3600);
    model = ran("gpt-6-astra", -60);
    await saveEffort(sessionName, "low");
    const changed = await lifecycle.setModel({ seatRef: sessionName, model: "gpt-6-sol", reason: "role default" });
    if (!changed.ok) throw new Error(changed.message);

    expect(await findings()).toEqual([]);
  });

  it("doesn't judge the model on a turn recorded before this process started", async () => {
    seat("codex", { model: "gpt-6.1-sol" });
    launched("codex", [], 60);
    model = ran("gpt-6-astra", -60);

    expect(await findings()).toEqual([]);
  });

  it("compares a Claude alias through the model table, and leaves a selector with no fixed id unjudged", async () => {
    const { node } = seat("claude-code", { model: "opus" });
    launched("claude-code", []);
    model = ran("claude-opus-5-6");
    expect(await findings()).toEqual([]);

    db.prepare("UPDATE nodes SET model = 'opusplan' WHERE id = ?").run(node.id);
    model = ran("claude-sonnet-5-5");
    expect(await findings()).toEqual([]);
  });

  it("doesn't judge an alias by what an older Claude Code resolved it to (#5274)", async () => {
    seat("claude-code", { model: "opus" });
    launched("claude-code", []);
    model = { ...ran("claude-opus-5-5"), clientVersion: "2.1.354" };
    expect(await findings()).toEqual([]);

    model = { ...ran("claude-sonnet-5-5"), clientVersion: "2.1.354" };
    expect(await findings()).toHaveLength(1);
  });

  it("raises a finding for the same answer on the version the alias was measured on", async () => {
    seat("claude-code", { model: "opus" });
    launched("claude-code", []);
    model = { ...ran("claude-opus-5-5"), clientVersion: "2.1.355" };
    expect(await findings()).toHaveLength(1);
  });

  it("keeps a finding while the same process can't be read, and drops it when the seat stops", async () => {
    const { node, sessionName } = seat("codex");
    await saveEffort(sessionName, "low");
    launched("codex", effortFlag("medium"));
    expect(await findings()).toHaveLength(1);

    processes = [];
    clock += 3_600_000;
    expect((await findings()).map((record) => record.status)).toEqual(["indeterminate"]);

    db.prepare("UPDATE sessions SET status = 'exited' WHERE node_id = ?").run(node.id);
    expect(await findings()).toEqual([]);
  });

  /** Two saves after the running process started, ending on the value that was saved before it. */
  async function saveAwayAndBack(nodeId: string, sessionName: string) {
    await saveEffort(sessionName, "high");
    await saveEffort(sessionName, "low");
    db.prepare(`UPDATE events SET created_at = datetime('now', '+2 hours') WHERE seq IN
      (SELECT seq FROM events WHERE node_id = ? AND type = 'node.effort_changed' ORDER BY seq DESC LIMIT 2)`).run(nodeId);
  }

  it("drops a finding at once when the setting is saved again, even back to the same value", async () => {
    const { node, sessionName } = seat("codex");
    await saveEffort(sessionName, "low");
    launched("codex", effortFlag("medium"));
    expect(await findings()).toHaveLength(1);

    await saveAwayAndBack(node.id, sessionName);

    expect(health.list().records.filter((record) => record.detector === DETECTOR)).toEqual([]);
    expect(await findings()).toEqual([]);
  });

  it("doesn't keep a finding for a save made after the start while the seat can't be read", async () => {
    const { node, sessionName } = seat("codex");
    await saveEffort(sessionName, "low");
    launched("codex", effortFlag("medium"));
    expect(await findings()).toHaveLength(1);

    await saveAwayAndBack(node.id, sessionName);
    processes = [];

    expect(await findings()).toEqual([]);
  });

  it("shows a kept finding as indeterminate as soon as the process can't be read, and current again once it can", async () => {
    const { sessionName } = seat("codex");
    await saveEffort(sessionName, "low");
    launched("codex", effortFlag("medium"));
    const readable = processes;
    expect((await findings()).map((record) => record.status)).toEqual(["active"]);

    processes = [];
    expect((await findings()).map((record) => record.status)).toEqual(["indeterminate"]);

    processes = readable;
    expect((await findings()).map((record) => record.status)).toEqual(["active"]);
  });

  it("shows a kept model finding as indeterminate when the model can't be read", async () => {
    seat("codex", { model: "gpt-6.1-sol" });
    launched("codex", []);
    model = ran("gpt-6-astra");
    expect((await findings()).map((record) => record.status)).toEqual(["active"]);

    model = unread();
    expect((await findings()).map((record) => record.status)).toEqual(["indeterminate"]);
  });

  it("hands the model reader the process listing the pass already made", async () => {
    seat("codex", { model: "gpt-6.1-sol", effort: "low" });
    launched("codex", effortFlag("medium"));
    const listProcesses = vi.fn(async () => processes);
    let handed: NativeProcessRow[] | undefined;
    source = new SavedSettingsHealthSource({
      db, sessionRegistry,
      tmux: { getPanePid: async () => 10 },
      listProcesses,
      observeModels: async (nodes, list) => {
        handed = await list?.() as NativeProcessRow[] | undefined;
        return nodes.map(() => model);
      },
      now: () => new Date(clock),
    });

    await source.refresh();

    expect(handed).toBe(processes);
    expect(listProcesses).toHaveBeenCalledTimes(1);
  });

  it("can be disabled by health policy", () => {
    expect(() => validateHealthPolicy({ ...DEFAULT_HEALTH_POLICY, disabledDetectors: [DETECTOR] })).not.toThrow();
  });
});
