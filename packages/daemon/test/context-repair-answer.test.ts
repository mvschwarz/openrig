// A context repair as a Needs you decision, through the real queue, write contract and Mission Control answer route: the
// card's create body comes from the kept repair, the queue accepts it as an ordinary person-destined ask, and a person's
// Accept, from whichever surface records it, applies the repair; "Not now" changes nothing.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { checkSeat, readRepair, repairAsk, repairsDir, wireContextRepairAnswers } from "../src/domain/context-check-service.js";
import { contextCheckRoutes } from "../src/routes/context-check.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PERSON = "human-test@external", ASKER = "dev1-impl@acme";
const registry = { ok: true as const, entities: [{ entityId: "human-test", class: "human" as const, displayName: "Test person", address: PERSON,
  connectorBindings: [], prefs: { deliveryClass: "A" as const } }] };

function write(p: string, text: string) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; }

let savedHome: string | undefined;
let root: string, db: Database.Database, repo: QueueRepository, app: Hono, guidance: string, rigId: string, unwire: () => void;
const deps = () => ({ db, library: null, topologyRoot: null, openrigHome: path.join(root, "openrig") });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "context-repair-answer-"));
  savedHome = process.env.OPENRIG_HOME;
  process.env.OPENRIG_HOME = path.join(root, "openrig");
  db = cloneAllMigrationsTestDb();
  const bus = new EventBus(db);
  repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => registry,
    transport: { send: async () => ({ ok: true, verified: true, sent: true }) } });
  const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
  const rigs = new RigRepository(db);
  app = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never);
    c.set("missionControlWriteContract" as never, contract as never);
    c.set("rigRepo" as never, rigs as never);
    await next();
  });
  app.route("/api/mission-control", missionControlRoutes());
  app.route("/api/context", contextCheckRoutes());
  rigId = rigs.createRig("acme").id;
  const cwd = path.join(root, "work", "seat");
  const node = rigs.addNode(rigId, "dev1.impl", { runtime: "claude-code", cwd });
  write(path.join(root, "docs", "team", "playbook.md"), "the playbook");
  guidance = write(path.join(cwd, "CLAUDE.md"), `# dev1-impl\nRead ${root}/docs/playbook.md first.\n`);
  db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
    .run(node.id, "[]", "[]", "[]", "claude-code");
  unwire = wireContextRepairAnswers(bus, repo, deps);
});
afterEach(() => {
  unwire(); db.close(); fs.rmSync(root, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = savedHome;
});

/** Propose through the daemon route, as the CLI and Studio do; with a seat header, as that seat. */
async function propose(repairId: string, asker?: string, person = "human-test") {
  const res = await app.request(`/api/context/repairs/${repairId}/propose`, { method: "POST", headers: { "Content-Type": "application/json", ...(asker ? { "x-openrig-session": asker } : {}) },
    body: JSON.stringify({ person }) });
  return { status: res.status, body: await res.json() as { qitemId: string; existing: boolean; person: string } };
}
async function card(asker?: string): Promise<{ qitemId: string; repairId: string }> {
  const check = checkSeat(deps(), rigId, "dev1.impl")!;
  const repairId = check.findings.find((f) => f.repair)!.repair!.id;
  const res = await propose(repairId, asker);
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  return { qitemId: res.body.qitemId, repairId };
}

/** OpenRig's own answer row for a card it asked, once it has settled. */
async function answerRow(card: string) {
  await new Promise((r) => setTimeout(r, 20));
  return db.prepare("SELECT state, resolution FROM queue_items WHERE reply_to = ? AND destination_session = 'daemon@kernel'").get(card) as { state: string; resolution: string } | undefined;
}
const notes = (qitemId: string) => (db.prepare("SELECT transition_note AS n FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id").all(qitemId) as Array<{ n: string }>).map((x) => x.n);

async function answer(qitemId: string, optionId: string) {
  const res = await app.request("/api/mission-control/action", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ verb: "answer", actorSession: PERSON, authority: "primary-user", qitemId, questionId: "repair", optionId }) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

describe("a context repair in Needs you", () => {
  it("applies when the person's Accept is relayed by an agent (rig queue relay-answer), and OpenRig's record says accepted", async () => {
    const { qitemId, repairId } = await card();
    repo.writeRelayedAnswer({ qitemId, actorSession: ASKER, identityProvenance: "transport:v1", writerRuntime: undefined,
      relay: { attributedTo: PERSON, text: "Yes, apply it", channel: "terminal", questionId: "repair", optionId: "accept" } } as never);
    await new Promise((r) => setTimeout(r, 20));
    expect(fs.readFileSync(guidance, "utf8")).toContain(`Read ${root}/docs/team/playbook.md first.`);
    expect(readRepair(deps(), repairId)!.applied, "the person it was relayed for applied it, not the agent that relayed it").toMatchObject({ by: PERSON, via: "needs-you" });
    expect((await answerRow(qitemId))?.resolution).toMatch(/^Accepted: repair .* was applied, and the gap is gone\.$/);
  });

  it("a relayed Accept that can't apply says why on its answer, since the card it closed takes no more notes (#5439)", async () => {
    const { qitemId, repairId } = await card();
    fs.appendFileSync(guidance, "A line someone added since the check.\n");
    repo.writeRelayedAnswer({ qitemId, actorSession: ASKER, identityProvenance: "transport:v1", writerRuntime: undefined,
      relay: { attributedTo: PERSON, text: "Yes, apply it", channel: "terminal", questionId: "repair", optionId: "accept" } } as never);
    await new Promise((r) => setTimeout(r, 20));
    expect(readRepair(deps(), repairId)!.applied).toBeUndefined();
    expect((await answerRow(qitemId))?.resolution).toMatch(new RegExp(`^Accepted, but repair ${repairId} wasn't applied: .*changed`));
  });

  it("a seat that proposed the card learns the outcome on the answer that comes back to it, applied or not (#5439)", async () => {
    const { qitemId, repairId } = await card(ASKER);
    fs.appendFileSync(guidance, "A line someone added since the check.\n");
    repo.writeRelayedAnswer({ qitemId, actorSession: "dev2-qa@acme", identityProvenance: "transport:v1", writerRuntime: undefined,
      relay: { attributedTo: PERSON, text: "Yes, apply it", channel: "terminal", questionId: "repair", optionId: "accept" } } as never);
    await new Promise((r) => setTimeout(r, 20));
    const back = db.prepare("SELECT qitem_id AS id, state FROM queue_items WHERE reply_to = ? AND destination_session = ?").get(qitemId, ASKER) as { id: string; state: string };
    expect(back.state, "the seat's answer stays the seat's to act on").toBe("pending");
    expect(notes(back.id).join("\n")).toMatch(new RegExp(`Repair ${repairId} wasn't applied: .*changed`));
  });

  it("an Accept for a repair no longer kept here says so on its answer, not just that the history says why (#5439)", async () => {
    const { qitemId, repairId } = await card();
    fs.rmSync(path.join(repairsDir(path.join(root, "openrig")), `${repairId}.json`));
    repo.writeRelayedAnswer({ qitemId, actorSession: ASKER, identityProvenance: "transport:v1", writerRuntime: undefined,
      relay: { attributedTo: PERSON, text: "Yes, apply it", channel: "terminal", questionId: "repair", optionId: "accept" } } as never);
    await new Promise((r) => setTimeout(r, 20));
    expect((await answerRow(qitemId))?.resolution).toBe(`Accepted, but repair ${repairId} wasn't applied: That repair isn't kept on this machine. Run the check again for a current one.`);
  });

  it("changes nothing when the relayed answer is Not now", async () => {
    const { qitemId, repairId } = await card();
    repo.writeRelayedAnswer({ qitemId, actorSession: ASKER, identityProvenance: "transport:v1", writerRuntime: undefined,
      relay: { attributedTo: PERSON, text: "Not now", channel: "terminal", questionId: "repair", optionId: "not-now" } } as never);
    await new Promise((r) => setTimeout(r, 20));
    expect(fs.readFileSync(guidance, "utf8")).toContain(`Read ${root}/docs/playbook.md first.`);
    expect(readRepair(deps(), repairId)!.applied).toBeUndefined();
    expect((await answerRow(qitemId))?.resolution).toMatch(/^Not now/);
  });

  it("is an ordinary decision for the person, with the diff in its body and the file it changes as its evidence", async () => {
    const { qitemId, repairId } = await card();
    const row = repo.getById(qitemId)!;
    expect(row.destinationSession).toBe(PERSON);
    expect(row.humanIntent).toBe("decision");
    expect(row.tags).toContain(`context-repair:${repairId}`);
    expect(row.summary).toBe("Fix a dead link in what dev1.impl is told?");
    const [problem, facts] = row.body!.split("\n**The facts:**");
    expect(problem!.startsWith("**The problem:** "), "written in Needs you's card parts, so the facts fold").toBe(true);
    expect(problem, "the card's top is what's wrong, the two lines, and that it can be undone").toContain("```diff");
    expect(problem).toContain(`+Read ${root}/docs/team/playbook.md first.`);
    expect(problem).not.toMatch(/^(---|\+\+\+|@@) /m);
    expect(problem).toContain("It reads the change at its next start. You can undo it.");
    expect(problem).not.toContain("rig context repair");
    // Folded, for a terminal: the commands and the same timing words the CLI and Studio give for the seat's own file.
    expect(facts).toContain(`\`rig context repair undo ${repairId}\``);
    expect(facts).toContain("reads the change for certain at its next start; its running session may or may not be shown it sooner.");
    expect(row.evidenceRef).toBe(guidance);
  });

  it("is asked by OpenRig when a person proposed it, by the seat when a seat did, and only once while it's open", async () => {
    const first = await card();
    expect(repo.getById(first.qitemId)!.sourceSession).toBe("daemon@kernel");
    const again = await propose(first.repairId, ASKER);
    expect(again).toMatchObject({ status: 200, body: { qitemId: first.qitemId, existing: true } });
    // Asked again for someone else, the open card is still the first person's, and the answer says so.
    const other = await propose(first.repairId, undefined, "someone-else");
    expect(other).toMatchObject({ status: 200, body: { qitemId: first.qitemId, existing: true, person: "human-test" } });
  });

  it("Accept applies it and records who accepted (as the queue attributes the answer); the file changes and the gap is gone", async () => {
    const { qitemId, repairId } = await card();
    const res = await answer(qitemId, "accept");
    expect(res.status).toBe(200);
    expect(fs.readFileSync(guidance, "utf8")).toContain(`Read ${root}/docs/team/playbook.md first.`);
    // The person answered with the primary user's authority, which the queue records as human@host.
    expect(readRepair(deps(), repairId)!.applied).toMatchObject({ by: "human@host", via: "needs-you", gone: true });
    expect(checkSeat(deps(), rigId, "dev1.impl")!.counts.gaps).toBe(0);
    // The card says what happened, and OpenRig closes the answer that came back to it.
    expect(notes(qitemId).some((n) => n.startsWith(`Applied repair ${repairId}`) && n.includes("Checked again: that gap is gone."))).toBe(true);
    expect(await answerRow(qitemId)).toMatchObject({ state: "done", resolution: expect.stringContaining("was applied, and the gap is gone") });
    // An applied repair isn't asked again.
    expect(repairAsk(deps(), repairId, "human-test")).toMatchObject({ ok: false });
  });

  it("Not now changes nothing", async () => {
    const before = fs.readFileSync(guidance, "utf8");
    const { qitemId, repairId } = await card();
    expect((await answer(qitemId, "not-now")).status).toBe(200);
    expect(fs.readFileSync(guidance, "utf8")).toBe(before);
    expect(readRepair(deps(), repairId)!.applied).toBeUndefined();
    expect(await answerRow(qitemId)).toMatchObject({ state: "done", resolution: expect.stringContaining("Not now") });
  });

  it("an Accept after the file changed doesn't apply it, and the file keeps the person's edit", async () => {
    const { qitemId, repairId } = await card();
    fs.appendFileSync(guidance, "edited meanwhile\n");
    await answer(qitemId, "accept");
    expect(fs.readFileSync(guidance, "utf8")).toContain(`Read ${root}/docs/playbook.md first.`);
    expect(fs.readFileSync(guidance, "utf8")).toContain("edited meanwhile");
    expect(readRepair(deps(), repairId)!.applied).toBeUndefined();
    expect(notes(qitemId).some((n) => n.startsWith(`Repair ${repairId} wasn't applied`))).toBe(true);
    expect(await answerRow(qitemId)).toMatchObject({ state: "done", resolution: expect.stringContaining("wasn't applied") });
    expect(readRepair(deps(), repairId), "the reason is kept with the repair, for the card's receipt").toMatchObject({ refused: { code: "changed", message: expect.stringContaining("changed after the check read it") } });
  });
});
