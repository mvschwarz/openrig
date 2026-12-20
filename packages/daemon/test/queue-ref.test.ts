// Needs you references: Core numbers a person's ask once, at the source, as the row's own ref:<CODE>-NNNN tag, so every Studio,
// the network and an agent show the same reference for the same card. Agent-to-agent rows get none; a caller can't set or change
// one; numbers never repeat.
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { queueRoutes } from "../src/routes/queue.js";
import { trackJsonBodyParseErrors } from "../src/middleware/json-body-error.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { defaultRefCode, normalizeRef, resolveRefCode, refOfTags } from "../src/domain/queue-ref.js";
import { humanAskAttention } from "../src/domain/human-ask-attention.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PERSON = "mina@external", AGENT = "dev-build@starter", OTHER = "dev-review@starter";
const registry = { ok: true as const, entities: [{ entityId: "mina", class: "human" as const, displayName: "Mina", address: PERSON,
  connectorBindings: [], prefs: { deliveryClass: "A" as const } }] };

const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

function fixture(code: string | null = "NWX") {
  const db = cloneAllMigrationsTestDb();
  closes.push(() => db.close());
  let current = code;
  const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => registry as never, refCode: () => current });
  const ask = async (extra: Record<string, unknown> = {}) => repo.create({ sourceSession: AGENT, destinationSession: PERSON, body: "Which way?",
    summary: "Needs you: which way?", evidenceRef: "/fixture/brief.md", humanIntent: "decision", nudge: false, ...extra } as never);
  const work = async (tags?: string[]) => repo.create({ sourceSession: AGENT, destinationSession: OTHER, body: "Review it", nudge: false, ...(tags ? { tags } : {}) });
  const ref = (id: string) => refOfTags(repo.getById(id)?.tags);
  return { db, repo, ask, work, ref, setCode: (c: string | null) => { current = c; } };
}

describe("this computer's reference code", () => {
  it("the name's first letter and two from the host id, so computers named alike differ; else three from the id; never GEN", () => {
    const a = defaultRefCode("Mac mini 1", "host-mac-mini-1"), b = defaultRefCode("Mac mini 2", "host-mac-mini-2");
    expect(a).toMatch(/^M[A-Z]{2}$/); expect(b).toMatch(/^M[A-Z]{2}$/);
    expect(a).not.toBe(b);                                                              // two computers named alike never share letters
    expect(defaultRefCode("studio-box1", "id-1")).not.toBe(defaultRefCode("studio-box2", "id-2"));
    expect(defaultRefCode("Mac mini 1", "host-mac-mini-1")).toBe(a);                    // stable for this computer
    const unnamed = defaultRefCode("host-1a2b3c4d", "host-1a2b3c4d");
    expect(unnamed).toMatch(/^[A-Z]{3}$/);
    expect(defaultRefCode("host-9f9f9f9f", "host-9f9f9f9f")).not.toBe(unnamed);       // two unnamed computers differ
    expect(defaultRefCode("localhost", "box-7")).toMatch(/^[A-Z]{3}$/);
    const many = new Set(Array.from({ length: 200 }, (_, i) => defaultRefCode(`gen${i}`, `host-${i}`)));
    expect(many.has("GEN")).toBe(false);
  });
  it("uses the person's own letters when set, and ignores a setting that isn't three capitals or is GEN", () => {
    const own = defaultRefCode("studio-box1", "id");
    expect(resolveRefCode("nwx", "studio-box1", "id")).toBe("NWX");
    expect(resolveRefCode("GEN", "studio-box1", "id")).toBe(own);
    expect(resolveRefCode("AB", "studio-box1", "id")).toBe(own);
    expect(resolveRefCode("", "studio-box1", "id")).toBe(own);
  });
  it("reads a reference as a person types it", () => {
    expect(normalizeRef("nwx-141")).toBe("NWX-0141");
    expect(normalizeRef("#NWX0141")).toBe("NWX-0141");
    expect(normalizeRef("NWX-12345")).toBe("NWX-12345");
    expect(normalizeRef("qitem-20261220")).toBeNull();
    expect(normalizeRef("hello")).toBeNull();
  });
});

describe("Core numbers a person's ask at the source", () => {
  it("numbers each ask once, in order, and leaves agent-to-agent work unnumbered", async () => {
    const f = fixture();
    const a = await f.ask(), b = await f.ask(), w = await f.work();
    expect(f.ref(a.qitemId)).toBe("NWX-0001");
    expect(f.ref(b.qitemId)).toBe("NWX-0002");
    expect(f.ref(w.qitemId)).toBeNull();
    expect(f.repo.findByRef("NWX-0002")).toEqual({ qitemId: b.qitemId });
    expect(f.repo.findByRef("NWX-0009")).toBeNull();
  });

  it("drops a caller's ref: tag on create and on an added tag: only Core numbers a card", async () => {
    const f = fixture();
    const a = await f.ask({ tags: ["ref:NWX-0777", "project:demo"] });
    expect(f.repo.getById(a.qitemId)?.tags).toEqual(["project:demo", "ref:NWX-0001"]);
    const w = await f.work(["ref:ABC-0001"]);
    expect(f.repo.getById(w.qitemId)?.tags ?? []).toEqual([]);
    const added = f.repo.addTags({ qitemId: a.qitemId, tags: ["ref:NWX-0500", "pr-12"], actorSession: AGENT });
    expect(added.added).toEqual(["pr-12"]);
    expect(f.ref(a.qitemId)).toBe("NWX-0001");
  });

  it("numbers a row parked on a person, keeps that number if parked again, and doesn't renumber a numbered ask", async () => {
    const f = fixture();
    const w = await f.work();
    f.repo.claim({ qitemId: w.qitemId, destinationSession: OTHER });
    f.repo.update({ qitemId: w.qitemId, actorSession: OTHER, state: "blocked", blockedOn: PERSON, transitionNote: "needs Mina" });
    expect(f.ref(w.qitemId)).toBe("NWX-0001");
    f.repo.update({ qitemId: w.qitemId, actorSession: OTHER, state: "in-progress", transitionNote: "back" });
    f.repo.update({ qitemId: w.qitemId, actorSession: OTHER, state: "blocked", blockedOn: PERSON, transitionNote: "needs Mina again" });
    expect(f.ref(w.qitemId)).toBe("NWX-0001");
    expect((await f.ask()).qitemId && f.ref((await f.ask()).qitemId)).toBe("NWX-0003");
  });

  it("gives a handoff to a person its own number, and never the source's", async () => {
    const f = fixture();
    const a = await f.ask();
    const { created } = await f.repo.handoff({ qitemId: a.qitemId, fromSession: PERSON, toSession: "ada@external", nudge: false,
      summary: "Needs you: which way?", evidenceRef: "/fixture/brief.md" } as never);
    expect(f.ref(created.qitemId)).toBe("NWX-0002");
    const w = await f.work();
    const moved = await f.repo.handoff({ qitemId: w.qitemId, fromSession: OTHER, toSession: "dev-qa@starter", nudge: false } as never);
    expect(f.ref(moved.created.qitemId)).toBeNull();
  });

  it("never reissues a number already on a row, even after the letters change and change back", async () => {
    const f = fixture();
    await f.ask(); await f.ask();
    f.setCode("MAC");
    expect(f.ref((await f.ask()).qitemId)).toBe("MAC-0001");
    f.setCode("NWX");
    expect(f.ref((await f.ask()).qitemId)).toBe("NWX-0003");
    // A row brought in with a higher number of these letters, before they were first used here: the count starts above it.
    f.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = (SELECT qitem_id FROM queue_items ORDER BY ts_created LIMIT 1)").run(JSON.stringify(["ref:ZZZ-0042"]));
    f.setCode("ZZZ");
    expect(f.ref((await f.ask()).qitemId)).toBe("ZZZ-0043");
  });

  it("numbers the asks already waiting at start, oldest first, without touching their time, state or history", async () => {
    const f = fixture(null);                                  // an older Core: nothing numbered
    const first = await f.ask(), second = await f.ask(), w = await f.work();
    expect(f.ref(first.qitemId)).toBeNull();
    const before = f.repo.getById(second.qitemId)!, history = f.repo.transitionLog.listForQitem(second.qitemId).length;
    f.setCode("NWX");
    const ids = humanAskAttention(f.repo).current.map((q) => q.qitemId);
    expect(f.repo.assignRefs([...ids].reverse())).toBe(2);
    expect(f.ref(first.qitemId)).toBe("NWX-0001");
    expect(f.ref(second.qitemId)).toBe("NWX-0002");
    expect(f.ref(w.qitemId)).toBeNull();
    expect(f.repo.getById(second.qitemId)).toMatchObject({ state: before.state, tsUpdated: before.tsUpdated });
    expect(f.repo.transitionLog.listForQitem(second.qitemId)).toHaveLength(history);
    expect(f.repo.assignRefs(ids)).toBe(0);                  // once
  });

  it("numbers nothing when this computer has no code", async () => {
    const f = fixture(null);
    expect(f.ref((await f.ask()).qitemId)).toBeNull();
  });
});

describe("a reference reads its row", () => {
  it("GET /api/queue/<ref> shows the row (any case, as typed), says which ref it was, and a ref nobody has is not found", async () => {
    const f = fixture();
    const a = await f.ask();
    const bus = new EventBus(f.db);
    const app = new Hono();
    app.use("*", trackJsonBodyParseErrors);
    app.use("*", async (c, next) => { c.set("eventBus" as never, bus); c.set("queueRepo" as never, f.repo); await next(); });
    app.route("/api/queue", queueRoutes());
    for (const typed of ["NWX-0001", "nwx-1", "NWX0001"]) {
      const res = await app.request(`/api/queue/${typed}`);
      expect(res.status, typed).toBe(200);
      expect(await res.json()).toMatchObject({ qitemId: a.qitemId, ref: "NWX-0001" });
    }
    expect((await app.request(`/api/queue/${a.qitemId}`).then((r) => r.json())).ref).toBeUndefined();
    expect((await app.request("/api/queue/NWX-0099")).status).toBe(404);
  });
});

describe("numbers are never handed out twice", () => {
  it("a counter behind the references already on rows starts above them (a transfer brought them in, or the counter was lost)", async () => {
    const f = fixture();
    await f.ask(); await f.ask();
    const code = f.ref((await f.ask()).qitemId)!.split("-")[0]!;
    // A row arriving as it was (a transfer keeps rows verbatim) with a higher number of these letters, after the counter exists.
    f.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = (SELECT qitem_id FROM queue_items ORDER BY ts_created LIMIT 1)").run(JSON.stringify([`ref:${code}-0042`]));
    expect(f.ref((await f.ask()).qitemId)).toBe(`${code}-0043`);
    // The counter itself set back below a stored number: still above it.
    f.db.prepare("UPDATE queue_ref_counters SET last = 1 WHERE code = ?").run(code);
    expect(f.ref((await f.ask()).qitemId)).toBe(`${code}-0044`);
    expect(f.repo.findByRef(`${code}-0043`)).not.toHaveProperty("ambiguous");
  });
  it("a row rerouted to a person (a fallback to a person, or a seat move) is numbered then", async () => {
    const f = fixture();
    const w = await f.work();
    expect(f.ref(w.qitemId)).toBeNull();
    f.repo.routeToFallback(w.qitemId, PERSON, "its seat is gone");
    expect(f.ref(w.qitemId)).toMatch(/^[A-Z]{3}-0001$/);
  });
});
