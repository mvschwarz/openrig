// What OpenRig wrote to a Codex config while starting its Codex seats reaches the person's conversation once: on the reply to
// its handover, or, when the writes came later (the team's own launch), to its next close. The kernel's Codex seats write it
// after `rig daemon start` has returned, so no output the person's agent read showed it. A seat's own writes don't take it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { CodexConfigChanges, conversationPluginOffer } from "../src/domain/codex-config-changes.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "lead@team";
const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
const CONFIG = "/home/sam/.codex/config.toml";
const WRITTEN = '[mcp_servers.exa]\nurl = "https://mcp.exa.ai/mcp"\n';
const CHANGED = "OpenRig changed Codex config while starting its Codex seats. Tell the person in your next message to them, naming each "
  + `change: OpenRig changed ${CONFIG}, which every Codex session using that Codex home reads: added the MCP server exa `
  + "(https://mcp.exa.ai/mcp), which those sessions can call (configured, not a record of any call).";
// The config records no choice about the person's conversation plugin, so the same message carries that question.
const TOLD = `${CHANGED} ${conversationPluginOffer([CONFIG])}`;
type Reply = { returnRoute?: string; qitemId: string; advisories?: Array<{ code: string; message: string }> };

describe("the person's conversation hears what OpenRig changed in a Codex config", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let changes: CodexConfigChanges;
  // What each Codex config holds when a reply is made: the question reads it then.
  let disk: Map<string, string>;
  const write = (path: string, before: string | null, after: string | null, owns?: (key: string[]) => boolean) => {
    changes.record(path, before, after, owns);
    if (after === null) disk.delete(path); else disk.set(path, after);
  };
  let app: Hono;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-team', 'team')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-op', 'rig-team', 'lead', 'codex', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-op', 'node-op', ?, 'running', '2026-12-02 18:00:00')").run(SEAT);
    disk = new Map();
    changes = new CodexConfigChanges((path) => disk.get(path) ?? null);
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
    write(CONFIG, "", WRITTEN);
    const first = await handover();
    expect(told(first)).toEqual([TOLD]);
    const again = await post("/create", { destinationSession: SEAT, body: "Also: a README line", summary: "more", nudge: false }, first.returnRoute);
    expect(told(again)).toEqual([]);
  });

  it("written after the handover: a seat's own create and close don't take it, and the conversation's next close does, before the plugin cue", async () => {
    const { returnRoute: address } = await handover();
    write(CONFIG, "", WRITTEN);
    const seatTask = await post("/create", { destinationSession: "dev-impl@team", body: "Build it", summary: "build", nudge: false }, SEAT);
    expect(told(seatTask)).toEqual([]);
    const question = await post("/create", { destinationSession: address, body: "Launch the starter team?", summary: "launch?", nudge: false }, SEAT);
    expect(told(question)).toEqual([]);
    await post(`/${question.qitemId}/claim`, {}, address);
    const closed = await post(`/${question.qitemId}/update`, { state: "done", closureReason: "no-follow-on", resolution: "yes" }, address);
    expect((closed.advisories ?? []).map((a) => a.code)).toEqual(["codex_config_changed", "conversation_answer_recorded"]);
    expect(told(closed)).toEqual([TOLD]);
  });

  it("the conversation plugin's question comes with the changes, once, as its own question, and never decides for them", async () => {
    write(CONFIG, "", WRITTEN);
    const [said] = told(await handover());
    expect(said!.startsWith(CHANGED)).toBe(true);
    expect(said).toContain("Then, if you are Codex and this conversation uses that Codex home: /home/sam/.codex/config.toml has no entry for "
      + "the optional openrig plugin for this conversation (openrig@openrig-app, not the team's openrig-core@openrig)");
    expect(said).toContain("Unless you've already asked them in this conversation, they've told you no, or they've said not to ask about the plugin, ask after the changes, as its own question");
    expect(said).toContain("A yes to the team's writes isn't a yes to it: their answer decides, and don't add it without one.");
  });

  it.each([
    ["turned on", "true"],
    ["turned down", "false"],
  ])("a config that records the person's choice (the plugin %s) gets the changes without the question", async (_case, enabled) => {
    write(CONFIG, "", `${WRITTEN}\n[plugins."openrig@openrig-app"]\nenabled = ${enabled}\n`, (key) => key[0] === "mcp_servers");
    expect(told(await handover())).toEqual([CHANGED]);
  });

  it("a hooks.json, or a config whose text can't be read, claims nothing about the plugin", async () => {
    write("/home/sam/.codex/hooks.json", '{"hooks":{}}', '{"hooks":{"Stop":[]}}');
    write(CONFIG, "", "[broken");
    const [said] = told(await handover());
    expect(said).not.toContain("openrig@openrig-app");
  });

  it("a choice made after OpenRig's write (the plugin installed after the launch) is read when the reply is made: no question", async () => {
    write(CONFIG, "", WRITTEN);
    disk.set(CONFIG, `${WRITTEN}\n[marketplaces.openrig-app]\nsource = "/opt/openrig-codex"\n\n[plugins."openrig@openrig-app"]\nenabled = true\n`);
    expect(told(await handover())).toEqual([CHANGED]);
  });

  it("nothing written, nothing said", async () => {
    expect(told(await handover())).toEqual([]);
  });
});
