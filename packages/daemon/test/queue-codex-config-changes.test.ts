// What OpenRig wrote to a Codex config while starting its Codex seats reaches the person's conversation once: on the reply to
// its handover, or, when the writes came later (the team's own launch), to its next close. The kernel's Codex seats write it
// after `rig daemon start` has returned, so no output the person's agent read showed it. A seat's own writes don't take it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { CodexConfigChanges } from "../src/domain/codex-config-changes.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";

const SEAT = "lead@team";
const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
const CONFIG = "/home/sam/.codex/config.toml";
const WRITTEN = '[mcp_servers.exa]\nurl = "https://mcp.exa.ai/mcp"\n';
const TOLD = "OpenRig changed Codex config while starting its Codex seats. Tell the person in your next message to them, naming each "
  + `change: OpenRig changed ${CONFIG}, which every Codex session using that Codex home reads: added the MCP server exa `
  + "(https://mcp.exa.ai/mcp), which those sessions can call (configured, not a record of any call).";
type Reply = { returnRoute?: string; qitemId: string; advisories?: Array<{ code: string; message: string }> };

describe("the person's conversation hears what OpenRig changed in a Codex config", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let changes: CodexConfigChanges;
  let app: Hono;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-team', 'team')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-op', 'rig-team', 'lead', 'codex', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-op', 'node-op', ?, 'running', '2026-12-02 18:00:00')").run(SEAT);
    changes = new CodexConfigChanges();
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never); c.set("codexConfigChanges" as never, changes as never);
      await next();
    });
    app.route("/api/queue", queueRoutes());
  });
  afterEach(() => db.close());

  const post = async (path: string, body: Record<string, unknown>, session?: string): Promise<Reply> => {
    const res = await app.request(`/api/queue${path}`, { method: "POST",
      headers: { "content-type": "application/json", ...(session ? { "x-openrig-session": session } : {}) }, body: JSON.stringify(body) }, LOCAL);
    expect(res.status).toBeLessThan(300);
    return await res.json() as Reply;
  };
  /** The person's conversation hands its goal to the team's lead with `--return-route auto`. */
  const handover = () => post("/create", { destinationSession: SEAT, body: "Goal: add word counts", summary: "the goal", nudge: false, returnRoute: "auto" });
  const told = (reply: Reply) => (reply.advisories ?? []).filter((a) => a.code === "codex_config_changed").map((a) => a.message);

  it("the handover's reply carries it once; the conversation's next write doesn't repeat it", async () => {
    changes.record(CONFIG, "", WRITTEN);
    const first = await handover();
    expect(told(first)).toEqual([TOLD]);
    const again = await post("/create", { destinationSession: SEAT, body: "Also: a README line", summary: "more", nudge: false }, first.returnRoute);
    expect(told(again)).toEqual([]);
  });

  it("written after the handover: a seat's own create and close don't take it, and the conversation's next close does, before the plugin cue", async () => {
    const { returnRoute: address } = await handover();
    changes.record(CONFIG, "", WRITTEN);
    const seatTask = await post("/create", { destinationSession: "dev-impl@team", body: "Build it", summary: "build", nudge: false }, SEAT);
    expect(told(seatTask)).toEqual([]);
    const question = await post("/create", { destinationSession: address, body: "Launch the starter team?", summary: "launch?", nudge: false }, SEAT);
    expect(told(question)).toEqual([]);
    await post(`/${question.qitemId}/claim`, {}, address);
    const closed = await post(`/${question.qitemId}/update`, { state: "done", closureReason: "no-follow-on", resolution: "yes" }, address);
    expect((closed.advisories ?? []).map((a) => a.code)).toEqual(["codex_config_changed", "conversation_answer_recorded"]);
    expect(told(closed)).toEqual([TOLD]);
  });

  it("nothing written, nothing said", async () => {
    expect(told(await handover())).toEqual([]);
  });
});
