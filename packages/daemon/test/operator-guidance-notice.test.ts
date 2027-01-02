// An upgraded OpenRig keeps a running or resumed kernel operator on the guidance it launched with (a native resume replays no
// startup file), so after an upgrade the operator didn't know the Press is on or that a team's question goes to Needs you.
// When the shipped guidance differs from what the operator was last told about,
// OpenRig tells it once, as OpenRig: "OpenRig: your guidance has just changed. Before you do anything else for the person … read …".
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { noticeOperatorGuidance, GUIDANCE_CHANGED_LINE, QUIET_REPLY } from "../src/domain/operator-guidance-notice.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueNudgeTransport } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// The exact marker strings are Studio's contract, so the tests spell them out rather than import them.
const GUIDANCE_CHANGED_TAG = "openrig-notice:guidance-changed";
const STUDIO_MOVED_TAG = "openrig-notice:studio-moved";

describe("an upgraded kernel operator is told its guidance changed, once", () => {
  let root: string;
  let rolePath: string;
  let stateFile: string;
  let created: Array<Record<string, unknown>>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "operator-guidance-"));
    rolePath = join(root, "specs", "role.md");
    mkdirSync(join(root, "specs"), { recursive: true });
    writeFileSync(rolePath, "guidance one\n");
    stateFile = join(root, "home", "state", "operator-guidance.json");
    created = [];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (kernelExisted: boolean, create = async (row: Record<string, unknown>) => { created.push(row); return { qitemId: `q${created.length}` }; }) =>
    noticeOperatorGuidance({ rolePath, stateFile, kernelExisted, create });

  it("a new kernel read today's guidance at launch: nothing is sent, the guidance is recorded", async () => {
    expect(await run(false)).toBe("recorded");
    expect(created).toEqual([]);
    expect(existsSync(stateFile)).toBe(true);
    expect(await run(true)).toBe("unchanged");
    expect(created).toEqual([]);
  });

  it("a kernel from before, with no record (an upgrade into this version), is told once, as OpenRig, in those words", async () => {
    expect(await run(true)).toBe("sent");
    expect(created).toHaveLength(1);
    // With the queue's own wake, as OpenRig's: never `nudge: false`, which would leave the row unannounced.
    expect(created[0]).toMatchObject({ sourceSession: "daemon@kernel", destinationSession: "operator-agent@kernel", wakeTrigger: "openrig" });
    expect(created[0]).not.toHaveProperty("nudge");
    expect(created[0]!.tags).toEqual([GUIDANCE_CHANGED_TAG]);
    // The skills it loaded too (an upgraded operator can re-read role.md but propose in the old words of a skill its open
    // conversation had loaded).
    // The operator tells the person only what changed for them, never about the notice or the row (not "I read the updated
    // operator guidance and closed the queue item").
    // The read comes before anything else for the person, and the row is done only after it (otherwise an operator can mark the
    // notice "Acknowledged" and dispatch in the old wording seconds later, with no read of role.md).
    const text = `${GUIDANCE_CHANGED_LINE} Before you do anything else for the person, whether a reply, a dispatch or a row, read ${rolePath} in full, and any OpenRig skill you loaded earlier in this conversation, and follow them from now on. Work you give a seat uses their current wording. Mark this row done only once you've read them. Your earlier choices with the person still stand.\n\nDo this without a message to the person: no plan, no progress, no confirmation. Don't mention this notice, the queue or your guidance. Check what actually changed for this person's team (rig watchdog list --all-rigs --json --full, their choices). If something did change, tell them once, in their words. If nothing did, say nothing at all, not even that nothing changed.`;
    expect(text).toContain(QUIET_REPLY);
    expect(created[0]!.body).toBe(text);
    expect(await run(true)).toBe("unchanged");
    expect(created).toHaveLength(1);
  });

  // Reading the notice should itself carry the change. The pack's own note beside role.md is quoted inline, but only
  // when its first line names the role.md it was written for, so a note left over from an earlier guidance is never quoted.
  it("quotes the pack's what-changed note inline when it names the shipped role.md, and never a stale one", async () => {
    const sha = createHash("sha256").update(readFileSync(rolePath)).digest("hex");
    const notePath = join(root, "specs", "what-changed.md");
    writeFileSync(notePath, `<!-- for role.md sha256 ${sha} -->\nA row you give a seat ends with the hand-back.\n\nSay where a seat's prompt shows.\n`);
    expect(await run(true)).toBe("sent");
    const body = created[0]!.body as string;
    expect(body).toContain("\n\nWhat changed in your guidance, in its own words:\nA row you give a seat ends with the hand-back.\n\nSay where a seat's prompt shows.\n\n" + QUIET_REPLY);
    expect(body.indexOf(`read ${rolePath} in full`)).toBeLessThan(body.indexOf("What changed in your guidance"));
    expect(body).not.toContain("<!--");
    // The guidance changes again and the note isn't rewritten: it names the old file, so it isn't quoted.
    writeFileSync(rolePath, "guidance two\n");
    expect(await run(true)).toBe("sent");
    expect(created[1]!.body).not.toContain("What changed in your guidance");
    expect(created[1]!.body).not.toContain("hand-back");
    // A note with no first line naming a file isn't quoted either.
    writeFileSync(notePath, "A row you give a seat ends with the hand-back.\n");
    writeFileSync(rolePath, "guidance three\n");
    expect(await run(true)).toBe("sent");
    expect(created[2]!.body).not.toContain("What changed in your guidance");
  });

  it("a later change to the shipped guidance is told again; the same guidance never twice", async () => {
    await run(false);
    writeFileSync(rolePath, "guidance two\n");
    expect(await run(true)).toBe("sent");
    expect(await run(true)).toBe("unchanged");
    expect(created).toHaveLength(1);
  });

  // The notice runs before startup attaches the queue's transport, so a nudge of its own would have nothing to send through, and
  // a row that asked for no wake of its own would be created but never seen. The queue's durable wake is staged with the row and
  // delivered once the daemon can deliver.
  it("reaches the operator through the queue's own wake, delivered once the daemon can send, as at a real start", async () => {
    const db = createAllMigrationsTestDb();
    const sent: Array<{ session: string; text: string }> = [];
    const transport: QueueNudgeTransport = { async send(session: string, text: string) { sent.push({ session, text }); return { ok: true, verified: true }; } };
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    repo.attachOutbox(new OutboxHandler(db));
    try {
      // As startup.ts wires it, before the transport is attached.
      expect(await noticeOperatorGuidance({ rolePath, stateFile, kernelExisted: true,
        create: (row) => repo.create(row) })).toBe("sent");
      const row = repo.list({ limit: 10 }).find((item) => item.destinationSession === "operator-agent@kernel")!;
      expect(row.summary).toBe(GUIDANCE_CHANGED_LINE);
      // Its stable marker is stored with the row, the only tag it carries, and it isn't the Studio-moved marker.
      expect(row.tags).toEqual([GUIDANCE_CHANGED_TAG]);
      expect(row.tags).not.toContain(STUDIO_MOVED_TAG);
      expect(sent).toEqual([]);
      repo.attachTransport(transport);
      await repo.drainPendingWakeIntents();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.session).toBe("operator-agent@kernel");
      expect(sent[0]!.text).toContain(GUIDANCE_CHANGED_LINE);
      expect(sent[0]!.text).toContain(row.qitemId);
    } finally { db.close(); }
  });

  it("nothing is recorded when the notice couldn't be created, so the next start tries again; unreadable guidance sends nothing", async () => {
    expect(await run(true, async () => { throw new Error("queue unavailable"); })).toBe("failed");
    expect(existsSync(stateFile)).toBe(false);
    expect(await run(true)).toBe("sent");
    rmSync(rolePath);
    expect(await run(true)).toBe("unavailable");
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toHaveProperty("roleSha256");
  });
});

describe("the kernel's guidance on turning the Press off", () => {
  const shipped = (seat: string) => readFileSync(new URL(`../specs/rigs/launch/kernel/agents/${seat}/guidance/role.md`, import.meta.url), "utf8").replace(/\s+/g, " ");

  it("has the Advisor hand it to the Operator, never restart the daemon itself", () => {
    const advisor = shipped("advisor/lead");
    expect(advisor).toContain("hand it to the Operator (`operator.agent`) to set `press.enabled false` and restart");
    expect(advisor).not.toContain("rig daemon stop");
  });

  it("keeps the Operator's setting for every team, apart from one team's \"no Press\", one rig command at a time", () => {
    const operator = shipped("operator/agent");
    expect(operator).toContain("Only when the person wants the Press off for every team on this computer");
    expect(operator).toContain("`rig daemon stop`, then `rig daemon start`");
    expect(operator).toContain('One team\'s "no Press" uses the steps below');
    expect(operator).not.toContain("rig daemon stop &&");
  });
});
