// A person writes to an agent in Slack; the agent does the work and closes the row. OpenRig sends the person nothing for a
// close, so the person waited on an answer that never came. The close's reply now says so to the agent, once, beside its
// receipt, with the update that answers the person (an advisory: the close stands). It says nothing once an update to that
// person has replied to their message, for a bot's post, for another seat's close, or for anything but a close. An update
// that replies to the message but goes to someone else doesn't answer them, so the advice stays.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { slackAnswerCommand } from "../src/domain/gateway/slack/inbound.js";
import { queueRoutes } from "../src/routes/queue.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "dev-owner@lab";
const HELPER = "dev-helper@lab";
const ANA = "ana@external";
const BOB = "bob@external";
const INBOUND = "qitem-slack-inbound-0123456789abcdef0123";
const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
const person = (entityId: string, displayName: string) =>
  ({ entityId, class: "human", displayName, address: `${entityId}@external`, connectorBindings: [], prefs: {}, subscriptions: [] });

describe("closing a person's Slack message without an answer says how to answer them", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let app: Hono;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [person("ana", "Ana"), person("bob", "Bob")] }) as never });
    app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never); await next(); });
    app.route("/api/queue", queueRoutes());
  });
  afterEach(() => { db.close(); });

  const inbound = async (tags = ["founder-slack", "inbound", "slack-thread-root"], qitemId = INBOUND) =>
    (await repo.create({ qitemId, sourceSession: ANA, destinationSession: SEAT, body: "Can you check last night's build?", summary: `${ANA} via Slack: build`, tags, nudge: false })).qitemId;
  async function update(qitemId: string, actor: string, body: Record<string, unknown>) {
    const res = await app.request(`/api/queue/${qitemId}/update`, { method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": actor }, body: JSON.stringify(body) }, LOCAL);
    expect(res.status).toBe(200);
    return await res.json() as { state: string; advisories?: Array<{ code: string; qitemId?: string; message?: string }> };
  }
  const advice = (reply: { advisories?: Array<{ code: string; qitemId?: string; message?: string }> }) =>
    (reply.advisories ?? []).filter((a) => a.code === "slack_closed_without_answer");
  const close = (id: string, actor = SEAT) => update(id, actor, { state: "done", closureReason: "no-follow-on", resolution: "The build passed after a rerun." });
  // The seat's update, sent the way the advice says: a create that replies to the person's message.
  const answer = async (replyTo: string, destinationSession: string) =>
    (await repo.create({ sourceSession: SEAT, destinationSession, body: "The build passed after a rerun.", summary: "Last night's build",
      humanIntent: "update", replyTo, nudge: false })).qitemId;

  it("a close with no answer sent: the agent is told the person got nothing, and the update that answers them", async () => {
    const id = await inbound();
    const reply = await close(id);
    expect(reply.state).toBe("done");
    expect(advice(reply)).toEqual([{ code: "slack_closed_without_answer", qitemId: id,
      message: `${INBOUND} came from ${ANA} in Slack, and closing it sends them nothing; if they need no answer, nothing more is needed. `
        + "To answer them in that thread, write the answer in a file and run: "
        + `rig queue create --destination ${ANA} --human-intent update --summary "<subject>" --body-file <answer-file> --reply-to ${INBOUND} --verify` }]);
    // The command is the one the row's footer prints, and it ends the advice (the CLI's queue tests run it as printed).
    expect(advice(reply)[0]!.message!.endsWith(`run: ${slackAnswerCommand(ANA, INBOUND)}`)).toBe(true);
  });

  it("says nothing once an update to the person has replied to their message", async () => {
    const id = await inbound();
    await answer(id, ANA);
    expect(advice(await close(id))).toEqual([]);
  });

  it("an update that replies to the message but goes to another person doesn't answer the one who wrote: the advice stays", async () => {
    const id = await inbound();
    await answer(id, BOB);
    expect(advice(await close(id))).toEqual([expect.objectContaining({ qitemId: id, message: expect.stringContaining(`--destination ${ANA} `) })]);
  });

  it("a successor of the message, closed: it names the person's message to reply to", async () => {
    const id = await inbound();
    const { created } = await repo.handoff({ qitemId: id, fromSession: SEAT, toSession: HELPER, transitionNote: "for the build lane", nudge: false });
    const reply = await close(created.qitemId, HELPER);
    expect(advice(reply)).toEqual([expect.objectContaining({ qitemId: created.qitemId, message: expect.stringContaining(`--reply-to ${INBOUND}`) })]);
  });

  it("says nothing for a bot's post, a park, or a row that didn't come from Slack", async () => {
    const bot = await inbound(["slack-bot", "inbound"], "qitem-slack-inbound-bbbbbbbbbbbbbbbbbbbb");
    expect(advice(await close(bot))).toEqual([]);
    const other = await inbound(undefined, "qitem-slack-inbound-cccccccccccccccccccc");
    expect(advice(await update(other, SEAT, { state: "blocked", blockedOn: "external:vendor" }))).toEqual([]);
    const plain = (await repo.create({ sourceSession: HELPER, destinationSession: SEAT, body: "x", summary: "x", nudge: false })).qitemId;
    expect(advice(await close(plain))).toEqual([]);
  });
});
