// #4273: rig seat set-env saves KEY=VALUE assignments in (and removes names from) one seat's own launch environment,
// with an audited event, and never restarts the seat or touches its peers or its rig's env.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { resolve } from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { seatRoutes } from "../src/routes/seat.js";

function eventsOfType(db: Database.Database, type: string): Array<Record<string, unknown>> {
  return (db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq").all(type) as Array<{ payload: string }>)
    .map((r) => JSON.parse(r.payload) as Record<string, unknown>);
}

describe("SeatLifecycleService.setEnv", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let service: SeatLifecycleService;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    const tmux = { probeSession: async () => ({ state: "present" }) } as unknown as TmuxAdapter;
    service = new SeatLifecycleService({ db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db), tmuxAdapter: tmux });
  });
  afterEach(() => db.close());

  function seat(logicalId: string, env?: Record<string, string>, runtime = "claude-code") {
    const rig = rigRepo.findRigsByName("env-rig")[0] ?? rigRepo.createRig("env-rig");
    const node = rigRepo.addNode(rig.id, logicalId, { runtime, cwd: "/project", ...(env ? { env } : {}) });
    const sessionName = `${logicalId.replace(".", "-")}@env-rig`;
    new SessionRegistry(db).registerSession(node.id, sessionName);
    return { node, sessionName };
  }

  it("reports an externally attached seat's running state as unknown", async () => {
    const { node, sessionName } = seat("dev.external");
    new SessionRegistry(db).updateBinding(node.id, { attachmentType: "external_cli", externalSessionName: "external" });

    expect(await service.setEnv({ seatRef: sessionName, assignments: ["MODE=demo"], unset: [], reason: "update" }))
      .toMatchObject({ ok: true, running: "unknown" });
  });

  it("merges into the seat's own env, keeps its other names, peers and rig, audits names only, and changes nothing twice", async () => {
    const { node, sessionName } = seat("dev.impl", { KEEP: "kept", WINDOW: "100000" });
    const peer = seat("dev.peer", { WINDOW: "100000" });
    rigRepo.setRigEnv(node.rigId, { SHARED: "rig" });

    const result = await service.setEnv({ seatRef: sessionName, assignments: ["WINDOW=180000", "URL=http://x/?a=b"], unset: [], reason: "longer window", operator: "lead@env-rig" });
    expect(result).toMatchObject({
      ok: true, changed: true,
      from: { KEEP: "kept", WINDOW: "100000" },
      saved: { KEEP: "kept", WINDOW: "180000", URL: "http://x/?a=b" },
      rig: { SHARED: "rig" },
      nextLaunch: { SHARED: "rig", KEEP: "kept", WINDOW: "180000", URL: "http://x/?a=b" },
      running: "yes",
      effect: expect.stringContaining("hasn't received it"),
    });
    expect(rigRepo.getEffectiveSeatEnv(node.id)).toEqual({ SHARED: "rig", KEEP: "kept", WINDOW: "180000", URL: "http://x/?a=b" });
    expect(rigRepo.readNodeEnv(peer.node.id)).toEqual({ WINDOW: "100000" });
    expect(rigRepo.getRigEnv(node.rigId)).toEqual({ SHARED: "rig" });
    expect(eventsOfType(db, "node.env_changed")).toEqual([{
      type: "node.env_changed", rigId: node.rigId, nodeId: node.id, logicalId: "dev.impl",
      set: ["WINDOW", "URL"], unset: [], reason: "longer window", operator: "lead@env-rig",
    }]);

    expect(await service.setEnv({ seatRef: sessionName, assignments: ["WINDOW=180000"], unset: ["ABSENT"], reason: "again" }))
      .toMatchObject({ ok: true, changed: false, saved: { WINDOW: "180000" } });
    expect(eventsOfType(db, "node.env_changed")).toHaveLength(1);
  });

  it("an unset removes only the seat's own value, so its rig's applies again, and an empty env is stored as none", async () => {
    const { node, sessionName } = seat("dev.impl", { SHARED: "seat" });
    rigRepo.setRigEnv(node.rigId, { SHARED: "rig" });
    const result = await service.setEnv({ seatRef: sessionName, assignments: [], unset: ["SHARED", "SHARED"], reason: "use the rig's" });
    expect(result).toMatchObject({ ok: true, changed: true, saved: {}, nextLaunch: { SHARED: "rig" }, rigDefaults: ["SHARED"] });
    expect(db.prepare("SELECT env_json FROM nodes WHERE id = ?").get(node.id)).toEqual({ env_json: null });
    expect(eventsOfType(db, "node.env_changed")).toEqual([expect.objectContaining({ set: [], unset: ["SHARED"] })]);
  });

  it.each([["claude-code", "CLAUDE_CONFIG_DIR"], ["codex", "CODEX_HOME"]])(
    "gives distinct set and unset guidance for the %s runtime home", async (runtime, name) => {
      const home = resolve("existing-home");
      const { node, sessionName } = seat("dev.impl", { [name]: home }, runtime);
      const input = { seatRef: sessionName, reason: "update home" };
      expect(await service.setEnv({ ...input, assignments: [`${name}=${resolve("replacement")}`], unset: [] }))
        .toMatchObject({ ok: false, code: "invalid_env", message: expect.stringContaining("rig seat record-runtime-home") });
      const unset = await service.setEnv({ ...input, assignments: [], unset: [name] });
      expect(unset).toMatchObject({ ok: false, code: "invalid_env", message: expect.stringContaining("cannot unset") });
      expect(unset).not.toMatchObject({ message: expect.stringContaining("record-runtime-home") });
      expect(rigRepo.readNodeEnv(node.id)).toEqual({ [name]: home });
      expect(eventsOfType(db, "node.env_changed")).toEqual([]);
    },
  );

  it("lets Pi change its declared home and reports the rig or selected account home after unset", async () => {
    const { node, sessionName } = seat("dev.impl", undefined, "pi");
    const memberHome = resolve("pi-member");
    const rigHome = resolve("pi-rig");
    const selectedHome = resolve("pi-selected");
    const input = { seatRef: sessionName, reason: "update Pi home" };
    const set = { ...input, assignments: [`PI_CODING_AGENT_DIR=${memberHome}`], unset: [] };
    const unset = { ...input, assignments: [], unset: ["PI_CODING_AGENT_DIR"] };
    rigRepo.setRigEnv(node.rigId, { PI_CODING_AGENT_DIR: rigHome });

    expect(await service.setEnv(set)).toMatchObject({ ok: true, saved: { PI_CODING_AGENT_DIR: memberHome }, nextLaunch: { PI_CODING_AGENT_DIR: memberHome } });
    expect(await service.setEnv(unset)).toMatchObject({ ok: true, saved: {}, nextLaunch: { PI_CODING_AGENT_DIR: rigHome }, rigDefaults: ["PI_CODING_AGENT_DIR"] });

    db.prepare("UPDATE nodes SET account_home = ? WHERE id = ?").run(selectedHome, node.id);
    expect(await service.setEnv(set)).toMatchObject({ ok: true, saved: { PI_CODING_AGENT_DIR: memberHome }, nextLaunch: { PI_CODING_AGENT_DIR: selectedHome } });
    const result = await service.setEnv(unset);
    expect(result).toMatchObject({ ok: true, saved: {}, nextLaunch: { PI_CODING_AGENT_DIR: selectedHome } });
    expect(result).not.toHaveProperty("rigDefaults");
    expect(rigRepo.getRigEnv(node.rigId)).toEqual({ PI_CODING_AGENT_DIR: rigHome });
  });

  it("allows an unrelated runtime to set the home names and unset them back to rig defaults or absence", async () => {
    const { node, sessionName } = seat("dev.impl", undefined, "terminal");
    const rigHome = resolve("rig-claude");
    const claudeHome = resolve("member-claude");
    const codexHome = resolve("member-codex");
    rigRepo.setRigEnv(node.rigId, { CLAUDE_CONFIG_DIR: rigHome });
    const input = { seatRef: sessionName, reason: "update launch settings" };
    expect(await service.setEnv({ ...input, assignments: [`CLAUDE_CONFIG_DIR=${claudeHome}`, `CODEX_HOME=${codexHome}`], unset: [] }))
      .toMatchObject({ ok: true, saved: { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome } });
    const result = await service.setEnv({ ...input, assignments: [], unset: ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] });
    expect(result).toMatchObject({ ok: true, saved: {}, nextLaunch: { CLAUDE_CONFIG_DIR: rigHome }, rigDefaults: ["CLAUDE_CONFIG_DIR"] });
    expect(result).not.toHaveProperty("nextLaunch.CODEX_HOME");
  });

  it("refuses bad input and a missing reason, saving nothing", async () => {
    const { node, sessionName } = seat("dev.impl", { KEEP: "kept" });
    const refusals: Array<[string[], string[], string, string]> = [
      [[], [], "r", "missing_env"],
      [["NOVALUE"], [], "r", "invalid_env"],
      [["EMPTY="], [], "r", "invalid_env"],
      [["lower=1"], [], "r", "invalid_env"],
      [["OPENRIG_X=1"], [], "r", "invalid_env"],
      [["A=1", "A=2"], [], "r", "invalid_env"],
      [["A=1"], ["A"], "r", "invalid_env"],
      [[], ["bad-name"], "r", "invalid_env"],
      [["A=1"], [], " ", "missing_reason"],
    ];
    for (const [assignments, unset, reason, code] of refusals) {
      expect(await service.setEnv({ seatRef: sessionName, assignments, unset, reason }), JSON.stringify([assignments, unset]))
        .toMatchObject({ ok: false, code });
    }
    expect(rigRepo.readNodeEnv(node.id)).toEqual({ KEEP: "kept" });
    expect(eventsOfType(db, "node.env_changed")).toEqual([]);
  });

  it("refuses a seat whose stored env can't be read instead of replacing it", async () => {
    const { node, sessionName } = seat("dev.impl");
    db.prepare("UPDATE nodes SET env_json = ? WHERE id = ?").run("{not json", node.id);
    expect(await service.setEnv({ seatRef: sessionName, assignments: ["A=1"], unset: [], reason: "r" }))
      .toMatchObject({ ok: false, code: "env_unavailable" });
    expect(db.prepare("SELECT env_json FROM nodes WHERE id = ?").get(node.id)).toEqual({ env_json: "{not json" });
  });
});

describe("POST /set-env with lists that aren't lists of strings", () => {
  it.each([JSON.stringify({ set: "A=1" }), JSON.stringify({ set: [1] }), JSON.stringify({ unset: [null] })])
    ("answers 400 for %s", async (body) => {
      const response = await seatRoutes.request("/set-env/dev.impl", { method: "POST", headers: { "content-type": "application/json" }, body });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false });
    });
});
