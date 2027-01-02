import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { checkpointsSchema } from "../src/db/migrations/005_checkpoints.js";
import { agentspecRebootSchema } from "../src/db/migrations/014_agentspec_reboot.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import type { TmuxOptionDefaultsApplier } from "../src/domain/tmux-option-defaults.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { tmuxAttachCommand } from "../src/adapters/tmux-server.js";
import type { PersistedEvent } from "../src/domain/types.js";
import { createFullTestDb } from "./helpers/test-app.js";

function setupDb(): Database.Database {
  return createFullTestDb();
}

function mockTmuxAdapter(overrides?: {
  createSession?: (name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>;
  killSession?: (name: string) => Promise<TmuxResult>;
  listPanes?: (target: string) => Promise<Array<{ id: string }>>;
}): TmuxAdapter {
  return {
    createSession: overrides?.createSession ?? (async () => ({ ok: true as const })),
    killSession: overrides?.killSession ?? (async () => ({ ok: true as const })),
    listSessions: async () => [],
    listWindows: async () => [],
    listPanes: overrides?.listPanes ?? (async () => []),
    hasSession: async () => false,
    sendText: async () => ({ ok: true as const }),
    sendKeys: async () => ({ ok: true as const }),
  } as unknown as TmuxAdapter;
}

describe("NodeLauncher", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
  });

  afterEach(() => {
    db.close();
  });

  function createLauncher(
    tmux?: TmuxAdapter,
    sessionEnv?: Record<string, string | undefined>,
    tmuxOptionDefaults?: TmuxOptionDefaultsApplier,
  ) {
    return new NodeLauncher({
      db,
      rigRepo,
      sessionRegistry,
      eventBus,
      tmuxAdapter: tmux ?? mockTmuxAdapter(),
      sessionEnv,
      tmuxOptionDefaults,
    });
  }

  function seedRigWithNode() {
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, "dev1-impl", {
      role: "worker",
      runtime: "claude-code",
    });
    return { rig, node };
  }

  it("records the folder each launch starts the seat in: a run's own folder, else the saved one", async () => {
    const rig = rigRepo.createRig("r01");
    const saved = "/saved/folder", run = "/run/folder";
    const moved = rigRepo.addNode(rig.id, "dev1-impl", { runtime: "claude-code", cwd: saved });
    const stays = rigRepo.addNode(rig.id, "dev2-impl", { runtime: "claude-code", cwd: saved });
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>().mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    expect((await launcher.launchNode(rig.id, "dev1-impl", { cwd: run })).ok).toBe(true);
    expect((await launcher.launchNode(rig.id, "dev2-impl")).ok).toBe(true);

    const launchedIn = (nodeId: string) => (db.prepare("SELECT launched_cwd FROM sessions WHERE node_id = ?").get(nodeId) as { launched_cwd: string | null }).launched_cwd;
    expect(launchedIn(moved.id)).toBe(run);
    expect(launchedIn(stays.id)).toBe(saved);
    // The run's folder is this launch's only: the seat's saved folder is unchanged.
    expect(rigRepo.getRig(rig.id)!.nodes.find((n) => n.id === moved.id)!.cwd).toBe(saved);
    expect(createSpy.mock.calls.map((call) => call[1])).toEqual([run, saved]);
  });

  it("a missing pane at registration immediately projects attention", async () => {
    const { rig } = seedRigWithNode();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // SQLite keeps its real clock; freeze registration safely after that floor.
      vi.setSystemTime(Date.now() + 60_000);
      const result = await createLauncher().launchNode(rig.id, "dev1-impl");
      expect(result.ok).toBe(true);
      expect(getNodeInventory(db, rig.id)[0]).toMatchObject({
        startupStatus: "attention_required", identityVerdict: { verdict: "pane_missing", reason: "pane_pid_gone" },
      });
    } finally { vi.useRealTimers(); }
  });

  it("happy path: derives name, creates tmux, persists session+binding+event in one txn, notifies", async () => {
    const { rig, node } = seedRigWithNode();
    const notifications: PersistedEvent[] = [];
    eventBus.subscribe((e) => notifications.push(e));

    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    const result = await launcher.launchNode(rig.id, "dev1-impl");

    expect(result.ok).toBe(true);
    expect(createSpy).toHaveBeenCalledOnce();

    // DB: session exists
    const sessions = sessionRegistry.getSessionsForRig(rig.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.status).toBe("running");

    // DB: binding exists
    const fullRig = rigRepo.getRig(rig.id);
    const launchedNode = fullRig!.nodes.find((n) => n.logicalId === "dev1-impl");
    expect(launchedNode!.binding).not.toBeNull();

    // DB: event exists
    const events = db
      .prepare("SELECT * FROM events WHERE type = 'node.launched'")
      .all();
    expect(events).toHaveLength(1);

    // Subscriber notified
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.type).toBe("node.launched");
  });

  it("adds runtime-scoped launch env (OMP provider keys) to that runtime's seats only", async () => {
    const rig = rigRepo.createRig("r02");
    rigRepo.addNode(rig.id, "omp-worker", { role: "worker", runtime: "omp" });
    rigRepo.addNode(rig.id, "claude-worker", { role: "worker", runtime: "claude-code" });
    const envs: Record<string, Record<string, string> | undefined> = {};
    const launcher = new NodeLauncher({
      db, rigRepo, sessionRegistry, eventBus,
      tmuxAdapter: mockTmuxAdapter({ createSession: async (name, _cwd, env) => { envs[name] = env; return { ok: true }; } }),
      sessionEnv: { OPENRIG_HOME: "/home" },
      runtimeSessionEnv: { omp: { MISTRAL_API_KEY: "omp-only" } },
    });
    const omp = await launcher.launchNode(rig.id, "omp-worker");
    const claude = await launcher.launchNode(rig.id, "claude-worker");
    expect(omp.ok && claude.ok).toBe(true);
    if (!omp.ok || !claude.ok) return;
    expect(envs[omp.sessionName]).toMatchObject({ OPENRIG_HOME: "/home", MISTRAL_API_KEY: "omp-only" });
    expect(envs[claude.sessionName]).toMatchObject({ OPENRIG_HOME: "/home" });
    expect(envs[claude.sessionName]).not.toHaveProperty("MISTRAL_API_KEY");
  });

  it("launchNode commits the created session's sole live pane with its session and binding", async () => {
    const { rig, node } = seedRigWithNode();
    const listPanes = vi.fn(async () => [{ id: "%fresh" }]);
    const launcher = createLauncher(mockTmuxAdapter({ listPanes }));

    const result = await launcher.launchNode(rig.id, "dev1-impl", { occupantKind: "fresh" });

    expect(result.ok).toBe(true);
    expect(listPanes).toHaveBeenCalledWith(result.ok ? result.sessionName : "");
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBe("%fresh");
    expect(sessionRegistry.currentOccupantTenure(node.id)?.kind).toBe("fresh");
  });

  it("derived session name is correct (rig.name + '-' + logicalId)", async () => {
    const { rig } = seedRigWithNode();
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    await launcher.launchNode(rig.id, "dev1-impl");

    expect(createSpy.mock.calls[0]![0]).toBe("r01-dev1-impl");
  });

  it("passes runtime hook env to tmux session creation without putting it in provider config", async () => {
    const rig = rigRepo.createRig("test-rig");
    rigRepo.addNode(rig.id, "dev-qa", {
      role: "worker",
      runtime: "codex",
    });
    const createSpy = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }), {
      OPENRIG_URL: "http://127.0.0.1:7644",
      OPENRIG_ACTIVITY_HOOK_TOKEN: "secret-token",
    });

    await launcher.launchNode(rig.id, "dev-qa");

    expect(createSpy.mock.calls[0]![2]).toEqual({
      OPENRIG_NODE_ID: expect.any(String),
      OPENRIG_SESSION_NAME: "r00-test-rig-dev-qa",
      OPENRIG_RUNTIME: "codex",
      OPENRIG_AGENT_LOGICAL_ID: "dev-qa",
      OPENRIG_OCCUPANT_GENERATION: expect.any(String),
      OPENRIG_URL: "http://127.0.0.1:7644",
      OPENRIG_ACTIVITY_HOOK_TOKEN: "secret-token",
    });
  });

  it("passes a dynamically added node's logicalId and permissionPolicy to its launch", async () => {
    const rig = rigRepo.createRig("r03");
    rigRepo.addNode(rig.id, "investigator", {
      role: "worker",
      runtime: "kimchi-tui",
      permissionPolicy: "builtin:auto",
    });
    const createSpy = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    await launcher.launchNode(rig.id, "investigator");

    expect(createSpy.mock.calls[0]![2]).toMatchObject({
      OPENRIG_AGENT_LOGICAL_ID: "investigator",
      OPENRIG_PERMISSION_POLICY: "builtin:auto",
    });
  });

  it("omits OPENRIG_PERMISSION_POLICY (not an empty string) when the node has no member-level override", async () => {
    const { rig } = seedRigWithNode(); // seeded with no permissionPolicy
    const createSpy = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    await launcher.launchNode(rig.id, "dev1-impl");

    expect(createSpy.mock.calls[0]![2]).toMatchObject({ OPENRIG_AGENT_LOGICAL_ID: "dev1-impl" });
    expect(createSpy.mock.calls[0]![2]).not.toHaveProperty("OPENRIG_PERMISSION_POLICY");
  });

  it("carries the exact prelaunch reservation into tmux and registers that same generation", async () => {
    const { rig, node } = seedRigWithNode();
    let launchEnv: Record<string, string> | undefined;
    const launcher = createLauncher(
      mockTmuxAdapter({
        createSession: async (_name, _cwd, env) => {
          launchEnv = env;
          return { ok: true };
        },
      }),
      { OPENRIG_OCCUPANT_GENERATION: "stale-ambient-generation" },
    );

    const result = await launcher.launchNode(rig.id, "dev1-impl");

    expect(result.ok).toBe(true);
    expect(launchEnv?.OPENRIG_OCCUPANT_GENERATION).toMatch(/^[0-9a-f-]{36}$/i);
    expect(launchEnv?.OPENRIG_OCCUPANT_GENERATION).not.toBe("stale-ambient-generation");
    expect(sessionRegistry.currentOccupantTenure(node.id)?.generationUuid)
      .toBe(launchEnv?.OPENRIG_OCCUPANT_GENERATION);
  });

  it("keeps launch fail-open and omits generation when the tenure ledger is unavailable", async () => {
    const { rig } = seedRigWithNode();
    db.exec("DROP TABLE occupant_tenures");
    let launchEnv: Record<string, string> | undefined;
    const launcher = createLauncher(mockTmuxAdapter({
      createSession: async (_name, _cwd, env) => {
        launchEnv = env;
        return { ok: true };
      },
    }));

    const result = await launcher.launchNode(rig.id, "dev1-impl");

    expect(result.ok).toBe(true);
    expect(launchEnv).not.toHaveProperty("OPENRIG_OCCUPANT_GENERATION");
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(1);
  });

  it("explicit sessionName override used when provided", async () => {
    const { rig } = seedRigWithNode();
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    await launcher.launchNode(rig.id, "dev1-impl", { sessionName: "r99-custom1-worker" });

    expect(createSpy.mock.calls[0]![0]).toBe("r99-custom1-worker");
  });

  it("valid logical IDs 'orchestrator' and 'worker' produce launchable names", async () => {
    const rig = rigRepo.createRig("r01");
    rigRepo.addNode(rig.id, "orchestrator", { role: "orchestrator" });
    rigRepo.addNode(rig.id, "worker", { role: "worker" });
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    const r1 = await launcher.launchNode(rig.id, "orchestrator");
    const r2 = await launcher.launchNode(rig.id, "worker");

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(createSpy.mock.calls[0]![0]).toBe("r01-orchestrator");
    expect(createSpy.mock.calls[1]![0]).toBe("r01-worker");
  });

  it("non-managed rig name is normalized to a managed session name", async () => {
    const rig = rigRepo.createRig("badname");
    rigRepo.addNode(rig.id, "worker");
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    const result = await launcher.launchNode(rig.id, "worker");

    expect(result.ok).toBe(true);
    expect(createSpy.mock.calls[0]![0]).toBe("r00-badname-worker");
  });

  it("node not found -> error", async () => {
    const rig = rigRepo.createRig("r01");
    const launcher = createLauncher();

    const result = await launcher.launchNode(rig.id, "nonexistent");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("node_not_found");
    }
  });

  it("node already bound -> error", async () => {
    const { rig, node } = seedRigWithNode();
    // Pre-bind the node
    sessionRegistry.updateBinding(node.id, { tmuxSession: "r01-dev1-impl" });
    const launcher = createLauncher();

    const result = await launcher.launchNode(rig.id, "dev1-impl");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("already_bound");
    }
  });

  it("#3253: processLimitsMode is passed through to createSession, and its absence keeps the fresh default", async () => {
    const { rig } = seedRigWithNode();
    const createSpy = vi.fn(async (..._args: unknown[]) => ({ ok: true as const }));
    const tmux = mockTmuxAdapter({ createSession: createSpy as never });
    await createLauncher(tmux).launchNode(rig.id, "dev1-impl", { processLimitsMode: "recovery" });
    expect(createSpy.mock.calls[0]![3]).toEqual({ processLimitsMode: "recovery" });

    const other = rigRepo.createRig("r02");
    rigRepo.addNode(other.id, "dev1-impl", { role: "worker", runtime: "claude-code" });
    await createLauncher(tmux).launchNode(other.id, "dev1-impl");
    expect(createSpy.mock.calls[1]![3]).toBeUndefined();
  });

  it("#3253: a launch that went on without the limit carries the notice", async () => {
    const { rig } = seedRigWithNode();
    const notice = { state: "not_applied" as const, kind: "unverified" as const, retryable: true,
      reason: "the user manager timed out", requested: { tasksMax: 256 } };
    const launcher = createLauncher(mockTmuxAdapter({ createSession: async () => ({ ok: true as const, processLimits: notice }) }));
    const result = await launcher.launchNode(rig.id, "dev1-impl", { processLimitsMode: "recovery" });
    expect(result).toMatchObject({ ok: true, processLimits: notice });
  });

  it("#3253: a refused fresh launch keeps code, retryable and processLimits", async () => {
    const { rig } = seedRigWithNode();
    const problem = { kind: "unverified" as const, reason: "the user manager timed out", requested: { tasksMax: 256 } };
    const launcher = createLauncher(mockTmuxAdapter({ createSession: async () => ({ ok: false as const,
      code: "process_limits_unverified", message: "not started", retryable: true, processLimits: problem }) }));
    const result = await launcher.launchNode(rig.id, "dev1-impl");
    expect(result).toEqual({ ok: false, code: "process_limits_unverified", message: "not started", retryable: true, processLimits: problem });
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(0);
  });

  it("tmux createSession fails -> no DB rows", async () => {
    const { rig } = seedRigWithNode();
    const killSpy = vi.fn(async () => ({ ok: true as const }));
    const launcher = createLauncher(
      mockTmuxAdapter({
        createSession: async () => ({
          ok: false as const,
          code: "duplicate_session",
          message: "duplicate session",
        }),
        killSession: killSpy,
      })
    );

    const result = await launcher.launchNode(rig.id, "dev1-impl");

    expect(result.ok).toBe(false);

    // No session/binding/event rows
    const sessions = sessionRegistry.getSessionsForRig(rig.id);
    expect(sessions).toHaveLength(0);
    const fullRig = rigRepo.getRig(rig.id);
    const node = fullRig!.nodes.find((n) => n.logicalId === "dev1-impl");
    expect(node!.binding).toBeNull();
    const events = db
      .prepare("SELECT * FROM events WHERE type = 'node.launched'")
      .all();
    expect(events).toHaveLength(0);
    expect(killSpy).not.toHaveBeenCalled();
  });

  describe("a session of the seat's name already exists on the tmux server", () => {
    // Every OpenRig home names a seat's session the same way, so tmux's own "duplicate session" can be another home's seat,
    // this home's own from an earlier run, or anyone's. The OPENRIG_HOME in that session's own environment tells which.
    let homes: string;
    beforeEach(() => {
      homes = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launch-namesake-")));
      fs.mkdirSync(path.join(homes, "a"));
      fs.mkdirSync(path.join(homes, "b"));
    });
    afterEach(() => fs.rmSync(homes, { recursive: true, force: true }));
    const launch = async (owner: () => string | undefined | Error) => {
      const { rig } = seedRigWithNode();
      const killSession = vi.fn(async () => ({ ok: true as const }));
      const getSessionEnv = vi.fn(async () => { const value = owner(); if (value instanceof Error) throw value; return value; });
      const tmux = { ...mockTmuxAdapter({ killSession, createSession: async () => ({ ok: false as const, code: "duplicate_session",
        message: "Command failed: tmux source-file /x/staging.txt\nduplicate session: r01-dev1-impl\n" }) }), getSessionEnv } as unknown as TmuxAdapter;
      const result = await createLauncher(tmux, { OPENRIG_HOME: path.join(homes, "b") }).launchNode(rig.id, "dev1-impl");
      // The session's own environment is what's read, and whoever's it is, it's left as it is; nothing of this launch is recorded.
      expect(getSessionEnv.mock.calls).toEqual([["r01-dev1-impl", "OPENRIG_HOME"]]);
      expect(killSession).not.toHaveBeenCalled();
      expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(0);
      if (result.ok) throw new Error("the launch should have failed");
      expect(result.code).toBe("duplicate_session");
      return result.message;
    };
    const lookAndStop = `Look at it with \`${tmuxAttachCommand("r01-dev1-impl")}\`; if it isn't needed, stop it with `
      + `\`tmux -S /tmp/tmux-${process.getuid!()}/default kill-session -t '=r01-dev1-impl:'\`, then try again.`;

    it("another OpenRig home's: names that home and how to give this home its own tmux server", async () => {
      expect(await launch(() => path.join(homes, "a"))).toBe(`tmux session "r01-dev1-impl" already exists on this daemon's tmux `
        + `server, started by another OpenRig home (${path.join(homes, "a")}). Every home uses the same session names, so two homes on `
        + "one tmux server can't both run this seat; the other home's session was left alone. Give this home its own tmux server: "
        + "run `rig config set terminal.tmux_server isolated`, then restart this home's daemon (an OPENRIG_TMUX_SERVER set where the daemon starts wins over this setting: change it there instead).");
    });

    it("this home's own, from an earlier run its records no longer list: how to look at it and stop it", async () => {
      // The same home spelled through a symlink is still this home.
      if (process.platform !== "win32") fs.symlinkSync(path.join(homes, "b"), path.join(homes, "b-link"));
      expect(await launch(() => path.join(homes, process.platform === "win32" ? "b" : "b-link"))).toBe(`tmux session "r01-dev1-impl" `
        + "already exists on this daemon's tmux server. This OpenRig home started it, but no seat in its records is bound to it, so "
        + `it's left from an earlier run (from before the home's database was reset, say). It was left running. ${lookAndStop}`);
    });

    it("this seat's own earlier session, kept with its pane by a stop or a wake that didn't finish: says so, and how to start the seat", async () => {
      const { rig, node } = seedRigWithNode();
      const earlier = sessionRegistry.registerSession(node.id, "r01-dev1-impl");
      sessionRegistry.updateStatus(earlier.id, "exited");
      const tmux = { ...mockTmuxAdapter({ createSession: async () => ({ ok: false as const, code: "duplicate_session",
        message: "duplicate session: r01-dev1-impl\n" }) }), getSessionEnv: async () => path.join(homes, "b") } as unknown as TmuxAdapter;
      const result = await createLauncher(tmux, { OPENRIG_HOME: path.join(homes, "b") }).launchNode(rig.id, "dev1-impl");
      if (result.ok) throw new Error("the launch should have failed");
      expect(result.message).toBe(`tmux session "r01-dev1-impl" already exists on this daemon's tmux server: it's this seat's own `
        + "earlier session, kept with its pane by a stop or by a wake that didn't finish, so a new one can't start beside it. "
        + `Look at it with \`${tmuxAttachCommand("r01-dev1-impl")}\`; to start the seat again, stop it with `
        + `\`tmux -S /tmp/tmux-${process.getuid!()}/default kill-session -t '=r01-dev1-impl:'\`, then launch the seat again.`);
      expect(result.message).not.toContain("database was reset");
    });

    it.each([
      ["names no home", () => undefined],
      ["names a home that isn't here (one since moved)", () => path.join(homes, "moved-away")],
      ["names a relative home", () => "relative/home"],
      ["can't be read", () => new Error("Cannot read the session's launch environment.")],
    ] as Array<[string, () => string | undefined | Error]>)("one that %s: how to look at it, stop it, or keep this home apart", async (_why, owner) => {
      expect(await launch(owner)).toBe("tmux session \"r01-dev1-impl\" already exists on this daemon's tmux server, and it doesn't "
        + "name the OpenRig home that started it (you or another program may have made it, or an older OpenRig). It was left "
        + `running. ${lookAndStop} To keep this home's seats apart from other sessions, give it its own tmux server: run `
        + "`rig config set terminal.tmux_server isolated`, then restart this home's daemon (an OPENRIG_TMUX_SERVER set where the daemon starts wins over this setting: change it there instead).");
    });
  });

  it("DB transaction fails after session+binding but before event -> rollback all, killSession attempted", async () => {
    const { rig } = seedRigWithNode();
    const killSpy = vi.fn<(name: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });

    // Sabotage the events table so persistWithinTransaction fails AFTER
    // session + binding inserts have already executed within the transaction.
    // This proves rollback removes the session and binding rows too.
    db.exec("DROP TABLE events");
    db.exec(
      "CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), CONSTRAINT force_fail CHECK(length(type) < 1))"
    );

    const launcher = createLauncher(
      mockTmuxAdapter({
        createSession: async () => ({ ok: true as const }),
        killSession: killSpy,
      })
    );

    const result = await launcher.launchNode(rig.id, "dev1-impl");

    expect(result.ok).toBe(false);
    // killSession was attempted (tmux cleanup)
    expect(killSpy).toHaveBeenCalledOnce();
    // No partial session rows (rolled back)
    const sessions = db.prepare("SELECT * FROM sessions").all();
    expect(sessions).toHaveLength(0);
    // No partial binding rows (rolled back)
    const bindings = db.prepare("SELECT * FROM bindings").all();
    expect(bindings).toHaveLength(0);
    // No event rows (insert failed)
    const events = db.prepare("SELECT * FROM events").all();
    expect(events).toHaveLength(0);
  });

  it("event row exists in DB after launch (atomic with session+binding)", async () => {
    const { rig } = seedRigWithNode();
    const launcher = createLauncher();

    await launcher.launchNode(rig.id, "dev1-impl");

    const events = db
      .prepare("SELECT * FROM events WHERE type = 'node.launched' AND rig_id = ?")
      .all(rig.id) as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]!.payload);
    expect(payload.type).toBe("node.launched");
    expect(payload.rigId).toBe(rig.id);
    expect(payload.logicalId).toBe("dev1-impl");
  });

  it("emitted event has correct rigId, nodeId, logicalId, sessionName", async () => {
    const { rig, node } = seedRigWithNode();
    const notifications: PersistedEvent[] = [];
    eventBus.subscribe((e) => notifications.push(e));
    const launcher = createLauncher();

    await launcher.launchNode(rig.id, "dev1-impl");

    expect(notifications).toHaveLength(1);
    const event = notifications[0]!;
    expect(event.type).toBe("node.launched");
    if (event.type === "node.launched") {
      expect(event.rigId).toBe(rig.id);
      expect(event.nodeId).toBe(node.id);
      expect(event.logicalId).toBe("dev1-impl");
      expect(event.sessionName).toBe("r01-dev1-impl");
    }
  });

  it("after launch, getRig shows binding for node", async () => {
    const { rig } = seedRigWithNode();
    const launcher = createLauncher();

    await launcher.launchNode(rig.id, "dev1-impl");

    const fullRig = rigRepo.getRig(rig.id);
    const node = fullRig!.nodes.find((n) => n.logicalId === "dev1-impl");
    expect(node!.binding).not.toBeNull();
    expect(node!.binding!.tmuxSession).toBe("r01-dev1-impl");
  });

  it("after launch, getSessionsForRig shows session with correct name", async () => {
    const { rig } = seedRigWithNode();
    const launcher = createLauncher();

    await launcher.launchNode(rig.id, "dev1-impl");

    const sessions = sessionRegistry.getSessionsForRig(rig.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionName).toBe("r01-dev1-impl");
  });

  it("returns the newly created session when older sessions already exist for the node", async () => {
    const { rig, node } = seedRigWithNode();
    const older = sessionRegistry.registerSession(node.id, "r01-dev1-impl");
    sessionRegistry.updateStatus(older.id, "exited");

    const launcher = createLauncher();
    const result = await launcher.launchNode(rig.id, "dev1-impl");

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.session.id).not.toBe(older.id);
    expect(result.session.status).toBe("running");

    const sessions = sessionRegistry.getSessionsForRig(rig.id).filter((s) => s.nodeId === node.id);
    const newest = sessions.reduce((latest, session) => (session.id > latest.id ? session : latest));
    expect(result.session.id).toBe(newest.id);
  });

  it("exactly 1 event row and exactly 1 subscriber notification (no duplication)", async () => {
    const { rig } = seedRigWithNode();
    const notifications: PersistedEvent[] = [];
    eventBus.subscribe((e) => notifications.push(e));
    const launcher = createLauncher();

    await launcher.launchNode(rig.id, "dev1-impl");

    // Exactly 1 DB row
    const eventRows = db
      .prepare("SELECT * FROM events WHERE type = 'node.launched'")
      .all();
    expect(eventRows).toHaveLength(1);

    // Exactly 1 subscriber notification
    expect(notifications).toHaveLength(1);
  });

  it("canonical session name with @ accepted when passed as opts.sessionName", async () => {
    const rig = rigRepo.createRig("auth-feats");
    rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    const result = await launcher.launchNode(rig.id, "dev.impl", {
      sessionName: "dev-impl@auth-feats",
    });

    expect(result.ok).toBe(true);
    expect(createSpy.mock.calls[0]![0]).toBe("dev-impl@auth-feats");

    // Session persisted with canonical name
    const sessions = sessionRegistry.getSessionsForRig(rig.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionName).toBe("dev-impl@auth-feats");
  });

  it("constructor throws if services use mismatched db handles", () => {
    const otherDb = createDb();
    migrate(otherDb, [coreSchema, bindingsSessionsSchema, eventsSchema]);
    const otherRepo = new RigRepository(otherDb);

    expect(
      () =>
        new NodeLauncher({
          db,
          rigRepo: otherRepo, // different handle
          sessionRegistry,
          eventBus,
          tmuxAdapter: mockTmuxAdapter(),
        })
    ).toThrow(/same db handle/);

    otherDb.close();
  });

  describe("transcript integration", () => {
    it("starts the transcript rotation timer on successful launch when TranscriptStore is enabled", async () => {
      const {
        getActiveRotationCount,
        clearAllTranscriptRotationsForTest,
      } = await import("../src/domain/transcript-rotation.js");
      clearAllTranscriptRotationsForTest();
      const { rig } = seedRigWithNode();
      const tmux = mockTmuxAdapter({
        createSession: async () => ({ ok: true as const }),
      });

      const { TranscriptStore } = await import("../src/domain/transcript-store.js");
      const transcriptStore = new TranscriptStore({ transcriptsRoot: "/tmp/test-transcripts", enabled: true });
      vi.spyOn(transcriptStore, "ensureTranscriptDir").mockReturnValue(true);

      const launcher = new NodeLauncher({
        db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, transcriptStore,
      });

      const result = await launcher.launchNode(rig.id, "dev1-impl");
      expect(result.ok).toBe(true);
      // Rotation timer registered for the launched session.
      expect(getActiveRotationCount()).toBeGreaterThan(0);
      if (result.ok) {
        expect(result.warnings).toBeUndefined();
      }
      clearAllTranscriptRotationsForTest();
    });

    it("warns and still succeeds when the transcript directory cannot be created", async () => {
      const { rig } = seedRigWithNode();
      const tmux = mockTmuxAdapter({
        createSession: async () => ({ ok: true as const }),
      });

      const { TranscriptStore } = await import("../src/domain/transcript-store.js");
      const transcriptStore = new TranscriptStore({ transcriptsRoot: "/tmp/test-transcripts", enabled: true });
      vi.spyOn(transcriptStore, "ensureTranscriptDir").mockReturnValue(false);

      const launcher = new NodeLauncher({
        db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, transcriptStore,
      });

      const result = await launcher.launchNode(rig.id, "dev1-impl");
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.warnings).toBeDefined();
        expect(result.warnings!.length).toBe(1);
        expect(result.warnings![0]).toContain("Transcript directory creation failed");
      }
    });
  });

  describe("env var projection", () => {
    it("passes OPENRIG_NODE_ID and OPENRIG_SESSION_NAME to createSession", async () => {
      const { rig, node } = seedRigWithNode();
      const createSpy = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>>()
        .mockResolvedValue({ ok: true });
      const tmux = mockTmuxAdapter({ createSession: createSpy });
      const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });

      const result = await launcher.launchNode(rig.id, "dev1-impl");
      expect(result.ok).toBe(true);
      expect(createSpy).toHaveBeenCalledOnce();

      const envArg = createSpy.mock.calls[0]![2];
      expect(envArg).toBeDefined();
      expect(envArg!.OPENRIG_NODE_ID).toBe(node.id);
      expect(envArg!.OPENRIG_SESSION_NAME).toContain("dev1-impl");
    });
  });

  // OPR.0.4.6.02 S1 — the shared tmux option-defaults applier is invoked on the
  // JUST-CREATED session, and its warnings fold into the launch result.
  describe("tmux option defaults (OPR.0.4.6.02 S1)", () => {
    it("applies option defaults to the created session and folds applier warnings", async () => {
      const { rig } = seedRigWithNode();
      const applyToFreshSessionByScope = vi.fn(async () => ({ session: ['tmux "mouse" option not set for r01-dev1-impl: boom'], server: [] }));
      const applier = { applyToFreshSessionByScope } as unknown as TmuxOptionDefaultsApplier;

      const result = await createLauncher(undefined, undefined, applier).launchNode(rig.id, "dev1-impl");

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      // Applied exactly once, to the just-created session name (never a pre-existing one).
      expect(applyToFreshSessionByScope).toHaveBeenCalledTimes(1);
      expect(applyToFreshSessionByScope).toHaveBeenCalledWith(result.sessionName);
      // The applier's non-fatal warnings ride the launch result.
      expect(result.warnings).toContain('tmux "mouse" option not set for r01-dev1-impl: boom');
    });

    it("folds the session's own non-fatal warnings (the #771 identity cleanup) into the launch result", async () => {
      const { rig } = seedRigWithNode();
      const createSession = vi.fn(async () => ({ ok: true as const, warnings: ["identity cleanup skipped: boom"] }));
      const result = await createLauncher(mockTmuxAdapter({ createSession })).launchNode(rig.id, "dev1-impl");
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      expect(result.warnings).toContain("identity cleanup skipped: boom");
    });

    it("without an applier injected, launch succeeds and applies nothing (existing-behavior safety)", async () => {
      const { rig } = seedRigWithNode();
      const result = await createLauncher().launchNode(rig.id, "dev1-impl");
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      expect(result.warnings).toBeUndefined();
    });
  });

});
