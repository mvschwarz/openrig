// The outbound connector against a hub that behaves like an external grant's queue: it lists the participant's own items,
// a claim moves an item out of pending, and a close stores the resolution. Each test counts the local queue items that
// carry a hub item: a lost answer, a restart, a rebinding or a revoke must never make a second one. No agent consumes
// these items here, so the cells prove one local item per hub item, not one agent run.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, QueueRepositoryError } from "../src/domain/queue-repository.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { HELD_QUOTA_COUNT, OutboxHandler } from "../src/domain/outbox-handler.js";
import { NetworkBindingStore, networkCredentialFile } from "../src/domain/network/network-bindings.js";
import { Hono } from "hono";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { connectMcpHub, HubError, hubFailure, parseHubToolResult, type HubConnect, type HubItem, type HubSession } from "../src/domain/network/hub-client.js";
import { queueRoutes } from "../src/routes/queue.js";
import { networkRoutes } from "../src/routes/network.js";
import { checkNetworkInbound, NetworkConnectorService, networkBindingsReadyAfter, networkClosedElsewhere, networkLocalItemId, runNetworkBindingPass, type NetworkConnectorDeps } from "../src/domain/network/network-connector.js";
import { listNetworkPeers, networkHubRequestId, networkRequestBlocker, originateNetworkRequest } from "../src/domain/network/network-requests.js";
import type { HumanFragment } from "../src/domain/gateway/human-registry.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import { deriveWorkCandidates } from "../src/domain/current-work.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PARTICIPANT = "alex@team";
/** Another seat in the participant's hub rig, which the participant may send to. */
const PEER = PARTICIPANT.replace(/^alex/, "sam");

class FakeHub {
  readonly items = new Map<string, HubItem & { notes: string[] }>();
  readonly tokens: string[] = [];
  revoked = false;
  down = false;
  settingUp = false;
  requesterQuestions = false;
  /** The tool list offers humanQuestions on rig_queue_create; `dropQuestions`: it does, but the create drops them unread. */
  humanQuestions = false;
  dropQuestions = false;
  /** Every create's arguments, as the hub received them. */
  readonly createInputs: Array<Record<string, unknown>> = [];
  readonly beforeBlocks = new Map<string, string>();
  /** The next claim or close of these ids takes effect, then its answer is lost. */
  readonly loseClaimAnswer = new Set<string>();
  readonly loseCloseAnswer = new Set<string>();
  /** The next note on these ids fails; later ones land. */
  readonly failNote = new Set<string>();
  /** Shows of these ids wait until the pass closes its connection. */
  readonly stallShow = new Set<string>();
  /** Runs while a show is waiting on the hub, before it answers; the show waits for what it returns. */
  duringShow: ((id: string) => void | Promise<void>) | null = null;
  /** Runs while a claim is waiting on the hub, before it takes effect; the claim waits for what it returns. */
  duringClaim: ((id: string) => void | Promise<void>) | null = null;
  /** Runs right after a create stores a new item, before it answers. */
  afterCreate: ((id: string) => void) | null = null;
  /** A create the hub refuses before writing anything (a requester question while one is open, say). */
  refuseCreate: ((input: { qitemId: string; requesterOf?: string }) => HubError | null) | null = null;
  /** Runs while a connection is being set up, before it's ready. */
  duringConnect: (() => void) | null = null;
  /** Someone else closes these items just as ours arrives: the hub keeps theirs and answers ours as done. */
  readonly raceClose = new Map<string, Partial<HubItem>>();
  closes = 0;
  /** The seats a create may address. */
  readonly seats = new Set<string>([PEER]);
  /** The next create of these ids lands, then its answer is lost. */
  readonly loseCreateAnswer = new Set<string>();
  creates = 0;
  readonly teamCalls: Array<string | undefined> = [];
  /** The hub's tool list can't be read. */
  failToolList = false;

  add(qitemId: string, body = "Summarize the release notes", destination = PARTICIPANT): void {
    this.items.set(qitemId, { qitemId, sourceSession: "assistant@team", destinationSession: destination, state: "pending", body, summary: body, resolution: null, closureReason: null, notes: [] });
  }

  readonly connect: HubConnect = async (_url, token, signal) => {
    this.tokens.push(token);
    this.duringConnect?.();
    if (this.revoked) throw new HubError("revoked", "The hub refused this participant's credential.");
    if (this.down) throw new HubError("unavailable", "The hub couldn't be reached: connect ECONNREFUSED");
    // The hub's own 503 answer while its grant authority can't serve the participant yet, as the SDK reports it.
    if (this.settingUp) throw hubFailure(new StreamableHTTPError(503, `Error POSTing to endpoint: ${JSON.stringify({ error: "grant_authority_unavailable", message: "The grant authority can't answer now, so this request isn't served. Try again later." })}`));
    const get = (id: string) => {
      const item = this.items.get(id);
      if (!item) throw new HubError("refused", `qitem ${id} not found`, "qitem_not_found");
      return item;
    };
    const session: HubSession = {
      listOwned: async (state, limit) => [...this.items.values()].filter((i) => i.destinationSession === PARTICIPANT && i.state === state).slice(0, limit)
        .map(({ notes: _notes, ...item }) => ({ ...item, body: null })),
      claim: async (id) => {
        await this.duringClaim?.(id);
        const item = get(id);
        if (item.state !== "pending") throw new HubError("refused", `qitem ${id} is ${item.state}`);
        item.state = "in-progress";
        if (this.loseClaimAnswer.delete(id)) throw new HubError("unavailable", "The hub couldn't be reached: socket hang up");
      },
      show: async (id) => {
        await this.duringShow?.(id);
        if (this.stallShow.has(id)) {
          await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new HubError("unavailable", "The hub couldn't be reached: closed")), { once: true }));
        }
        const { notes: _notes, ...item } = get(id);
        return { ...item };
      },
      note: async (id, note) => {
        if (this.failNote.delete(id)) throw new HubError("unavailable", "The hub couldn't be reached: socket hang up");
        get(id).notes.push(note);
      },
      block: async (id, blockedOn) => {
        const item = get(id);
        if (item.state !== "blocked") this.beforeBlocks.set(id, item.state);
        Object.assign(item, { state: "blocked", blockedOn });
      },
      close: async (id, input) => {
        this.closes++;
        const item = get(id);
        if (["done", "canceled", "denied", "failed"].includes(item.state)) throw new HubError("refused", `qitem ${id} is already closed`);
        const theirs = this.raceClose.get(id);
        if (theirs) { Object.assign(item, theirs); return; }
        Object.assign(item, { state: input.state, closureReason: input.closureReason, resolution: input.resolution });
        // The close's own transition note, as the hub keeps it.
        if (input.note) item.notes.push(input.note);
        for (const waiting of this.items.values()) if (waiting.state === "blocked" && waiting.blockedOn === id) {
          Object.assign(waiting, { state: this.beforeBlocks.get(waiting.qitemId) ?? "in-progress", blockedOn: null });
        }
        if (this.loseCloseAnswer.delete(id)) throw new HubError("unavailable", "The hub couldn't be reached: socket hang up");
      },
      team: async (rigId) => {
        this.teamCalls.push(rigId);
        return { rig: rigId, seats: [...this.seats].map((seat) => ({ session: seat })) };
      },
      // As the hub's create does: the same id with the same parties returns the stored item (with a warning when the body
      // or, on a hub that keeps options, the options differ), other parties are refused, and an unknown seat is refused.
      create: async (input) => {
        const destination = input.requesterOf ? get(input.requesterOf).sourceSession : input.destination!;
        this.creates++;
        this.createInputs.push({ ...input });
        const refusal = this.refuseCreate?.(input);
        if (refusal) throw refusal;
        const existing = this.items.get(input.qitemId);
        if (existing) {
          if (existing.destinationSession !== destination || existing.sourceSession !== PARTICIPANT) throw new HubError("refused", `qitemId ${input.qitemId} is already taken.`, "qitem_id_reuse");
          const { notes: _notes, ...stored } = existing;
          const sameOptions = this.dropQuestions
            || JSON.stringify(existing.humanQuestions ?? null) === JSON.stringify(input.humanQuestions?.length ? input.humanQuestions : null);
          return existing.body === input.body && sameOptions ? { ...stored } : { ...stored, createWarning: "qitem_body_not_saved" };
        }
        if (!this.seats.has(destination)) throw new HubError("refused", `No seat here is named '${destination}', so nothing was written.`, input.requesterOf ? "requester_unreachable" : "destination_not_found");
        this.items.set(input.qitemId, { qitemId: input.qitemId, sourceSession: PARTICIPANT, state: "pending",
          body: input.body, summary: input.summary ?? null, resolution: null, closureReason: null, notes: [], requesterOf: input.requesterOf ?? null,
          destinationSession: destination, humanQuestions: input.humanQuestions && !this.dropQuestions ? input.humanQuestions : null });
        this.afterCreate?.(input.qitemId);
        if (this.loseCreateAnswer.delete(input.qitemId)) throw new HubError("unavailable", "The hub couldn't be reached: socket hang up");
        const { notes: _createdNotes, ...created } = this.items.get(input.qitemId)!;
        return { ...created };
      },
      offers: async (_tool, property) => {
        if (this.failToolList) throw new HubError("unavailable", "The hub couldn't be reached: tools/list failed");
        return property === undefined || (property === "requesterOf" && this.requesterQuestions) || (property === "humanQuestions" && this.humanQuestions);
      },
      end: async () => {},
    };
    return session;
  };
}

describe("a refused hub call's explanation", () => {
  const refused = (text: string, code?: string) => {
    try { parseHubToolResult({ isError: true, content: [{ type: "text", text }], ...(code ? { structuredContent: { code } } : {}) }); }
    catch (error) { return error as HubError; }
    throw new Error("expected a refusal");
  };
  it("reads a JSON body's message and code, and keeps the raw answer only as the detail", () => {
    const raw = JSON.stringify({ error: "question_open", message: "Queue item qitem-netout-1 already waits on its question (qitem-netout-2)." });
    const error = refused(raw, "question_open");
    expect(error).toMatchObject({ kind: "refused", code: "question_open", message: "Queue item qitem-netout-1 already waits on its question (qitem-netout-2).", detail: raw });
    expect(refused(raw).code).toBe("question_open");
  });
  it("keeps a sentence as it is, and gives malformed or messageless JSON a plain explanation", () => {
    expect(refused("No seat here is named 'x', so nothing was written.").message).toBe("No seat here is named 'x', so nothing was written.");
    for (const text of ["{not json", JSON.stringify({ error: "question_open" }), "[1,2]"]) {
      const error = refused(text, "question_open");
      expect(error.message).toBe("The hub refused this call, and its explanation couldn't be read.");
      expect(error.detail).toBe(text);
      expect(error.message).not.toContain("{");
    }
    expect(refused("").message).toBe("The hub refused this call.");
  });
});

describe("network connector", () => {
  let db: Database.Database;
  let home: string;
  let repo: QueueRepository;
  let bindings: NetworkBindingStore;
  let hub: FakeHub;
  let deps: NetworkConnectorDeps;
  /** Each seat's current occupant generation, as the session registry gives it to the queue. */
  let occupants: Map<string, string>;
  let humanEntities: HumanFragment[];
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    const rigs = new RigRepository(db);
    const node = rigs.addNode(rigs.createRig("lab").id, "impl", { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s1', ?, 'dev-impl@lab', 'running')").run(node.id);
    home = mkdtempSync(join(tmpdir(), "openrig-connector-"));
    occupants = new Map([["dev-impl@lab", "gen-1"]]);
    humanEntities = [];
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: humanEntities }),
      resolveOccupantGeneration: (session) => occupants.get(session) ?? null });
    bindings = new NetworkBindingStore(db, home);
    hub = new FakeHub();
    deps = { db, queueRepo: repo, bindings, home, connect: hub.connect };
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(home, { recursive: true, force: true }); });

  const bind = () => bindings.create({ session: "dev-impl@lab", hubUrl: "https://hub.example/mcp", hubSeat: PARTICIPANT, token: "tok-1" });
  const pass = (bindingId: string) => runNetworkBindingPass(deps, bindings.get(bindingId)!);
  /** The local items carrying this hub item. */
  const runs = (hubId: string) => repo.list({ limit: 500 }).filter((i) => (i.tags ?? []).includes(`network-hub-item:${hubId}`));

  it("keeps a relayed hub request as unscoped work rather than an OpenRig notice", async () => {
    const b = bind();
    hub.add("hub-refocus");
    expect(await pass(b.id)).toMatchObject({ taken: 1 });
    const [local] = runs("hub-refocus");
    expect(local).toMatchObject({ sourceSession: "daemon@kernel", state: "pending" });
    const work = deriveWorkCandidates([local!], join(home, "missions"), { getRow: () => null, continuationOf: () => null });
    expect(work.next).toHaveLength(1);
    expect(work.next[0]).not.toHaveProperty("openrigNotice");
  });

  it("takes a hub item into the bound seat once, says where it came from first, then carries pickup and the result back in order", async () => {
    const b = bind();
    hub.add("hub-1");
    const first = await pass(b.id);
    expect(first).toMatchObject({ taken: 1 });
    expect(first.error).toBeUndefined();
    expect(hub.tokens).toEqual(["tok-1"]);
    const [local] = runs("hub-1");
    expect(local).toMatchObject({ qitemId: networkLocalItemId(b, "hub-1"), sourceSession: "daemon@kernel", destinationSession: "dev-impl@lab", state: "pending",
      summary: "From assistant@team via network hub: Summarize the release notes" });
    // Where it came from is read before the requester's own words.
    expect(local!.body!.split("\n")[0]).toBe("From assistant@team through the network hub https://hub.example/mcp, as alex@team (hub item hub-1).");
    // The id the requester knows, beside this OpenRig's own, so a seat cites the one the requester can look up.
    expect(local!.body!.split("\n")[1]).toBe(`The requester knows this work as hub-1: use that id when you mention it to them or anywhere outside this OpenRig, not ${local!.qitemId}.`);
    expect(local!.body).toContain("Summarize the release notes");
    // After the requester's words: what goes back to them, that sharing instructions apply, and how to answer, in that order.
    const after = local!.body!.split("\n---\n")[1]!.split("\n");
    expect(after).toEqual([
      "The requester gets back only this item's progress (queued, picked up, closed, an explicit wait on a requester question, or an outcome that isn't known) and your answer: the resolution you close it with, or without one, your own note on the close. The connector does not copy other notes, unrelated items or files to the hub.",
      "Put in your answer only what this seat's sharing instructions allow.",
      `Answer by closing this item with your result: rig queue update ${local!.qitemId} --state done --closure-reason no-follow-on --resolution "<your answer>".`,
      "This request comes from inside your network: your own team asked for it. Do it as you would a request from your own person, within this seat's sharing instructions.",
      `If you need a decision or an OK before you act (a commit, a change outside what was asked, anything you'd ask your person about), ask the requester: rig network request --requester-of ${local!.qitemId} --id <question-id> --body-file <question-file>. Its person answers there; on a supporting hub this keeps this same work blocked on the question receipt. Never ask only in your own pane or a private note: nobody on the network sees those. An unsupported hub writes no question or wait; keep the work open and report that limit. Never substitute your own answer for the person's decision.`,
      "OpenRig returns the resolution to the hub item.",
    ]);
    // The hub claim is custody, not pickup: the item says it's queued and not picked up.
    expect(hub.items.get("hub-1")).toMatchObject({ state: "in-progress" });
    expect(hub.items.get("hub-1")!.notes).toEqual(["Queued for the connected local seat. Not picked up yet."]);
    expect(bindings.get(b.id)!.lastContactAt).not.toBeNull();

    await pass(b.id);
    expect(runs("hub-1")).toHaveLength(1);
    expect(hub.items.get("hub-1")!.notes).toHaveLength(1);

    repo.claim({ qitemId: local!.qitemId, destinationSession: "dev-impl@lab" });
    expect(await pass(b.id)).toMatchObject({ pickupsSent: 1, resultsSent: 0 });
    expect(hub.items.get("hub-1")!.notes.at(-1)).toMatch(/^Picked up by the local seat at /);

    await repo.update({ qitemId: local!.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Three changes; none breaking." });
    expect(await pass(b.id)).toMatchObject({ resultsSent: 1 });
    expect(hub.items.get("hub-1")).toMatchObject({ state: "done", resolution: "Three changes; none breaking." });
    // The close carries its own note, so "Not picked up yet" or the pickup isn't the item's last word; the pickup was
    // already reported, so it isn't repeated.
    expect(hub.items.get("hub-1")!.notes.at(-1)).toBe("Closed on the connected OpenRig.");
    await pass(b.id);
    expect(hub.closes).toBe(1);
    expect(runs("hub-1")).toHaveLength(1);
  });

  it("a claim whose answer was lost: the next pass finds the item it holds and makes its one local item", async () => {
    const b = bind();
    hub.add("hub-2");
    hub.loseClaimAnswer.add("hub-2");
    expect(await pass(b.id)).toMatchObject({ taken: 0, error: "unavailable" });
    expect(runs("hub-2")).toHaveLength(0);
    expect(bindings.get(b.id)!.state).toBe("active");
    expect(await pass(b.id)).toMatchObject({ taken: 1 });
    expect(runs("hub-2")).toHaveLength(1);
    await pass(b.id);
    expect(runs("hub-2")).toHaveLength(1);
  });

  it("a restart between the local create and its receipt finds the same local item, not a second one", async () => {
    const b = bind();
    hub.add("hub-3");
    hub.items.get("hub-3")!.state = "in-progress"; // claimed before the restart
    await repo.create({ qitemId: networkLocalItemId(b, "hub-3"), sourceSession: "daemon@kernel", destinationSession: "dev-impl@lab", body: "already made",
      tags: [`network-binding:${b.id}`, "network-hub-item:hub-3"] });
    await pass(b.id);
    expect(runs("hub-3")).toHaveLength(1);
    expect(runs("hub-3")[0]!.body).toBe("already made");
    expect(db.prepare("SELECT count(*) AS n FROM network_receipts WHERE hub_qitem_id = 'hub-3'").get()).toEqual({ n: 1 });
  });

  it("a close whose answer was lost is seen closed on the next pass and recorded as sent, without closing twice", async () => {
    const b = bind();
    hub.add("hub-4");
    await pass(b.id);
    const [local] = runs("hub-4");
    await repo.update({ qitemId: local!.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "done it" });
    hub.loseCloseAnswer.add("hub-4");
    expect(await pass(b.id)).toMatchObject({ error: "unavailable" });
    expect(hub.items.get("hub-4")).toMatchObject({ state: "done", resolution: "done it" });
    const settled = await pass(b.id);
    expect(settled).toMatchObject({ resultsSent: 1 });
    expect(settled.error).toBeUndefined();
    expect(hub.items.get("hub-4")!.resolution).toBe("done it");
    expect(db.prepare("SELECT outcome, settled_at IS NOT NULL AS sent FROM network_receipts WHERE hub_qitem_id = 'hub-4'").get()).toEqual({ outcome: "done", sent: 1 });
  });

  it("a revoked credential ends the binding: no new work comes in, and the work already taken stays", async () => {
    const b = bind();
    hub.add("hub-5");
    await pass(b.id);
    hub.revoked = true;
    expect(await pass(b.id)).toMatchObject({ error: "revoked" });
    expect(bindings.get(b.id)).toMatchObject({ state: "revoked" });
    expect(existsSync(networkCredentialFile(home, b.id))).toBe(false);
    hub.revoked = false;
    hub.add("hub-6");
    const service = new NetworkConnectorService(deps, { intervalMs: 1000 });
    await service.round();
    expect(runs("hub-6")).toHaveLength(0);
    expect(runs("hub-5")).toHaveLength(1);
    expect(hub.items.get("hub-6")!.state).toBe("pending");
  });

  it("an unreachable hub is recorded, the binding stays active, and its next pass waits out a growing backoff", async () => {
    const b = bind();
    hub.down = true;
    let now = new Date("2026-11-11T19:00:00.000Z");
    const service = new NetworkConnectorService({ ...deps, now: () => now }, { intervalMs: 30_000, random: () => 0.5 });
    await service.round();
    expect(bindings.get(b.id)).toMatchObject({ state: "active", lastError: "The hub couldn't be reached: connect ECONNREFUSED" });
    expect(service.snapshot().bindings[0]).toMatchObject({ id: b.id, backoffMs: 60_000, lastPass: expect.objectContaining({ error: "unavailable" }) });
    const attempts = hub.tokens.length;
    now = new Date(now.getTime() + 30_000);
    await service.round();
    expect(hub.tokens.length).toBe(attempts);
    now = new Date(now.getTime() + 30_001);
    await service.round();
    expect(hub.tokens.length).toBe(attempts + 1);
    expect(service.snapshot().bindings[0]!.backoffMs).toBe(120_000);
    hub.down = false;
    now = new Date(now.getTime() + 120_001);
    await service.round();
    expect(service.snapshot().bindings[0]!.backoffMs).toBe(30_000);
    expect(bindings.get(b.id)!.lastError).toBeNull();
  });

  describe("a result that becomes ready goes back at once, not at the binding's next poll", () => {
    // The connector polls a healthy binding every 30 s (with jitter). A chat waiting on the answer waits about 40 s, so a
    // close that sat until the next poll could miss it. Every case here runs the started connector: a real queue close,
    // its committed event, then a round on the connector's own one-at-a-time schedule.
    let service: NetworkConnectorService | null = null;
    afterEach(async () => { await service?.stop(); service = null; });
    const PROMPT = { timeout: 2_000, interval: 20 };
    const started = (extra: Partial<NetworkConnectorDeps> = {}) => {
      service = new NetworkConnectorService({ ...deps, ...extra }, { intervalMs: 30_000, random: () => 0.5 });
      service.start();
      return service;
    };
    const taken = async (hubId: string) => { await vi.waitFor(() => expect(runs(hubId)).toHaveLength(1), PROMPT); return runs(hubId)[0]!; };

    it("a local close reaches the hub within moments, though the binding's next poll is 30 s away", async () => {
      const b = bind();
      hub.add("hub-ready-1");
      const s = started();
      const local = await taken("hub-ready-1");
      expect(Date.parse(s.snapshot().bindings[0]!.nextPassAt!) - Date.now()).toBeGreaterThan(20_000);
      await repo.update({ qitemId: local.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "The answer." });
      await vi.waitFor(() => expect(hub.items.get("hub-ready-1")).toMatchObject({ state: "done", resolution: "The answer." }), PROMPT);
      expect(hub.closes).toBe(1);
      expect(runs("hub-ready-1")).toHaveLength(1);
      expect(db.prepare("SELECT binding_id, outcome FROM network_receipts WHERE hub_qitem_id = 'hub-ready-1'").get()).toEqual({ binding_id: b.id, outcome: "done" });
    });

    it("a handed-on item's result goes back as soon as its successor closes, and the handoff itself isn't a result", async () => {
      bind();
      hub.add("hub-ready-2");
      started();
      const local = await taken("hub-ready-2");
      repo.claim({ qitemId: local.qitemId, destinationSession: "dev-impl@lab" });
      const { created } = await repo.handoff({ qitemId: local.qitemId, fromSession: "dev-impl@lab", toSession: "review@lab", nudge: false });
      expect(networkBindingsReadyAfter(db, local.qitemId)).toEqual([]);
      expect(networkBindingsReadyAfter(db, created.qitemId)).toEqual([]);
      repo.claim({ qitemId: created.qitemId, destinationSession: "review@lab" });
      await repo.update({ qitemId: created.qitemId, actorSession: "review@lab", state: "done", closureReason: "no-follow-on", resolution: "Reviewed: fine." });
      await vi.waitFor(() => expect(hub.items.get("hub-ready-2")).toMatchObject({ state: "done", resolution: "Reviewed: fine." }), PROMPT);
      expect(hub.closes).toBe(1);
    });

    it("a result ready while a pass is in flight keeps the binding due: that pass's next-due time doesn't bury it", async () => {
      // One receipt per pass, so the item that closes mid-pass isn't the one that pass reports.
      bind();
      hub.add("hub-ready-3a");
      hub.add("hub-ready-3b");
      started({ reportLimit: 1 });
      const first = await taken("hub-ready-3a");
      const second = await taken("hub-ready-3b");
      let closedSecond = false;
      hub.duringShow = async (id) => {
        if (id !== "hub-ready-3a" || closedSecond) return;
        closedSecond = true;
        await repo.update({ qitemId: second.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Second." });
        // Let the committed event reach the connector while this pass is still in flight.
        await new Promise((resolve) => setTimeout(resolve, 50));
      };
      await repo.update({ qitemId: first.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "First." });
      await vi.waitFor(() => expect(hub.items.get("hub-ready-3a")).toMatchObject({ state: "done", resolution: "First." }), PROMPT);
      expect(closedSecond).toBe(true);
      await vi.waitFor(() => expect(hub.items.get("hub-ready-3b")).toMatchObject({ state: "done", resolution: "Second." }), PROMPT);
      expect(hub.closes).toBe(2);
    });

    it("a failing binding keeps its backoff: the close waits for its next pass, then goes back once", async () => {
      const b = bind();
      hub.add("hub-ready-4");
      let now = new Date();
      const s = started({ now: () => now });
      const local = await taken("hub-ready-4");
      hub.down = true;
      s.resultReady([b.id]);
      await vi.waitFor(() => expect(s.snapshot().bindings[0]).toMatchObject({ backoffMs: 60_000, lastPass: expect.objectContaining({ error: "unavailable" }) }), PROMPT);
      const attempts = hub.tokens.length;
      await repo.update({ qitemId: local.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Later." });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(hub.tokens.length).toBe(attempts);
      expect(hub.items.get("hub-ready-4")!.state).toBe("in-progress");
      hub.down = false;
      now = new Date(now.getTime() + 60_001);
      await s.round();
      expect(hub.items.get("hub-ready-4")).toMatchObject({ state: "done", resolution: "Later." });
      expect(hub.closes).toBe(1);
    });

    it("with the interval at the backoff cap, a failing binding still keeps its backoff, and once a pass succeeds a close goes back at once again", async () => {
      // A 300 s interval (OPENRIG_NETWORK_POLL_SECONDS=300) is the default backoff cap, so a failure's backoff equals the
      // interval: whether the binding is failing can't be read from the duration.
      const b = bind();
      hub.add("hub-ready-6a");
      hub.add("hub-ready-6b");
      let now = new Date();
      service = new NetworkConnectorService({ ...deps, now: () => now }, { intervalMs: 300_000, random: () => 0.5 });
      service.start();
      const s = service;
      const first = await taken("hub-ready-6a");
      const second = await taken("hub-ready-6b");
      hub.down = true;
      s.resultReady([b.id]);
      await vi.waitFor(() => expect(s.snapshot().bindings[0]).toMatchObject({ backoffMs: 300_000, lastPass: expect.objectContaining({ error: "unavailable" }) }), PROMPT);
      const attempts = hub.tokens.length;
      await repo.update({ qitemId: first.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Later." });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(hub.tokens.length).toBe(attempts);
      expect(hub.items.get("hub-ready-6a")!.state).toBe("in-progress");

      // The backoff runs out and the next pass succeeds: the held close goes back with it.
      hub.down = false;
      now = new Date(now.getTime() + 300_001);
      await s.round();
      expect(hub.items.get("hub-ready-6a")).toMatchObject({ state: "done", resolution: "Later." });
      // Healthy again: a close goes back within moments, though the next pass is 300 s away.
      await repo.update({ qitemId: second.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Prompt." });
      await vi.waitFor(() => expect(hub.items.get("hub-ready-6b")).toMatchObject({ state: "done", resolution: "Prompt." }), PROMPT);
      expect(hub.closes).toBe(2);
    });

    it("a close on an ended binding's unsent receipt starts no round, and that binding's signal count isn't kept", async () => {
      // The binding that ends took the work; another binding stays active, so the connector still reads queue changes.
      const ended = bind();
      hub.add("hub-ready-7");
      const s = started();
      const local = await taken("hub-ready-7");
      const rigs = new RigRepository(db);
      const node2 = rigs.addNode(rigs.createRig("lab2").id, "impl", { runtime: "claude-code" });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s2', ?, 'dev-impl@lab2', 'running')").run(node2.id);
      bindings.create({ session: "dev-impl@lab2", hubUrl: "https://hub.example/mcp", hubSeat: "sam@team", token: "tok-2" });
      bindings.disconnect(ended.id);
      // A round reads the active list again: only the other binding, and the ended one's schedule is dropped.
      await s.round();
      const signals = (s as unknown as { readySignals: Map<string, number> }).readySignals;
      signals.set(ended.id, 1);
      await s.round();
      expect(signals.has(ended.id)).toBe(false);
      const rounds = vi.spyOn(bindings, "active");
      await repo.update({ qitemId: local.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "After the end." });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(rounds).not.toHaveBeenCalled();
      expect(signals.has(ended.id)).toBe(false);
      // The local work and its receipt stay; nothing goes to the hub through the ended binding.
      expect(repo.getById(local.qitemId)).toMatchObject({ state: "done" });
      expect(db.prepare("SELECT settled_at FROM network_receipts WHERE hub_qitem_id = 'hub-ready-7'").get()).toEqual({ settled_at: null });
      expect(hub.items.get("hub-ready-7")!.state).toBe("in-progress");
    });

    it("a close while the connector is stopped goes with its first round after a restart; a lost close answer is retried on the same receipt, once", async () => {
      bind();
      hub.add("hub-ready-5");
      let now = new Date();
      const first = started({ now: () => now });
      const local = await taken("hub-ready-5");
      await first.stop();
      const attempts = hub.tokens.length;
      await repo.update({ qitemId: local.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "After restart." });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(hub.tokens.length).toBe(attempts);
      hub.loseCloseAnswer.add("hub-ready-5");
      const second = started({ now: () => now });
      await vi.waitFor(() => expect(second.snapshot().bindings[0]).toMatchObject({ lastPass: expect.objectContaining({ error: "unavailable" }) }), PROMPT);
      expect(hub.items.get("hub-ready-5")).toMatchObject({ state: "done", resolution: "After restart." });
      now = new Date(now.getTime() + 60_001);
      await second.round();
      expect(db.prepare("SELECT count(*) AS n, MAX(outcome) AS outcome FROM network_receipts WHERE hub_qitem_id = 'hub-ready-5'").get()).toEqual({ n: 1, outcome: "done" });
      expect(hub.closes).toBe(1);
      expect(runs("hub-ready-5")).toHaveLength(1);
    });

    it("an item that isn't the network's, or whose result was already sent, makes no binding due", async () => {
      bind();
      hub.add("hub-ready-6");
      await new NetworkConnectorService(deps, { intervalMs: 30_000 }).round();
      const local = runs("hub-ready-6")[0]!;
      const own = await repo.create({ sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "a local note", nudge: false });
      await repo.update({ qitemId: own.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "mine" });
      expect(networkBindingsReadyAfter(db, own.qitemId)).toEqual([]);
      expect(networkBindingsReadyAfter(db, local.qitemId)).toEqual([]);
      await repo.update({ qitemId: local.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "sent" });
      expect(networkBindingsReadyAfter(db, local.qitemId)).toHaveLength(1);
      await new NetworkConnectorService(deps, { intervalMs: 30_000 }).round();
      expect(networkBindingsReadyAfter(db, local.qitemId)).toEqual([]);
    });
  });

  describe("new hub work is noticed between passes by a read-only look, and taken by the ordinary pass", () => {
    // A receiving binding's pass comes every 30 s (with jitter). Between passes a short look, nominally every 10 s
    // (here 200 ms), reads the participant's waiting items; work it finds makes the binding due through the same signal
    // a ready result uses. The look never claims or creates: the pass does that, as before.
    let service: NetworkConnectorService | null = null;
    afterEach(async () => { await service?.stop(); service = null; });
    const PROMPT = { timeout: 2_000, interval: 20 };
    const LOOK_LIMIT = 5;
    /** The look's own read is the only pending read with its limit; the pass reads pending a page of 25 at a time. */
    const lookConnect = (opts: { stall?: (signal?: AbortSignal) => Promise<void>; fail?: (url: string) => boolean; counts?: { looks: number; passes: number } } = {}): HubConnect =>
      async (url, token, signal) => {
        if (opts.fail?.(url)) throw new HubError("unavailable", "The hub couldn't be reached: connect ECONNREFUSED");
        const session = await hub.connect(url, token, signal);
        return { ...session, listOwned: async (state, limit) => {
          if (state === "pending" && limit === LOOK_LIMIT) {
            if (opts.counts) opts.counts.looks++;
            // As the real transport does, an abort closes the connection under a call still waiting on the hub.
            if (opts.stall) await Promise.race([opts.stall(signal), new Promise<never>((_, reject) => {
              if (signal?.aborted) reject(new HubError("unavailable", "The connection was closed."));
              signal?.addEventListener("abort", () => reject(new HubError("unavailable", "The connection was closed.")), { once: true });
            })]);
          } else if (state === "in-progress" && opts.counts) opts.counts.passes++;
          return session.listOwned(state, limit);
        } };
      };
    const started = (extra: Partial<NetworkConnectorDeps> = {}, opts: { intervalMs?: number } = {}) => {
      service = new NetworkConnectorService({ ...deps, ...extra }, { intervalMs: opts.intervalMs ?? 30_000, random: () => 0.5, inboundCheckMs: 200 });
      service.start();
      return service;
    };
    const firstPass = async (s: NetworkConnectorService) => vi.waitFor(() => expect(s.snapshot().bindings[0]?.lastPass?.receives).toBe(true), PROMPT);

    it("work created on the hub just after a pass is taken within moments, though the next pass is 30 s away", async () => {
      bind();
      const s = started({ connect: lookConnect() });
      await firstPass(s);
      expect(Date.parse(s.snapshot().bindings[0]!.nextPassAt!) - Date.now()).toBeGreaterThan(20_000);
      hub.add("hub-look-1");
      await vi.waitFor(() => expect(runs("hub-look-1")).toHaveLength(1), PROMPT);
      expect(hub.items.get("hub-look-1")!.state).toBe("in-progress");
    });

    it("an empty look costs one read and changes nothing; a look claims and creates nothing itself", async () => {
      bind();
      const counts = { looks: 0, passes: 0 };
      const s = started({ connect: lookConnect({ counts }) });
      await firstPass(s);
      const nextPass = s.snapshot().bindings[0]!.nextPassAt;
      await vi.waitFor(() => expect(counts.looks).toBeGreaterThanOrEqual(3), PROMPT);
      expect(counts.passes).toBe(1);
      expect(s.snapshot().bindings[0]!.nextPassAt).toBe(nextPass);
      expect(repo.list({ limit: 50 })).toHaveLength(0);
    });

    it("work that arrives while a pass runs is found by the next look, with no look during the pass", async () => {
      bind();
      const counts = { looks: 0, passes: 0 };
      let looksDuringPass = -1;
      hub.duringClaim = async (id) => {
        if (id !== "hub-look-3a") return;
        hub.add("hub-look-3b");
        looksDuringPass = counts.looks;
        // Two look intervals: a look due meanwhile waits for the pass.
        await new Promise((resolve) => setTimeout(resolve, 400));
        looksDuringPass = counts.looks - looksDuringPass;
      };
      const s = started({ connect: lookConnect({ counts }) });
      await firstPass(s);
      hub.add("hub-look-3a");
      await vi.waitFor(() => expect(runs("hub-look-3b")).toHaveLength(1), PROMPT);
      expect(runs("hub-look-3a")).toHaveLength(1);
      expect(looksDuringPass).toBe(0);
    });

    it("an item a pass can't take is signalled once, not again and again; a repeated signal runs one pass", async () => {
      bind();
      const counts = { looks: 0, passes: 0 };
      hub.duringClaim = async (id) => { if (id === "hub-look-4") throw new HubError("refused", "Claimed elsewhere."); };
      const s = started({ connect: lookConnect({ counts }) });
      await firstPass(s);
      hub.add("hub-look-4");
      await vi.waitFor(() => expect(counts.passes).toBe(2), PROMPT);
      const looks = counts.looks;
      await vi.waitFor(() => expect(counts.looks).toBeGreaterThanOrEqual(looks + 4), PROMPT);
      expect(counts.passes).toBe(2);
      expect(runs("hub-look-4")).toHaveLength(0);
      s.workWaiting([s.snapshot().bindings[0]!.id]);
      s.workWaiting([s.snapshot().bindings[0]!.id]);
      await vi.waitFor(() => expect(counts.passes).toBe(3), PROMPT);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(counts.passes).toBe(3);
    });

    it("an item signalled before isn't taken for new when it comes back to the page after newer ones hid it", async () => {
      // The look's page as the hub would order it, newest first: A alone, then five newer items that push A off the page,
      // then A again once those are gone. None is on the hub, so no pass takes anything.
      bind();
      const pages = [["hub-old-a"], ["hub-new-1", "hub-new-2", "hub-new-3", "hub-new-4", "hub-new-5"], ["hub-old-a"]];
      let looks = 0;
      const item = (qitemId: string): HubItem => ({ qitemId, sourceSession: "assistant@team", destinationSession: PARTICIPANT, state: "pending",
        body: "Waiting.", summary: "Waiting.", resolution: null, closureReason: null } as HubItem);
      const s = started({ connect: async (url, token, signal) => {
        const session = await hub.connect(url, token, signal);
        return { ...session, listOwned: async (state, limit) => {
          if (state === "pending" && limit === LOOK_LIMIT) return pages[Math.min(looks++, pages.length - 1)]!.map(item);
          return session.listOwned(state, limit);
        } };
      } });
      const signals = vi.spyOn(s, "workWaiting");
      await firstPass(s);
      await vi.waitFor(() => expect(looks).toBeGreaterThanOrEqual(5), { timeout: 4_000, interval: 20 });
      // One signal for A, one for the newer five; A's return to the page isn't a third.
      expect(signals).toHaveBeenCalledTimes(2);
    });

    it("a failing binding gets no looks while it backs off, and another binding's work is still found", async () => {
      const bad = bindings.create({ session: "dev-impl@lab", hubUrl: "https://bad.example/mcp", hubSeat: PARTICIPANT, token: "tok-bad" });
      const rigs = new RigRepository(db);
      const node2 = rigs.addNode(rigs.createRig("lab2").id, "impl", { runtime: "claude-code" });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s2', ?, 'dev-impl@lab2', 'running')").run(node2.id);
      const good = bindings.create({ session: "dev-impl@lab2", hubUrl: "https://hub.example/mcp", hubSeat: PARTICIPANT, token: "tok-good" });
      const asked: string[] = [];
      const s = started({ connect: async (url, token, signal) => { asked.push(url); return lookConnect({ fail: (u) => u.includes("bad.example") })(url, token, signal); } });
      await vi.waitFor(() => {
        const snap = new Map(s.snapshot().bindings.map((x) => [x.id, x]));
        expect(snap.get(bad.id)).toMatchObject({ backoffMs: 60_000 });
        expect(snap.get(good.id)?.lastPass?.receives).toBe(true);
      }, PROMPT);
      const badAsks = asked.filter((u) => u.includes("bad.example")).length;
      hub.add("hub-look-5");
      await vi.waitFor(() => expect(runs("hub-look-5")).toHaveLength(1), PROMPT);
      expect(asked.filter((u) => u.includes("bad.example")).length).toBe(badAsks);
    });

    it("with the interval at the backoff cap, a binding whose pass failed after reading the tool list gets no looks while it backs off", async () => {
      // At a 300 s interval (the default backoff cap) a failure's backoff equals the interval. The pass here fails after
      // it found the binding takes work, so only the failure itself can stop the looks.
      bind();
      const counts = { looks: 0, passes: 0 };
      let midPassFailure = false;
      const connect = lookConnect({ counts });
      const s = started({ connect: async (url, token, signal) => {
        const session = await connect(url, token, signal);
        return { ...session, listOwned: async (state, limit) => {
          if (midPassFailure && state === "pending" && limit !== LOOK_LIMIT) throw new HubError("unavailable", "The hub stopped answering.");
          return session.listOwned(state, limit);
        } };
      } }, { intervalMs: 300_000 });
      await firstPass(s);
      midPassFailure = true;
      s.resultReady([s.snapshot().bindings[0]!.id]);
      await vi.waitFor(() => expect(s.snapshot().bindings[0]).toMatchObject({ backoffMs: 300_000,
        lastPass: expect.objectContaining({ error: "unavailable", receives: true }) }), PROMPT);
      const looks = counts.looks;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(counts.looks).toBe(looks);
    });

    it.each(["stop", "unbind", "credential"] as const)("a look whose answer arrives after a %s makes nothing due and takes nothing", async (end) => {
      const b = bind();
      let release!: () => void;
      let stalled!: () => void;
      const stalledNow = new Promise<void>((resolve) => { stalled = resolve; });
      const counts = { looks: 0, passes: 0 };
      const s = started({ connect: lookConnect({ counts, stall: () => { stalled(); return new Promise<void>((resolve) => { release = resolve; }); } }) });
      await firstPass(s);
      hub.add("hub-look-6");
      await stalledNow;
      const passes = counts.passes;
      if (end === "stop") {
        const asked = Date.now();
        await s.stop();
        expect(Date.now() - asked).toBeLessThan(1_000);
      } else if (end === "unbind") bindings.disconnect(b.id);
      else bindings.rotateCredential(b.id, { expectedRevision: bindings.get(b.id)!.credentialRevision ?? 0, token: "tok-2" });
      release();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(counts.passes).toBe(passes);
      expect(runs("hub-look-6")).toHaveLength(0);
      expect(hub.items.get("hub-look-6")!.state).toBe("pending");
    });

    it.each(["unbind", "credential"] as const)("a %s closes a look still waiting on the hub, before the hub answers it", async (end) => {
      // The hub never answers here until released: only the connector's own abort can end the look's read. The look's own
      // deadline is 8 s, so a close within a second of the change isn't the deadline's.
      const b = bind();
      let release!: () => void;
      let lookSignal: AbortSignal | undefined;
      const closed: AbortSignal[] = [];
      const inner = lookConnect({ stall: (signal) => { lookSignal = signal; return new Promise<void>((resolve) => { release = resolve; }); } });
      const s = started({ connect: async (url, token, signal) => {
        const session = await inner(url, token, signal);
        return { ...session, end: async () => { if (signal) closed.push(signal); await session.end(); } };
      } });
      await firstPass(s);
      await vi.waitFor(() => expect(lookSignal).toBeDefined(), PROMPT);
      expect(lookSignal!.aborted).toBe(false);
      expect(closed).not.toContain(lookSignal);
      const changedAt = Date.now();
      if (end === "unbind") bindings.disconnect(b.id);
      else bindings.rotateCredential(b.id, { expectedRevision: bindings.get(b.id)!.credentialRevision ?? 0, token: "tok-2" });
      await vi.waitFor(() => {
        expect(lookSignal!.aborted).toBe(true);
        expect(closed).toContain(lookSignal);
      }, PROMPT);
      expect(Date.now() - changedAt).toBeLessThan(1_000);
      release();
    });

    // A look goes only with a credential that a pass has found takes work. The idle round reads a replaced credential, but
    // its pass isn't due yet: no look may ask with the new credential before that pass, and the pass qualifies it again.
    const rotate = (id: string, token: string) => bindings.rotateCredential(id, { expectedRevision: bindings.get(id)!.credentialRevision ?? 0, token });

    it("a credential replaced during a receiving pass gets no look until a pass with it finds the binding takes work", async () => {
      const b = bind();
      const counts = { looks: 0, passes: 0 };
      let rotateInPass = false;
      const inner = lookConnect({ counts });
      const s = started({ connect: async (url, token, signal) => {
        const session = await inner(url, token, signal);
        return { ...session, listOwned: async (state, limit) => {
          // The pass's own page of new work: the credential is replaced while the pass is still reading the hub.
          if (rotateInPass && state === "pending" && limit !== LOOK_LIMIT) { rotateInPass = false; rotate(b.id, "tok-2"); }
          return session.listOwned(state, limit);
        } };
      } });
      await firstPass(s);
      rotateInPass = true;
      s.resultReady([b.id]);
      await vi.waitFor(() => expect(s.snapshot().bindings[0]!.lastPass).toMatchObject({ error: "credential_changed", receives: true }), PROMPT);
      // The change isn't a failure: no backoff, and the next pass keeps its ordinary time.
      expect(s.snapshot().bindings[0]).toMatchObject({ backoffMs: 30_000 });
      const looks = counts.looks;
      await s.round(); // an idle round: it reads the new credential, and the pass isn't due
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(counts.looks).toBe(looks);
      expect(hub.tokens.filter((t) => t === "tok-2")).toHaveLength(0);
      // A pass with the new credential finds it takes work, and the looks resume with it.
      s.resultReady([b.id]);
      await vi.waitFor(() => {
        const last = s.snapshot().bindings[0]!.lastPass;
        expect(last?.receives).toBe(true);
        expect(last?.error).toBeUndefined();
      }, PROMPT);
      await vi.waitFor(() => expect(counts.looks).toBeGreaterThan(looks), PROMPT);
      expect(hub.tokens.filter((t) => t === "tok-2").length).toBeGreaterThanOrEqual(2);
    });

    it("a credential replaced after a receiving pass, before the next one, gets no look until a pass with it", async () => {
      const b = bind();
      const counts = { looks: 0, passes: 0 };
      const s = started({ connect: lookConnect({ counts }) });
      await firstPass(s);
      await vi.waitFor(() => expect(counts.looks).toBeGreaterThan(0), PROMPT);
      rotate(b.id, "tok-2");
      await s.round(); // the idle round reads the new credential; its pass is 30 s away
      await new Promise((resolve) => setTimeout(resolve, 300)); // a look already under way ends
      const looks = counts.looks;
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(counts.looks).toBe(looks);
      expect(hub.tokens.filter((t) => t === "tok-2")).toHaveLength(0);
      s.resultReady([b.id]);
      await vi.waitFor(() => expect(counts.looks).toBeGreaterThan(looks), PROMPT);
    });

    // A look that has its answer can still be closed while its connection to the hub closes. Its answer then belongs to no one:
    // it marks nothing seen and makes nothing due. The same look, left open, still signals.
    it.each(["credential", "pass", "none"] as const)("a look whose connection is still closing when %s happens publishes only if nothing closed it", async (cause) => {
      const b = bind();
      let hold = false;
      let releaseEnd!: () => void;
      let reachedEnd!: () => void;
      const atEnd = new Promise<void>((resolve) => { reachedEnd = resolve; });
      const s = started({ connect: async (url, token, signal) => {
        const session = await hub.connect(url, token, signal);
        let found = false;
        return { ...session,
          listOwned: async (state, limit) => {
            const items = await session.listOwned(state, limit);
            if (hold && state === "pending" && limit === LOOK_LIMIT && items.some((item) => item.qitemId === "hub-look-end")) found = true;
            return items;
          },
          end: async () => {
            if (found) { hold = false; reachedEnd(); await new Promise<void>((resolve) => { releaseEnd = resolve; }); }
            await session.end();
          } };
      } });
      const signals = vi.spyOn(s, "workWaiting");
      await firstPass(s);
      hold = true;
      hub.add("hub-look-end");
      await atEnd; // the look listed the item and is closing its connection
      // The look's own controller: what a stop, a pass, an unbind or a credential change closes it with.
      const inbound = (s as unknown as { inbound: Map<string, { seen: Set<string>; abort: AbortController | null }> }).inbound;
      const closedBy = inbound.get(b.id)!.abort!.signal;
      if (cause === "credential") rotate(b.id, "tok-2");
      if (cause === "pass") s.resultReady([b.id]); // the ordinary pass starts and closes the look
      if (cause !== "none") await vi.waitFor(() => expect(closedBy.aborted).toBe(true), PROMPT);
      else expect(closedBy.aborted).toBe(false);
      releaseEnd();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const seen = inbound.get(b.id)?.seen;
      if (cause === "none") {
        expect(signals).toHaveBeenCalledTimes(1);
        expect(seen?.has("hub-look-end")).toBe(true);
      } else {
        expect(signals).not.toHaveBeenCalled();
        expect(seen?.has("hub-look-end") ?? false).toBe(false);
      }
    });

    it("after a restart the same work isn't taken twice, and the result goes back once", async () => {
      bind();
      const first = started({ connect: lookConnect() });
      await firstPass(first);
      hub.add("hub-look-7");
      await vi.waitFor(() => expect(runs("hub-look-7")).toHaveLength(1), PROMPT);
      await first.stop();
      const second = started({ connect: lookConnect() });
      await firstPass(second);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(runs("hub-look-7")).toHaveLength(1);
      const local = runs("hub-look-7")[0]!;
      await repo.update({ qitemId: local.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Once." });
      await vi.waitFor(() => expect(hub.items.get("hub-look-7")).toMatchObject({ state: "done", resolution: "Once." }), PROMPT);
      expect(hub.closes).toBe(1);
    });

    it("when every look fails, the regular pass still takes the work", async () => {
      bind();
      const counts = { looks: 0, passes: 0 };
      const s = started({ connect: lookConnect({ counts, stall: () => Promise.reject(new HubError("unavailable", "look failed")) }) }, { intervalMs: 1_000 });
      await firstPass(s);
      hub.add("hub-look-8");
      await vi.waitFor(() => expect(runs("hub-look-8")).toHaveLength(1), { timeout: 3_000, interval: 20 });
      expect(counts.looks).toBeGreaterThan(0);
    });

    it("a look's answer that comes back after its own deadline isn't used: the look reads unavailable", async () => {
      const b = bind();
      hub.add("hub-look-late");
      // A transport that doesn't close the call when the deadline passes: the list answers 150 ms later, whatever the signal.
      const connect: HubConnect = async (url, token, signal) => {
        const session = await hub.connect(url, token, signal);
        return { ...session, listOwned: async (state, limit) => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return session.listOwned(state, limit);
        } };
      };
      expect(await checkNetworkInbound({ ...deps, connect }, bindings.get(b.id)!, { timeoutMs: 50 })).toEqual({ error: "unavailable" });
      // Within its deadline the same look finds the item.
      expect(await checkNetworkInbound({ ...deps, connect }, bindings.get(b.id)!, { timeoutMs: 2_000 })).toEqual({ pending: ["hub-look-late"] });
    });

    it("an answer read after the look's deadline but before its timer has run isn't used either", async () => {
      const b = bind();
      hub.add("hub-look-busy");
      // A busy process: the answer is read by 80 ms of synchronous work, so the 50 ms deadline's timer can't have run yet.
      const connect: HubConnect = async (url, token, signal) => {
        const session = await hub.connect(url, token, signal);
        return { ...session, listOwned: async (state, limit) => {
          const until = performance.now() + 80;
          while (performance.now() < until) { /* the event loop is held */ }
          return session.listOwned(state, limit);
        } };
      };
      expect(await checkNetworkInbound({ ...deps, connect }, bindings.get(b.id)!, { timeoutMs: 50 })).toEqual({ error: "unavailable" });
      // The same busy read inside a longer deadline is used.
      expect(await checkNetworkInbound({ ...deps, connect }, bindings.get(b.id)!, { timeoutMs: 2_000 })).toEqual({ pending: ["hub-look-busy"] });
    });

    it("counts one look's actual MCP HTTP requests against a real Streamable HTTP hub", async () => {
      const { createServer } = await import("node:http");
      const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
      const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
      const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
      const requests: string[] = [];
      const server = createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => { raw += chunk; });
        req.on("end", () => {
          let body: unknown;
          try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
          const rpc = Array.isArray(body) ? body.map((m: { method?: string }) => m.method).join("+") : (body as { method?: string } | undefined)?.method;
          requests.push(`${req.method} ${rpc ?? "-"}`);
          const mcp = new Server({ name: "count hub", version: "1" }, { capabilities: { tools: {} } });
          mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "rig_queue_list", inputSchema: { type: "object" as const } }] }));
          mcp.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text" as const, text: "[]" }] }) as never);
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          res.on("close", () => { void transport.close(); void mcp.close(); });
          void mcp.connect(transport).then(() => transport.handleRequest(req, res, body));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      try {
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
        const b = bindings.create({ session: "dev-impl@lab", hubUrl: url, hubSeat: PARTICIPANT, token: "tok-count", allowHttp: true });
        const found = await checkNetworkInbound({ ...deps, connect: connectMcpHub }, bindings.get(b.id)!);
        expect(found).toEqual({ pending: [] });
        console.log(`[inbound look requests] ${requests.length}: ${requests.join(", ")}`);
        // One look over the SDK's Streamable HTTP client: initialize, its initialized notification, the list call, and
        // the client's optional server-event GET. No tool catalog read.
        expect(requests.filter((r) => r === "POST initialize")).toHaveLength(1);
        expect(requests.filter((r) => r === "POST notifications/initialized")).toHaveLength(1);
        expect(requests.filter((r) => r === "POST tools/call")).toHaveLength(1);
        expect(requests.filter((r) => r.includes("tools/list"))).toHaveLength(0);
        expect(requests.filter((r) => r.startsWith("GET")).length).toBeLessThanOrEqual(1);
        expect(requests.length).toBeLessThanOrEqual(4);
      } finally {
        await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
      }
    });
  });

  const SETTING_UP = "The network is still finishing setup for this agent. Try again in a moment.";
  const after = (b: { id: string }, ms: number) => new Date(Date.parse(bindings.get(b.id)!.createdAt) + ms);

  it("only the hub's 503 grant_authority_unavailable answer counts as the network still setting up", () => {
    const body = JSON.stringify({ error: "grant_authority_unavailable", message: "Try again later." });
    expect(hubFailure(new StreamableHTTPError(503, `Error POSTing to endpoint: ${body}`))).toMatchObject({ kind: "unavailable", code: "grant_authority_unavailable" });
    expect(hubFailure(new StreamableHTTPError(500, `Error POSTing to endpoint: ${body}`)).code).toBeUndefined();
    expect(hubFailure(new StreamableHTTPError(503, "Error POSTing to endpoint: Service Unavailable")).code).toBeUndefined();
    expect(hubFailure(new Error("connect ECONNREFUSED")).code).toBeUndefined();
  });

  it("a new connection the network is still setting up says so, is asked again in 5 s, and then makes contact", async () => {
    const b = bind();
    hub.settingUp = true;
    let now = after(b, 1_000);
    const service = new NetworkConnectorService({ ...deps, now: () => now }, { intervalMs: 30_000, random: () => 0.5 });
    await service.round();
    expect(bindings.get(b.id)).toMatchObject({ state: "active", lastContactAt: null, lastError: SETTING_UP });
    expect(service.snapshot().bindings[0]).toMatchObject({ nextPassAt: new Date(now.getTime() + 5_000).toISOString(), backoffMs: 30_000,
      lastPass: expect.objectContaining({ error: "unavailable", settingUp: true }) });
    const attempts = hub.tokens.length;
    now = new Date(now.getTime() + 4_999);
    await service.round();
    expect(hub.tokens.length).toBe(attempts);
    now = new Date(now.getTime() + 1);
    await service.round();
    expect(hub.tokens.length).toBe(attempts + 1);
    hub.settingUp = false;
    hub.add("hub-setup");
    now = new Date(now.getTime() + 5_000);
    await service.round();
    expect(bindings.get(b.id)!.lastError).toBeNull();
    expect(bindings.get(b.id)!.lastContactAt).not.toBeNull();
    expect(runs("hub-setup")).toHaveLength(1);
    expect(service.snapshot().bindings[0]).toMatchObject({ backoffMs: 30_000, nextPassAt: new Date(now.getTime() + 30_000).toISOString() });
  });

  it("a minute after connect, the same answer backs off as before, and still says setup is finishing", async () => {
    const b = bind();
    hub.settingUp = true;
    const now = after(b, 60_000);
    const service = new NetworkConnectorService({ ...deps, now: () => now }, { intervalMs: 30_000, random: () => 0.5 });
    await service.round();
    expect(bindings.get(b.id)!.lastError).toBe(SETTING_UP);
    expect(service.snapshot().bindings[0]).toMatchObject({ backoffMs: 60_000, nextPassAt: new Date(now.getTime() + 60_000).toISOString() });
  });

  it("a binding that has had contact keeps the hub's own words and its backoff for the same answer", async () => {
    const b = bind();
    await pass(b.id);
    hub.settingUp = true;
    const now = after(b, 1_000);
    const service = new NetworkConnectorService({ ...deps, now: () => now }, { intervalMs: 30_000, random: () => 0.5 });
    await service.round();
    expect(bindings.get(b.id)!.lastError).toMatch(/^The hub couldn't be reached: .*grant_authority_unavailable/);
    expect(service.snapshot().bindings[0]).toMatchObject({ backoffMs: 60_000 });
    expect(service.snapshot().bindings[0]!.lastPass!.settingUp).toBeUndefined();
  });

  it("a local item whose record is gone reads unknown on the hub and is never run again", async () => {
    const b = bind();
    hub.add("hub-7");
    await pass(b.id);
    const [local] = runs("hub-7");
    db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(local!.qitemId);
    expect(await pass(b.id)).toMatchObject({ unknown: 1 });
    expect(hub.items.get("hub-7")!.notes.at(-1)).toBe("This item's local record is gone, so whether it ran is unknown. It won't be run again.");
    expect(hub.items.get("hub-7")!.state).toBe("in-progress");
    await pass(b.id);
    expect(runs("hub-7")).toHaveLength(0);
    expect(db.prepare("SELECT outcome FROM network_receipts WHERE hub_qitem_id = 'hub-7'").get()).toEqual({ outcome: "unknown" });
  });

  it("a seat with no session leaves its hub items pending and says why; once it has one, work goes to its current address", async () => {
    const b = bind();
    hub.add("hub-8");
    db.prepare("DELETE FROM sessions WHERE node_id = ?").run(b.nodeId);
    expect(await pass(b.id)).toMatchObject({ taken: 0, error: "no_session" });
    expect(hub.items.get("hub-8")).toMatchObject({ state: "pending", notes: [] });
    expect(runs("hub-8")).toHaveLength(0);
    expect(bindings.get(b.id)).toMatchObject({ state: "active", lastError: "dev-impl@lab has no session here, so its hub items stay pending until it has one." });
    // The seat comes back under another address; the binding follows its node.
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s2', ?, 'impl-v2@lab', 'running')").run(b.nodeId);
    const taken = await pass(b.id);
    expect(taken).toMatchObject({ taken: 1 });
    expect(taken.error).toBeUndefined();
    expect(runs("hub-8")).toEqual([expect.objectContaining({ destinationSession: "impl-v2@lab" })]);
    expect(bindings.get(b.id)!.lastError).toBeNull();
  });

  it("a revoke whose credential can't be removed still ends the binding, records why, and the next start sweeps it", async () => {
    const { chmodSync } = await import("node:fs");
    const b = bind();
    hub.revoked = true;
    const secrets = join(home, "network-secrets", b.id);
    chmodSync(secrets, 0o500);
    try {
      expect(await pass(b.id)).toMatchObject({ error: "revoked" });
      expect(bindings.get(b.id)!.state).toBe("revoked");
      expect(bindings.get(b.id)!.lastError).toContain(`Run \`rig network disconnect ${b.id}\` again to retry.`);
      expect(existsSync(networkCredentialFile(home, b.id))).toBe(true);
    } finally {
      chmodSync(secrets, 0o700);
    }
    const lines: string[] = [];
    const service = new NetworkConnectorService({ ...deps, log: (line) => lines.push(line) }, { intervalMs: 1000 });
    service.start();
    await service.stop();
    expect(existsSync(networkCredentialFile(home, b.id))).toBe(false);
    expect(lines).toEqual([`network connector: removed the credentials of ended bindings ${b.id}`]);
  });

  it("a plain-http binding with its recorded choice is used pass after pass, and one without a choice sends no token", async () => {
    const b = bindings.create({ session: "dev-impl@lab", hubUrl: "http://192.0.2.7:7433/mcp", hubSeat: PARTICIPANT, token: "tok-1", allowHttp: true });
    hub.add("hub-9");
    expect((await pass(b.id)).error).toBeUndefined();
    expect((await pass(b.id)).error).toBeUndefined();
    expect(hub.tokens).toEqual(["tok-1", "tok-1"]);
    expect(runs("hub-9")).toHaveLength(1);

    db.prepare("UPDATE network_bindings SET allow_http = 0 WHERE id = ?").run(b.id);
    expect(await pass(b.id)).toMatchObject({ error: "http_not_allowed" });
    expect(hub.tokens).toHaveLength(2);
    expect(bindings.get(b.id)!.lastError).toContain("--allow-http");
  });

  it("a hub that redirects to another origin gets no token there, and the error names where it pointed", async () => {
    const { createServer } = await import("node:http");
    const listen = (handler: Parameters<typeof createServer>[1]) => new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
      const server = createServer(handler).listen(0, "127.0.0.1", () => {
        const port = (server.address() as { port: number }).port;
        resolve({ url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise((done) => server.close(() => done())) });
      });
    });
    const elsewhere: Array<string | undefined> = [];
    const other = await listen((req, res) => { elsewhere.push(req.headers.authorization); res.writeHead(500).end(); });
    const asked: Array<string | undefined> = [];
    const hubServer = await listen((req, res) => { asked.push(req.headers.authorization); res.writeHead(307, { Location: other.url }).end(); });
    try {
      const b = bindings.create({ session: "dev-impl@lab", hubUrl: hubServer.url, hubSeat: PARTICIPANT, token: "tok-redirect", allowHttp: true });
      const result = await runNetworkBindingPass({ db, queueRepo: repo, bindings, home }, bindings.get(b.id)!);
      expect(result.error).toBe("unavailable");
      expect(asked[0]).toBe("Bearer tok-redirect");
      expect(elsewhere).toEqual([]);
      expect(bindings.get(b.id)!.lastError).toContain("redirected the connection somewhere else");
      expect(bindings.get(b.id)!.lastError).toContain(other.url);
      expect(bindings.get(b.id)!.state).toBe("active");
    } finally {
      await hubServer.close();
      await other.close();
    }
  });

  it("a local handoff's result comes back from its successor; failed and denied closes come back as themselves; no successor reads unknown", async () => {
    const b = bind();
    for (const id of ["hub-h1", "hub-h2", "hub-h3", "hub-h4"]) hub.add(id);
    await pass(b.id);
    const local = (id: string) => runs(id)[0]!;
    repo.claim({ qitemId: local("hub-h1").qitemId, destinationSession: "dev-impl@lab" });
    const { created } = await repo.handoff({ qitemId: local("hub-h1").qitemId, fromSession: "dev-impl@lab", toSession: "review@lab", nudge: false });
    repo.claim({ qitemId: created.qitemId, destinationSession: "review@lab" });
    await repo.update({ qitemId: created.qitemId, actorSession: "review@lab", state: "done", closureReason: "no-follow-on", resolution: "Reviewed: fine." });
    await repo.update({ qitemId: local("hub-h2").qitemId, actorSession: "dev-impl@lab", state: "failed", transitionNote: "The build broke." });
    // The queue's own refusal form: done with closure reason denied.
    await repo.update({ qitemId: local("hub-h3").qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "denied", resolution: "Not mine to do." });
    // Handed on with no successor here, as a handoff to another host leaves it.
    db.prepare("UPDATE queue_items SET state = 'handed-off' WHERE qitem_id = ?").run(local("hub-h4").qitemId);

    expect(await pass(b.id)).toMatchObject({ resultsSent: 3, unknown: 1 });
    expect(hub.items.get("hub-h1")).toMatchObject({ state: "done", closureReason: "no-follow-on", resolution: "Reviewed: fine." });
    expect(hub.items.get("hub-h2")).toMatchObject({ state: "failed", closureReason: null, resolution: "The build broke." });
    expect(hub.items.get("hub-h3")).toMatchObject({ state: "done", closureReason: "denied", resolution: "Not mine to do." });
    expect(hub.items.get("hub-h4")).toMatchObject({ state: "in-progress" });
    expect(hub.items.get("hub-h4")!.notes.at(-1)).toBe("This item was handed off here without one successor, so its outcome is unknown. It won't be run again.");
  });

  it("a disconnect while a hub answer is pending starts no local work, and work already queued stays", async () => {
    const b = bind();
    hub.add("hub-d1");
    await pass(b.id);
    hub.add("hub-d2");
    hub.duringShow = (id) => { if (id === "hub-d2") bindings.disconnect(b.id); };
    await pass(b.id);
    expect(runs("hub-d2")).toHaveLength(0);
    expect(runs("hub-d1")).toHaveLength(1);
    expect(hub.items.get("hub-d2")).toMatchObject({ state: "in-progress", notes: [] });
  });

  it("disconnecting and connecting the same seat, hub and participant again keeps one local item per hub item, unknown included", async () => {
    const first = bind();
    for (const id of ["r-queued", "r-picked", "r-done", "r-gone"]) hub.add(id);
    await pass(first.id);
    const local = (id: string) => runs(id)[0]!;
    repo.claim({ qitemId: local("r-picked").qitemId, destinationSession: "dev-impl@lab" });
    repo.claim({ qitemId: local("r-done").qitemId, destinationSession: "dev-impl@lab" });
    await repo.update({ qitemId: local("r-done").qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Finished before the reconnect." });
    const gone = local("r-gone").qitemId;
    db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(gone);
    bindings.disconnect(first.id);

    const second = bind();
    expect(second.id).not.toBe(first.id);
    // r-picked's pickup goes out; r-done finished before the reconnect, so its result goes with no late pickup note, and
    // its close says when it was picked up, so the earlier "Not picked up yet" isn't its last word.
    expect(await pass(second.id)).toMatchObject({ taken: 0, pickupsSent: 1, resultsSent: 1, unknown: 1 });
    for (const id of ["r-queued", "r-picked", "r-done"]) expect(runs(id)).toHaveLength(1);
    expect(runs("r-gone")).toHaveLength(0);
    expect(hub.items.get("r-picked")!.notes.at(-1)).toMatch(/^Picked up by the local seat at /);
    expect(hub.items.get("r-done")).toMatchObject({ state: "done", resolution: "Finished before the reconnect.",
      notes: ["Queued for the connected local seat. Not picked up yet.", `Closed on the connected OpenRig. It was picked up at ${repo.getById(local("r-done").qitemId)!.claimedAt}.`] });
    expect(hub.items.get("r-gone")!.notes.at(-1)).toBe("This item's local record is gone, so whether it ran is unknown. It won't be run again.");
    expect(db.prepare("SELECT DISTINCT binding_id FROM network_receipts").all()).toEqual([{ binding_id: second.id }]);
    await pass(second.id);
    expect(runs("r-gone")).toHaveLength(0);
    expect(hub.items.get("r-gone")!.notes.filter((n) => n.includes("is unknown"))).toHaveLength(1);
  });

  it("a stage note that fails is sent on the next pass, and an unknown outcome is marked sent only once its note lands", async () => {
    const b = bind();
    hub.add("hub-n1");
    hub.failNote.add("hub-n1");
    expect(await pass(b.id)).toMatchObject({ taken: 1, error: "unavailable" });
    expect(hub.items.get("hub-n1")!.notes).toEqual([]);
    await pass(b.id);
    expect(hub.items.get("hub-n1")!.notes).toEqual(["Queued for the connected local seat. Not picked up yet."]);

    // An id used before and erased: the queue refuses it, so whether it ran is unknown.
    hub.add("hub-n2");
    vi.spyOn(repo, "create").mockRejectedValueOnce(new QueueRepositoryError("qitem_erased", "erased"));
    hub.failNote.add("hub-n2");
    expect(await pass(b.id)).toMatchObject({ error: "unavailable" });
    const receipt = () => db.prepare("SELECT outcome, settled_at FROM network_receipts WHERE hub_qitem_id = 'hub-n2'").get() as { outcome: string; settled_at: string | null };
    expect(receipt()).toMatchObject({ outcome: "unknown", settled_at: null });
    await pass(b.id);
    expect(hub.items.get("hub-n2")!.notes).toEqual([expect.stringMatching(/is gone, so whether it ran is unknown\. It won't be run again\.$/)]);
    expect(receipt().settled_at).not.toBeNull();
    expect(runs("hub-n2")).toHaveLength(0);
  });

  it("a hub item someone else closed first isn't taken as our result: the receipt says so and the local result stays", async () => {
    const b = bind();
    hub.add("hub-c1");
    await pass(b.id);
    const [local] = runs("hub-c1");
    Object.assign(hub.items.get("hub-c1")!, { state: "done", closureReason: "canceled", resolution: "Not needed any more." });
    await repo.update({ qitemId: local!.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Here it is." });
    const closes = hub.closes;
    expect(await pass(b.id)).toMatchObject({ resultsSent: 0 });
    // Checked before the close, so nothing is written over theirs.
    expect(hub.closes).toBe(closes);
    expect(hub.items.get("hub-c1")).toMatchObject({ state: "done", closureReason: "canceled", resolution: "Not needed any more." });
    expect(db.prepare("SELECT outcome, settled_at IS NOT NULL AS settled, last_error FROM network_receipts WHERE hub_qitem_id = 'hub-c1'").get()).toEqual({
      outcome: "closed_on_hub", settled: 1,
      last_error: `The hub item was closed elsewhere (done, canceled) before this result reached it. The result stays on ${local!.qitemId}.`,
    });
    expect(repo.getById(local!.qitemId)!.resolution).toBe("Here it is.");
  });

  it("closed-elsewhere conflicts are listed by when they settled, and ones that settled in the same millisecond by local item", () => {
    const add = db.prepare(`INSERT INTO network_receipts (local_qitem_id, binding_id, hub_qitem_id, created_at, settled_at, outcome)
      VALUES (?, 'netb-order', ?, '2026-11-11T19:00:00.000Z', ?, 'closed_on_hub')`);
    // The latest has the first id, and the two that tie were recorded, and name hub items, out of local-item order.
    add.run("qitem-net-a", "hub-1", "2026-11-11T19:00:00.001Z");
    add.run("qitem-net-c", "hub-2", "2026-11-11T19:00:00.000Z");
    add.run("qitem-net-b", "hub-3", "2026-11-11T19:00:00.000Z");
    expect(networkClosedElsewhere(db, "netb-order").map((c) => c.localItem)).toEqual(["qitem-net-b", "qitem-net-c", "qitem-net-a"]);
  });

  it("a hub item already failed elsewhere gets no write and isn't our result, and a close that loses a race is read back as closed elsewhere", async () => {
    const b = bind();
    hub.add("hub-f1");
    hub.add("hub-f2");
    await pass(b.id);
    const [f1] = runs("hub-f1");
    const [f2] = runs("hub-f2");
    Object.assign(hub.items.get("hub-f1")!, { state: "failed", closureReason: null, resolution: "Their failure." });
    hub.raceClose.set("hub-f2", { state: "done", closureReason: "no-follow-on", resolution: "Someone else's answer." });
    for (const item of [f1!, f2!]) {
      await repo.update({ qitemId: item.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Ours." });
    }
    const closes = hub.closes;
    expect(await pass(b.id)).toMatchObject({ resultsSent: 0 });
    expect(hub.closes).toBe(closes + 1);
    expect(hub.items.get("hub-f1")).toMatchObject({ state: "failed", resolution: "Their failure." });
    expect(hub.items.get("hub-f2")).toMatchObject({ state: "done", resolution: "Someone else's answer." });
    const outcomes = db.prepare("SELECT hub_qitem_id, outcome FROM network_receipts WHERE hub_qitem_id IN ('hub-f1', 'hub-f2') ORDER BY hub_qitem_id").all();
    expect(outcomes).toEqual([{ hub_qitem_id: "hub-f1", outcome: "closed_on_hub" }, { hub_qitem_id: "hub-f2", outcome: "closed_on_hub" }]);

    // The person sees both conflicts on the binding.
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("rigRepo" as never, new RigRepository(db) as never); await next(); });
    app.route("/api/network", networkRoutes({ home }));
    // A later pass's ordinary contact doesn't clear it, and it's read from the receipts, so a restart keeps it.
    expect((await pass(b.id)).error).toBeUndefined();
    const listed = await (await app.request("/api/network/bindings")).json() as { bindings: Array<{ id: string; closedElsewhere: unknown[] }> };
    // Listed in the order they settled, which can fall in one millisecond or two, so compared by local item.
    const byLocal = (x: { localItem: string }, y: { localItem: string }) => x.localItem.localeCompare(y.localItem);
    expect([...listed.bindings.find((x) => x.id === b.id)!.closedElsewhere as Array<{ localItem: string }>].sort(byLocal)).toEqual([
      { hubItem: "hub-f1", localItem: f1!.qitemId, note: `The hub item was closed elsewhere (failed) before this result reached it. The result stays on ${f1!.qitemId}.` },
      { hubItem: "hub-f2", localItem: f2!.qitemId, note: `The hub item was closed elsewhere (done, no-follow-on) before this result reached it. The result stays on ${f2!.qitemId}.` },
    ].sort(byLocal));
  });

  it("a close without a resolution sends only the closer's own closing note, never another note on the item", async () => {
    const b = bind();
    hub.add("hub-w1");
    hub.add("hub-w2");
    await pass(b.id);
    const [w1] = runs("hub-w1");
    const [w2] = runs("hub-w2");
    db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session) VALUES (?, ?, 'pending', ?, 'daemon@kernel')")
      .run(w1!.qitemId, new Date().toISOString(), "Stuck sweep: dev-impl@lab idle 17 min, recovery qitem-recovery-x.");
    await repo.update({ qitemId: w1!.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on" });
    await repo.update({ qitemId: w2!.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", transitionNote: "Done; the notes are in the item." });
    // Notes after a close repeat its state: the closer's own later note isn't the result, and a later OpenRig note
    // doesn't hide the closer's note on the close.
    await repo.update({ qitemId: w1!.qitemId, actorSession: "dev-impl@lab", transitionNote: "Also: I left a scratch file in /tmp." });
    db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session) VALUES (?, ?, 'done', ?, 'daemon@kernel')")
      .run(w2!.qitemId, new Date().toISOString(), "Delivery receipt: wake confirmed for dev-impl@lab.");
    await pass(b.id);
    expect(hub.items.get("hub-w1")!.resolution).toBe("Closed without a stated result.");
    expect(hub.items.get("hub-w2")!.resolution).toBe("Done; the notes are in the item.");
  });

  it("a handoff-and-complete close sends the closer's own note, never the note OpenRig writes when it gives none", async () => {
    const b = bind();
    hub.add("hub-c1");
    hub.add("hub-c2");
    await pass(b.id);
    const [c1] = runs("hub-c1");
    const [c2] = runs("hub-c2");
    // With no note of the closer's, the queue writes "handoff-and-complete to review@lab", which names a local seat.
    await repo.handoffAndComplete({ qitemId: c1!.qitemId, fromSession: "dev-impl@lab", toSession: "review@lab", nudge: false });
    await repo.handoffAndComplete({ qitemId: c2!.qitemId, fromSession: "dev-impl@lab", toSession: "review@lab", nudge: false,
      transitionNote: "Done here; the review is a separate step." });
    await pass(b.id);
    expect(hub.items.get("hub-c1")!.resolution).toBe("Closed without a stated result.");
    expect(hub.items.get("hub-c2")!.resolution).toBe("Done here; the review is a separate step.");
  });

  it("a cross-host handoff-and-complete close sends the closer's own note, never the cross-host note the queue writes", async () => {
    const b = bind();
    for (const id of ["hub-x1", "hub-x2", "hub-x3"]) hub.add(id);
    await pass(b.id);
    const local = (id: string) => runs(id)[0]!;
    // Forwarded to another host and completed here: with no note of the closer's, the queue writes
    // "cross-host handoff to review@lab", and adds what it overrode when a claim was made while the handoff was forwarded.
    repo.closeCrossHostHandoffSource({ qitemId: local("hub-x1").qitemId, fromSession: "dev-impl@lab", toSession: "review@lab",
      closureTarget: "qitem-remote-1@vps-b", terminalState: "done" });
    repo.closeCrossHostHandoffSource({ qitemId: local("hub-x2").qitemId, fromSession: "dev-impl@lab", toSession: "review@lab",
      closureTarget: "qitem-remote-2@vps-b", terminalState: "done", transitionNote: "Done here; the review runs on the other host." });
    repo.claim({ qitemId: local("hub-x3").qitemId, destinationSession: "dev-impl@lab" });
    repo.closeCrossHostHandoffSource({ qitemId: local("hub-x3").qitemId, fromSession: "dev-impl@lab", toSession: "review@lab",
      closureTarget: "qitem-remote-3@vps-b", terminalState: "done", claimedAtBeforeForward: null });
    expect(repo.closingTransition(local("hub-x3").qitemId, "done")?.transitionNote).toMatch(/^cross-host handoff to review@lab \(this overrode /);
    await pass(b.id);
    expect.soft(hub.items.get("hub-x1")!.resolution, "hub-x1").toBe("Closed without a stated result.");
    expect.soft(hub.items.get("hub-x2")!.resolution, "hub-x2").toBe("Done here; the review runs on the other host.");
    expect.soft(hub.items.get("hub-x3")!.resolution, "hub-x3").toBe("Closed without a stated result.");
  });

  it("a failure here is recorded as local, not as the hub's", async () => {
    const b = bind();
    hub.add("hub-l1");
    vi.spyOn(repo, "create").mockRejectedValueOnce(new Error("disk I/O error"));
    expect(await pass(b.id)).toMatchObject({ error: "local" });
    expect(bindings.get(b.id)!.lastError).toBe("A local error stopped this pass: disk I/O error");
  });

  it("reporting looks at a bounded batch per pass and rotates it, so a later item isn't hidden behind older open ones", async () => {
    const b = bind();
    for (const id of ["hub-q1", "hub-q2", "hub-q3"]) hub.add(id);
    let tick = Date.parse("2026-11-11T19:00:00.000Z");
    const limited = { ...deps, reportLimit: 1, now: () => new Date(tick += 1000) };
    await runNetworkBindingPass(limited, bindings.get(b.id)!);
    // q1 and q2 stay unclaimed and open; q3 is picked up.
    repo.claim({ qitemId: runs("hub-q3")[0]!.qitemId, destinationSession: "dev-impl@lab" });
    for (let i = 0; i < 3; i++) await runNetworkBindingPass(limited, bindings.get(b.id)!);
    expect(hub.items.get("hub-q3")!.notes.at(-1)).toMatch(/^Picked up by the local seat at /);
  });

  /** Close every local item still open here, as a seat that finished them would. */
  const finishAll = async (resolution = "Done.") => {
    for (const local of repo.list({ limit: 2000 }).filter((i) => i.state === "pending")) {
      repo.claim({ qitemId: local.qitemId, destinationSession: "dev-impl@lab" });
      await repo.update({ qitemId: local.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution });
    }
  };
  const hubStates = () => [...hub.items.values()].reduce<Record<string, number>>((counts, i) => ({ ...counts, [i.state]: (counts[i.state] ?? 0) + 1 }), {});

  it("under a sustained backlog, each pass reports on the hub everything that finished here since the last one", async () => {
    const b = bind();
    let next = 0;
    const refill = () => { for (let i = 0; i < 200; i++) hub.add(`hub-b${next++}`); };
    refill();
    expect(await pass(b.id)).toMatchObject({ taken: 200 });
    for (let round = 0; round < 3; round++) {
      await finishAll();
      refill();
      // A full page set is taken, and every result that finished since the last pass reaches the hub in this one.
      expect(await pass(b.id)).toMatchObject({ taken: 200, resultsSent: 200 });
    }
    // What the hub shows in progress is only what this seat hasn't finished: the last pass's new items, each queued.
    expect(hubStates()).toEqual({ done: 600, "in-progress": 200 });
    expect([...hub.items.values()].filter((i) => i.state === "in-progress").every((i) => i.notes[0] === "Queued for the connected local seat. Not picked up yet.")).toBe(true);
  });

  it("an item that finished here is reported before older ones still open here with nothing new to send", async () => {
    const b = bind();
    for (let i = 1; i <= 6; i++) hub.add(`hub-o${i}`);
    const limited = { ...deps, reportLimit: 3 };
    await runNetworkBindingPass(limited, bindings.get(b.id)!);
    await runNetworkBindingPass(limited, bindings.get(b.id)!);
    expect([...hub.items.values()].map((i) => i.notes.length)).toEqual([1, 1, 1, 1, 1, 1]);
    const last = runs("hub-o6")[0]!;
    repo.claim({ qitemId: last.qitemId, destinationSession: "dev-impl@lab" });
    await repo.update({ qitemId: last.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Done last, reported first." });
    expect(await runNetworkBindingPass(limited, bindings.get(b.id)!)).toMatchObject({ resultsSent: 1 });
    expect(hub.items.get("hub-o6")).toMatchObject({ state: "done", resolution: "Done last, reported first." });
  });

  it("on a slow hub, reporting stops at its share of the pass's deadline: the pass ends without an error, and the rest are reported next", async () => {
    const b = bind();
    for (let i = 0; i < 30; i++) hub.add(`hub-t${i}`);
    await pass(b.id);
    await finishAll();
    hub.duringShow = () => new Promise((resolve) => setTimeout(resolve, 20));
    const slow = { ...deps, passTimeoutMs: 1000 };
    const first = await runNetworkBindingPass(slow, bindings.get(b.id)!);
    expect(first.error).toBeUndefined();
    expect(bindings.get(b.id)!.lastError).toBeNull();
    expect(first.resultsSent).toBeGreaterThan(0);
    expect(first.resultsSent).toBeLessThan(30);
    for (let passes = 1; hubStates().done !== 30 && passes < 10; passes++) {
      expect((await runNetworkBindingPass(slow, bindings.get(b.id)!)).error).toBeUndefined();
    }
    expect(hubStates()).toEqual({ done: 30 });
  });

  it("an item that finished here before its stage notes went out gets its result alone, with no late queued or pickup note", async () => {
    const b = bind();
    hub.add("hub-late");
    // Taken with no turn to report, so its queued note hasn't gone out.
    await runNetworkBindingPass({ ...deps, reportLimit: 0 }, bindings.get(b.id)!);
    expect(hub.items.get("hub-late")!.notes).toEqual([]);
    const local = runs("hub-late")[0]!;
    repo.claim({ qitemId: local.qitemId, destinationSession: "dev-impl@lab" });
    await repo.update({ qitemId: local.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Finished before any note." });
    expect(await pass(b.id)).toMatchObject({ resultsSent: 1, pickupsSent: 0 });
    // No separate stage note; the close's own note says it was picked up, in the same call.
    const closeNote = `Closed on the connected OpenRig. It was picked up at ${repo.getById(local.qitemId)!.claimedAt}.`;
    expect(hub.items.get("hub-late")).toMatchObject({ state: "done", resolution: "Finished before any note.", notes: [closeNote] });
    // Its stages count as reported: a later pass sends nothing more.
    await pass(b.id);
    expect(hub.items.get("hub-late")!.notes).toEqual([closeNote]);
    expect(hub.closes).toBe(1);
  });

  it("an item picked up here before its queued note went out gets the pickup note, never \"Not picked up yet\"", async () => {
    const b = bind();
    hub.add("hub-picked");
    await runNetworkBindingPass({ ...deps, reportLimit: 0 }, bindings.get(b.id)!);
    repo.claim({ qitemId: runs("hub-picked")[0]!.qitemId, destinationSession: "dev-impl@lab" });
    expect(await pass(b.id)).toMatchObject({ pickupsSent: 1 });
    expect(hub.items.get("hub-picked")!.notes).toEqual([expect.stringMatching(/^Picked up by the local seat at /)]);
    await pass(b.id);
    expect(hub.items.get("hub-picked")!.notes).toHaveLength(1);
  });

  it("a long intake leaves reporting its window: what finished here reaches the hub in the same pass", async () => {
    const b = bind();
    for (let i = 0; i < 20; i++) hub.add(`hub-w${i}`);
    await pass(b.id);
    await finishAll();
    // A full backlog of new work whose every claim is slow: taking all of it would outlast the pass.
    for (let i = 0; i < 200; i++) hub.add(`hub-n${i}`);
    hub.duringClaim = () => new Promise((resolve) => setTimeout(resolve, 20));
    const slow = { ...deps, passTimeoutMs: 1000 };
    const result = await runNetworkBindingPass(slow, bindings.get(b.id)!);
    expect(result.error).toBeUndefined();
    expect(result.resultsSent).toBe(20);
    expect(result.taken).toBeGreaterThan(0);
    expect(result.taken).toBeLessThan(200);
  });

  it("items handed on to successors still open here don't hold reporting's first places; each closes first once its successor finishes", async () => {
    const b = bind();
    for (const id of ["hub-p1", "hub-p2", "hub-p3"]) hub.add(id);
    await pass(b.id);
    const local = (id: string) => runs(id)[0]!;
    for (const id of ["hub-p1", "hub-p2"]) repo.claim({ qitemId: local(id).qitemId, destinationSession: "dev-impl@lab" });
    await pass(b.id);
    const successors: string[] = [];
    for (const id of ["hub-p1", "hub-p2"]) {
      const { created } = await repo.handoff({ qitemId: local(id).qitemId, fromSession: "dev-impl@lab", toSession: "review@lab", nudge: false });
      successors.push(created.qitemId);
    }
    repo.claim({ qitemId: local("hub-p3").qitemId, destinationSession: "dev-impl@lab" });
    // Two places a pass: the two handed-on items, with nothing new to send, don't keep hub-p3's pickup out.
    const limited = { ...deps, reportLimit: 2 };
    await runNetworkBindingPass(limited, bindings.get(b.id)!);
    expect(hub.items.get("hub-p3")!.notes).toContain(`Picked up by the local seat at ${local("hub-p3").claimedAt}.`);
    repo.claim({ qitemId: successors[0]!, destinationSession: "review@lab" });
    await repo.update({ qitemId: successors[0]!, actorSession: "review@lab", state: "done", closureReason: "no-follow-on", resolution: "Reviewed: fine." });
    expect(await runNetworkBindingPass(limited, bindings.get(b.id)!)).toMatchObject({ resultsSent: 1 });
    expect(hub.items.get("hub-p1")).toMatchObject({ state: "done", resolution: "Reviewed: fine." });
  });

  it("a chain of handoffs whose last item is still open doesn't hold reporting's first places either, at any hop", async () => {
    const b = bind();
    for (const id of ["hub-q1", "hub-q2", "hub-q3"]) hub.add(id);
    await pass(b.id);
    const local = (id: string) => runs(id)[0]!;
    for (const id of ["hub-q1", "hub-q2"]) repo.claim({ qitemId: local(id).qitemId, destinationSession: "dev-impl@lab" });
    await pass(b.id);
    const lasts: string[] = [];
    for (const id of ["hub-q1", "hub-q2"]) {
      const { created } = await repo.handoff({ qitemId: local(id).qitemId, fromSession: "dev-impl@lab", toSession: "review@lab", nudge: false });
      repo.claim({ qitemId: created.qitemId, destinationSession: "review@lab" });
      const { created: last } = await repo.handoff({ qitemId: created.qitemId, fromSession: "review@lab", toSession: "qa@lab", nudge: false });
      lasts.push(last.qitemId);
    }
    repo.claim({ qitemId: local("hub-q3").qitemId, destinationSession: "dev-impl@lab" });
    const limited = { ...deps, reportLimit: 2 };
    await runNetworkBindingPass(limited, bindings.get(b.id)!);
    expect(hub.items.get("hub-q3")!.notes).toContain(`Picked up by the local seat at ${local("hub-q3").claimedAt}.`);
    repo.claim({ qitemId: lasts[0]!, destinationSession: "qa@lab" });
    await repo.update({ qitemId: lasts[0]!, actorSession: "qa@lab", state: "done", closureReason: "no-follow-on", resolution: "Checked: fine." });
    expect(await runNetworkBindingPass(limited, bindings.get(b.id)!)).toMatchObject({ resultsSent: 1 });
    expect(hub.items.get("hub-q1")).toMatchObject({ state: "done", resolution: "Checked: fine." });
  });

  it("a chain whose middle item closed done while handing on reports that result first, whatever its successor is doing", async () => {
    const b = bind();
    for (const id of ["hub-r1", "hub-r2", "hub-r3"]) hub.add(id);
    await pass(b.id);
    const local = (id: string) => runs(id)[0]!;
    repo.claim({ qitemId: local("hub-r1").qitemId, destinationSession: "dev-impl@lab" });
    await pass(b.id);
    // The review finishes with a result and hands a follow-up on in one step: it's done, and qa's item is still open.
    const { created } = await repo.handoff({ qitemId: local("hub-r1").qitemId, fromSession: "dev-impl@lab", toSession: "review@lab", nudge: false });
    repo.claim({ qitemId: created.qitemId, destinationSession: "review@lab" });
    await repo.handoffAndComplete({ qitemId: created.qitemId, fromSession: "review@lab", toSession: "qa@lab", nudge: false,
      transitionNote: "Reviewed: fine; qa checks the follow-up." });
    for (const id of ["hub-r2", "hub-r3"]) repo.claim({ qitemId: local(id).qitemId, destinationSession: "dev-impl@lab" });
    // Two places a pass, two pickups to send: the finished review's result still comes first.
    expect(await runNetworkBindingPass({ ...deps, reportLimit: 2 }, bindings.get(b.id)!)).toMatchObject({ resultsSent: 1 });
    expect(hub.items.get("hub-r1")).toMatchObject({ state: "done", resolution: "Reviewed: fine; qa checks the follow-up." });
  });

  it("an ambiguous handoff is reported unknown before older open receipts", async () => {
    const b = bind();
    hub.add("hub-open-first");
    hub.add("hub-ambiguous");
    await pass(b.id);
    const item = runs("hub-ambiguous")[0]!;
    repo.claim({ qitemId: item.qitemId, destinationSession: "dev-impl@lab" });
    await pass(b.id);
    await repo.handoff({ qitemId: item.qitemId, fromSession: "dev-impl@lab", toSession: "review@lab", nudge: false });
    repo.update({ qitemId: item.qitemId, actorSession: "dev-impl@lab", state: "in-progress", reopen: true,
      transitionNote: "Reassign the work after the first handoff" });
    await repo.handoff({ qitemId: item.qitemId, fromSession: "dev-impl@lab", toSession: "qa@lab", nudge: false });
    expect(repo.list({ handedOffFrom: item.qitemId, limit: 3 })).toHaveLength(2);
    expect(await runNetworkBindingPass({ ...deps, reportLimit: 1 }, bindings.get(b.id)!)).toMatchObject({ unknown: 1 });
    expect(hub.items.get("hub-ambiguous")!.notes.at(-1)).toContain("without one successor");
  });

  /** A finding as a Core hub's stuck sweep writes one, addressed to the participant that claimed `about`. */
  const finding = (id: string, about: string) => hub.items.set(id, { qitemId: id, sourceSession: "assistant@team", destinationSession: PARTICIPANT,
    state: "pending", summary: `Checked on ${about}: it stalled after it was picked up (4 minutes)`, resolution: null, closureReason: null, notes: [],
    body: [`STUCK SWEEP FINDING (stalled-after-claim)`, `row: ${about}`, `destination: ${PARTICIPANT} (source assistant@team, state in-progress)`, "age: 4 min",
      "last transition: Queued for the connected local seat. Not picked up yet.", "why: no meaningful queue change for 4 min; owner activity unknown (queue age does not prove idle)",
      `This is a diagnostic about ${about}, not a second assignment. Read ${about} and act on it.`].join("\n") });

  it("an unknown local outcome does not promise a result on the hub", async () => {
    const b = bind();
    hub.add("hub-gone");
    await pass(b.id);
    db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(runs("hub-gone")[0]!.qitemId);
    finding("qitem-recovery-unknown", "hub-gone");
    expect(await pass(b.id)).toMatchObject({ findingsAnswered: 1, unknown: 1 });
    const answer = hub.items.get("qitem-recovery-unknown")!.resolution;
    expect(answer).toContain("whether it ran is unknown");
    expect(answer).not.toContain("brings its result back");
  });

  it.each(["open", "closed", "revoked"] as const)("a refused finding close follows its %s readback", async (outcome) => {
    const b = bind();
    hub.add("hub-held");
    await pass(b.id);
    const id = "qitem-recovery-refused";
    finding(id, "hub-held");
    const connect: HubConnect = async (...args) => {
      const session = await hub.connect(...args);
      let closeRefused = false;
      return { ...session, show: async (target) => {
        if (target === id && closeRefused && outcome === "revoked") throw new HubError("revoked", "The grant was revoked.");
        return session.show(target);
      }, close: async (target, input) => {
        if (target === id) {
          closeRefused = true;
          if (outcome === "closed") hub.items.get(id)!.state = "done";
          throw new HubError("refused", "This grant cannot close this finding.");
        }
        return session.close(target, input);
      } };
    };
    const result = await runNetworkBindingPass({ ...deps, connect }, bindings.get(b.id)!);
    expect(result).toMatchObject({ taken: outcome === "open" ? 1 : 0, findingsAnswered: outcome === "closed" ? 1 : 0 });
    expect(runs(id)).toHaveLength(outcome === "open" ? 1 : 0);
    expect(hub.items.get(id)!.state).toBe(outcome === "closed" ? "done" : "in-progress");
    if (outcome === "revoked") expect(result.error).toBe("revoked");
  });

  it("a finding about an item someone else closed on the hub first says its result stayed here, not that it's on the hub", async () => {
    const b = bind();
    hub.add("hub-c1");
    await pass(b.id);
    hub.raceClose.set("hub-c1", { state: "done", closureReason: "no-follow-on", resolution: "Someone else's answer." });
    await repo.update({ qitemId: runs("hub-c1")[0]!.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Ours." });
    await pass(b.id);
    expect(db.prepare("SELECT outcome FROM network_receipts WHERE hub_qitem_id = 'hub-c1'").get()).toEqual({ outcome: "closed_on_hub" });
    finding("qitem-recovery-0000000000000009", "hub-c1");
    expect(await pass(b.id)).toMatchObject({ taken: 0, findingsAnswered: 1 });
    expect(hub.items.get("qitem-recovery-0000000000000009")!.resolution).toBe("alex@team holds hub-c1 through a connected OpenRig: "
      + "it has finished there, but hub-c1 was closed here before its result arrived, so the result stays with that OpenRig.");
    repo.update({ qitemId: runs("hub-c1")[0]!.qitemId, actorSession: "dev-impl@lab", state: "pending", reopen: true,
      transitionNote: "Continue working locally" });
    finding("qitem-recovery-reopened", "hub-c1");
    expect(await pass(b.id)).toMatchObject({ findingsAnswered: 1, resultsSent: 0 });
    expect(hub.items.get("qitem-recovery-reopened")!.resolution).not.toContain("it has finished there");
    expect(hub.items.get("qitem-recovery-reopened")!.resolution).toContain("it's open there again, but hub-c1 was closed here before its earlier result arrived");
  });

  it("a hub's stuck-sweep finding about an item this seat holds is answered on the hub from the local item, and never taken as work", async () => {
    const b = bind();
    hub.add("hub-f1");
    await pass(b.id);
    finding("qitem-recovery-0000000000000001", "hub-f1");
    expect(await pass(b.id)).toMatchObject({ taken: 0, findingsAnswered: 1 });
    expect(runs("qitem-recovery-0000000000000001")).toHaveLength(0);
    expect(repo.list({ limit: 50 })).toHaveLength(1);
    expect(hub.items.get("qitem-recovery-0000000000000001")).toMatchObject({ state: "done", closureReason: "no-follow-on",
      resolution: "alex@team holds hub-f1 through a connected OpenRig: it's queued for the seat there and not picked up yet. That OpenRig follows it and brings its result back to hub-f1." });

    // Picked up here: the next finding says so.
    repo.claim({ qitemId: runs("hub-f1")[0]!.qitemId, destinationSession: "dev-impl@lab" });
    finding("qitem-recovery-0000000000000002", "hub-f1");
    expect(await pass(b.id)).toMatchObject({ taken: 0, findingsAnswered: 1 });
    expect(hub.items.get("qitem-recovery-0000000000000002")!.resolution)
      .toMatch(/^alex@team holds hub-f1 through a connected OpenRig: the seat picked it up at \S+, and it's still open there\. /);

    // Finished here: before its result is reported, and after.
    await repo.update({ qitemId: runs("hub-f1")[0]!.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Looks good." });
    finding("qitem-recovery-0000000000000004", "hub-f1");
    await runNetworkBindingPass({ ...deps, reportLimit: 0 }, bindings.get(b.id)!);
    expect(hub.items.get("qitem-recovery-0000000000000004")!.resolution).toContain("it has finished there, and its result comes back to hub-f1 next.");
    await pass(b.id);
    expect(hub.items.get("hub-f1")).toMatchObject({ state: "done", resolution: "Looks good." });
    finding("qitem-recovery-0000000000000005", "hub-f1");
    await pass(b.id);
    expect(hub.items.get("qitem-recovery-0000000000000005")!.resolution).toContain("it has finished there, and its result is on hub-f1.");

    // A finding about an item this seat doesn't hold is taken as work, as before.
    finding("qitem-recovery-0000000000000003", "hub-elsewhere");
    expect(await pass(b.id)).toMatchObject({ taken: 1, findingsAnswered: 0 });
    expect(runs("qitem-recovery-0000000000000003")).toHaveLength(1);
  });

  it("a pass whose hub stalls is closed at its deadline before any late local work, and the next binding still gets its turn", async () => {
    const node = new RigRepository(db).addNode(new RigRepository(db).listRigs()[0]!.id, "review", { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s9', ?, 'dev-review@lab', 'running')").run(node.id);
    const slow = bind();
    hub.add("hub-s1");
    hub.stallShow.add("hub-s1");
    const other = new FakeHub();
    other.add("hub-o1");
    const fast = bindings.create({ session: "dev-review@lab", hubUrl: "https://other-hub.example/mcp", hubSeat: PARTICIPANT, token: "tok-2" });
    const connect: HubConnect = (url, token, signal) => (url === "https://other-hub.example/mcp" ? other : hub).connect(url, token, signal);
    const service = new NetworkConnectorService({ ...deps, connect, passTimeoutMs: 200 }, { intervalMs: 1000 });
    await service.round();
    expect(bindings.get(slow.id)!.lastError).toBe("This pass took longer than 200 ms, so its connection to the hub was closed. The next pass tries again.");
    expect(runs("hub-s1")).toHaveLength(0);
    // The other binding's pass ran in the same round and took its item.
    expect(runs("hub-o1")).toEqual([expect.objectContaining({ destinationSession: "dev-review@lab" })]);
    expect(bindings.get(fast.id)!.lastError).toBeNull();
  });

  it("an initialize the hub answers but a stalled initialized notification is closed at the deadline, and stop doesn't wait for a pass", async () => {
    const { createServer } = await import("node:http");
    const waiting: Array<() => void> = [];
    const held: Array<import("node:http").ServerResponse> = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const message = raw ? JSON.parse(raw) as { id?: number; method?: string; params?: { protocolVersion?: string } } : {};
        if (message.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id,
            result: { protocolVersion: message.params?.protocolVersion, capabilities: {}, serverInfo: { name: "stalling hub", version: "1" } } }));
        } else {
          held.push(res); // notifications/initialized: never answered
          waiting.shift()?.();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
    try {
      const b = bindings.create({ session: "dev-impl@lab", hubUrl: url, hubSeat: PARTICIPANT, token: "tok-stall", allowHttp: true });
      const real = { ...deps, connect: connectMcpHub };
      expect(await runNetworkBindingPass({ ...real, passTimeoutMs: 300 }, bindings.get(b.id)!)).toMatchObject({ error: "unavailable" });
      expect(bindings.get(b.id)!.lastError).toBe("This pass took longer than 300 ms, so its connection to the hub was closed. The next pass tries again.");

      const service = new NetworkConnectorService({ ...real, passTimeoutMs: 60_000 }, { intervalMs: 1000 });
      const stalled = new Promise<void>((resolve) => waiting.push(resolve));
      service.start();
      await stalled;
      const asked = Date.now();
      await service.stop();
      expect(Date.now() - asked).toBeLessThan(5_000);
      expect(bindings.get(b.id)!.lastError).toBe("The connector stopped during this pass and closed its connection to the hub.");
    } finally {
      for (const res of held) res.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("with no active binding, a round reaches no hub", async () => {
    const service = new NetworkConnectorService(deps, { intervalMs: 1000 });
    await service.round();
    expect(hub.tokens).toEqual([]);
  });


  describe("network requester display and hub-id lookup", () => {
    const app = () => {
      const server = new Hono();
      server.use("*", async (c, next) => {
        c.set("queueRepo" as never, repo as never);
        c.set("eventBus" as never, new EventBus(db) as never);
        await next();
      });
      server.route("/api/queue", queueRoutes());
      return server;
    };

    it("shows the actual requester beside preserved daemon provenance, including the frozen pane wake", async () => {
      repo.attachOutbox(new OutboxHandler(db));
      const b = bind();
      hub.add("hub-display", "Please check the notes");
      hub.items.get("hub-display")!.sourceSession = "reviewer@network-team";
      await pass(b.id);
      const local = runs("hub-display")[0];
      expect(local).toMatchObject({ sourceSession: OPENRIG_SENDER, networkRequester: "reviewer@network-team" });
      const list = await app().request("/api/queue/list?compact=1");
      expect(await list.json()).toEqual(expect.arrayContaining([expect.objectContaining({
        qitemId: local.qitemId, sourceSession: OPENRIG_SENDER, networkRequester: "reviewer@network-team",
      })]));
      const stored = db.prepare("SELECT body FROM outbox_entries WHERE audit_pointer=?").get(local.qitemId) as { body: string };
      expect(stored.body.split("\n---\n")[0]).toContain("From: daemon@kernel");
      expect(stored.body.split("\n---\n")[0]).toContain("Requester: reviewer@network-team (via network hub)");
    });

    it("r1 non-string stored tags keep full and compact queue reads usable", async () => {
      await repo.create({ qitemId: "qitem-tag-values", sourceSession: OPENRIG_SENDER,
        destinationSession: "dev-impl@lab", body: "Read the requester", nudge: false,
        tags: [123, null, { old: true }, "network-requester:alex@team"] as unknown as string[] });
      expect(repo.getById("qitem-tag-values")).toMatchObject({ networkRequester: "alex@team" });
      const response = await app().request("/api/queue/list?compact=1");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expect.arrayContaining([
        expect.objectContaining({ qitemId: "qitem-tag-values", networkRequester: "alex@team" }),
      ]));
    });

    it("hub-id show finds inbound and outbound items, while exact local ids win", async () => {
      const b = bind();
      hub.add("hub-alias", "Check this");
      await pass(b.id);
      const imported = runs("hub-alias")[0];
      const server = app();
      const found = await server.request("/api/queue/hub-alias");
      expect(found.status).toBe(200);
      expect(await found.json()).toMatchObject({ qitemId: imported.qitemId, hubQitemId: "hub-alias" });
      const sent = await originateNetworkRequest(deps, b, { peer: PEER, requestId: "qitem-out-alias", body: "Check the reply" });
      const outgoing = await server.request("/api/queue/" + sent.hubQitemId);
      expect(await outgoing.json()).toMatchObject({ qitemId: "qitem-out-alias", hubQitemId: sent.hubQitemId });
      await repo.create({ qitemId: "hub-alias", sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "Unrelated local work", nudge: false });
      expect(await (await server.request("/api/queue/hub-alias")).json()).toMatchObject({ qitemId: "hub-alias", body: "Unrelated local work" });
      // Aliases are a read/show convenience, never permission to update some other id.
      expect(repo.getById("hub-alias")?.body).toBe("Unrelated local work");
    });

    it("an ambiguous hub id lists the candidates instead of selecting a match", async () => {
      for (const id of ["qitem-one", "qitem-two", "qitem-three"]) await repo.create({ qitemId: id, sourceSession: OPENRIG_SENDER,
        destinationSession: "dev-impl@lab", body: id, tags: ["network-hub-item:hub-shared"], nudge: false });
      const response = await app().request("/api/queue/hub-shared");
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "network_hub_item_ambiguous",
        localQitemIds: expect.arrayContaining(["qitem-one", "qitem-two", "qitem-three"]) });
    });
  });

  describe("a question's options for a person", () => {
    const SHIP = [{ id: "ship", question: "Ship the draft?", options: [{ id: "yes", label: "Yes", recommended: true }, { id: "no", label: "No" }] }];
    // The options in words after the request's own, on every hub.
    const IN_WORDS = "\n\nOptions:\nShip the draft?\n- Yes (recommended)\n- No";
    const CHECK = "needs-you:check-week1";
    const PERSON = "pat-person@team";
    const ask = (binding: ReturnType<typeof bind>, extra: Record<string, unknown> = {}) =>
      originateNetworkRequest(deps, binding, { peer: CHECK, requestId: "check-q", body: "Ship the draft? Yes or no.", humanQuestions: SHIP, ...extra });
    const notes = (id: string) => repo.listTransitions(id).map((t) => t.transitionNote ?? "");
    beforeEach(() => { hub.seats.add(CHECK); });

    it("go to the hub with a check's question when this connection's tool list offers them, and stay with the local request", async () => {
      hub.humanQuestions = true;
      const binding = bind();
      const sent = await ask(binding);
      expect(sent.state).toBe("sent");
      expect(sent.message).not.toContain("comes back in words");
      expect(hub.createInputs.at(-1)).toMatchObject({ destination: CHECK, body: `Ship the draft? Yes or no.${IN_WORDS}`, humanQuestions: SHIP });
      expect(hub.items.get(sent.hubQitemId)!.humanQuestions).toEqual(SHIP);
      expect(repo.getById("check-q")!.body).toContain(`Options for the person to click (humanQuestions): ${JSON.stringify(SHIP)}`);
      // The same request again is the same one; other options under the same id are another request.
      expect((await ask(binding)).message).toContain("was already sent");
      await expect(ask(binding, { humanQuestions: [{ ...SHIP[0], question: "Ship it now?" }] })).rejects.toMatchObject({ code: "request_id_reused" });
      expect(hub.creates).toBe(1);
    });

    it("ride a requester question on a check's work, the route the hub turns into a question to the person", async () => {
      hub.requesterQuestions = true; hub.humanQuestions = true;
      const binding = bind();
      hub.add("hub-check", "Weekly check: ask your person if anything needs them.");
      hub.items.get("hub-check")!.sourceSession = PEER;
      await runNetworkBindingPass(deps, bindings.get(binding.id)!);
      const work = runs("hub-check")[0]!;
      repo.claim({ qitemId: work.qitemId, destinationSession: work.destinationSession });
      const sent = await originateNetworkRequest(deps, bindings.get(binding.id)!, { requesterOf: work.qitemId, requestId: "check-ask", body: "Ship the draft?", humanQuestions: SHIP });
      expect(sent.state).toBe("sent");
      expect(hub.createInputs.at(-1)).toMatchObject({ requesterOf: "hub-check", humanQuestions: SHIP });
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "check-ask" });
    });

    it("bring the person's choice back: words in the resolution, the chosen ids in the note, answered by the person", async () => {
      hub.humanQuestions = true;
      const binding = bind();
      const sent = await ask(binding);
      // The hub routes a check's question to the person's own seat, and their click closes it with both forms of the answer.
      Object.assign(hub.items.get(sent.hubQitemId)!, { destinationSession: PERSON, state: "done", closureReason: "no-follow-on",
        resolution: "Ship the draft?: Yes", humanAnswers: { ship: "yes" } });
      await pass(binding.id);
      expect(repo.getById("check-q")).toMatchObject({ state: "done", closureReason: "no-follow-on", resolution: "Ship the draft?: Yes" });
      expect(notes("check-q").at(-1)).toBe(`Answered by ${PERSON} via network hub https://hub.example/mcp (hub item ${sent.hubQitemId}); options chosen (humanAnswers): {"ship":"yes"}.`);
    });

    it("an older hub that doesn't offer them gets the question as words, and the request says so", async () => {
      const binding = bind();
      const sent = await ask(binding);
      expect(sent.state).toBe("sent");
      expect(hub.createInputs.at(-1)).not.toHaveProperty("humanQuestions");
      expect(hub.items.get(sent.hubQitemId)!.body).toBe(`Ship the draft? Yes or no.${IN_WORDS}`);
      const said = "This hub doesn't offer options to click, so the options went in the request's words; the answer comes back in words.";
      expect(sent.message).toContain(said);
      expect(notes("check-q")).toContain(said);
    });

    it("a hub that offers them but drops them unread is said truthfully too", async () => {
      hub.humanQuestions = true; hub.dropQuestions = true;
      const sent = await ask(bind());
      expect(hub.createInputs.at(-1)).toMatchObject({ humanQuestions: SHIP });
      expect(sent.message).toContain("The hub didn't keep the options to click; they're in the request's words, and the answer comes back in words.");
    });

    it("a pass sends the same options for a request the hub didn't get the first time", async () => {
      hub.humanQuestions = true;
      const binding = bind();
      hub.down = true;
      expect((await ask(binding)).state).toBe("unknown");
      hub.down = false;
      await pass(binding.id);
      const hubId = networkHubRequestId(binding, "check-q");
      expect(hub.items.get(hubId)!.humanQuestions).toEqual(SHIP);
      expect(hub.createInputs).toHaveLength(1);
    });

    it("a hub's refusal of options on another route closes the request with the hub's own words", async () => {
      hub.humanQuestions = true;
      hub.refuseCreate = (input) => "humanQuestions" in input ? new HubError("refused", "humanQuestions go with personOf: ask a person about one of your requests (personOf, and person to name who). Nothing was sent.", "bad_request") : null;
      const sent = await originateNetworkRequest(deps, bind(), { peer: PEER, requestId: "peer-q", body: "Ship it?", humanQuestions: SHIP });
      expect(sent.state).toBe("refused");
      expect(repo.getById("peer-q")).toMatchObject({ state: "failed" });
      expect(repo.getById("peer-q")!.resolution).toContain("humanQuestions go with personOf");
    });

    it("refuses options Core's own rules refuse, before anything is recorded or sent", async () => {
      await expect(ask(bind(), { humanQuestions: [{ id: "ship", question: "Ship?", options: [{ id: "yes", label: "Yes" }] }] }))
        .rejects.toMatchObject({ code: "invalid_human_questions" });
      expect(repo.getById("check-q")).toBeNull();
      expect(hub.creates).toBe(0);
    });

    describe("while a request is sent, and when its attempts overlap", () => {
      const WINDOW = [{ id: "window", question: "Which deployment window?", options: [{ id: "early", label: "Tuesday 09:00 UTC" }, { id: "late", label: "Thursday 17:00 UTC" }] }];
      const WINDOW_IN_WORDS = "Which deployment window?\n\nOptions:\nWhich deployment window?\n- Tuesday 09:00 UTC\n- Thursday 17:00 UTC";
      const askWindow = (binding: ReturnType<typeof bind>, extra: Record<string, unknown> = {}) =>
        originateNetworkRequest(deps, binding, { peer: CHECK, requestId: "window-q", body: WINDOW[0].question, humanQuestions: WINDOW, ...extra });
      /** Each connection's tool list answers `offered(n)` for options (n counts connections from 0), after `hold(n)` resolves. */
      const catalogs = (offered: (n: number) => boolean, hold: (n: number) => Promise<void> = async () => {}) => {
        const connect = deps.connect!; let connections = 0;
        deps.connect = async (...args) => {
          const session = await connect(...args); const n = connections++;
          const offers = session.offers.bind(session);
          session.offers = async (tool, property) => property === "humanQuestions" ? (await hold(n), offered(n)) : offers(tool, property);
          return session;
        };
      };
      const answer = async (binding: ReturnType<typeof bind>, hubQitemId: string) => {
        Object.assign(hub.items.get(hubQitemId)!, { destinationSession: PERSON, state: "done", closureReason: "no-follow-on",
          resolution: "Which deployment window?: Thursday 17:00 UTC", humanAnswers: { window: "late" } });
        await pass(binding.id);
        expect(repo.getById("window-q")).toMatchObject({ state: "done", resolution: "Which deployment window?: Thursday 17:00 UTC" });
        expect(notes("window-q").at(-1)).toContain(`Answered by ${PERSON}`);
      };

      it.each(["not offered", "dropped"])("the options are in the request's words when they're %s, the same bytes as when they're kept", async (mode) => {
        hub.humanQuestions = mode === "dropped"; hub.dropQuestions = mode === "dropped";
        const sent = await askWindow(bind());
        expect(hub.items.get(sent.hubQitemId)!.body).toBe(WINDOW_IN_WORDS);
        expect(hub.items.get(sent.hubQitemId)!.humanQuestions).toBeNull();
        expect(repo.getById("window-q")!.body).not.toContain("Options:\nWhich deployment window?");
      });

      it.each(["closed", "erased", "disconnected"])("a request %s while the tool list is read starts no create", async (what) => {
        hub.humanQuestions = true; const binding = bind();
        const connect = deps.connect!;
        deps.connect = async (...args) => {
          const session = await connect(...args); const offers = session.offers.bind(session);
          session.offers = async (tool, property) => {
            const offered = await offers(tool, property);
            if (property === "humanQuestions") {
              if (what === "closed") repo.update({ qitemId: "window-q", actorSession: binding.localSession, state: "done", closureReason: "canceled" });
              if (what === "erased") db.prepare("UPDATE queue_items SET body = '', summary = NULL WHERE qitem_id = ?").run("window-q");
              if (what === "disconnected") bindings.disconnect(binding.id);
            }
            return offered;
          };
          return session;
        };
        const sent = await askWindow(binding);
        expect(hub.creates).toBe(0);
        expect(sent.state).not.toBe("sent");
      });

      it.each(["command", "pass"])("a lost create on an older hub, then a hub that offers options: the %s finds the original once", async (recovery) => {
        const binding = bind(); const id = networkHubRequestId(binding, "window-q");
        hub.loseCreateAnswer.add(id);
        expect((await askWindow(binding)).state).toBe("unknown");
        hub.humanQuestions = true;
        if (recovery === "command") expect((await askWindow(binding)).state).toBe("sent"); else await pass(binding.id);
        expect(hub.creates).toBe(1);
        expect(repo.getById("window-q")?.state).toBe("blocked");
        expect(notes("window-q").join(" ")).toContain("the answer comes back in words");
      });

      it.each([
        ["the first sees no options and the second does", (n: number) => n !== 0, undefined],
        ["the first sees options and the second doesn't", (n: number) => n === 0, "not-kept"],
      ])("overlapping attempts, %s: the hub's item is the request, found, and its answer comes back", async (_name, offered, lost) => {
        const binding = bind();
        let release!: () => void, entered!: () => void;
        const hold = new Promise<void>((r) => { release = r; }), waiting = new Promise<void>((r) => { entered = r; });
        catalogs(offered, async (n) => { if (n === 0) { entered(); await hold; } });
        const first = askWindow(binding); await waiting;
        const second = await askWindow(binding); release(); const original = await first;
        expect(second.state).toBe("sent");
        expect(original.state).toBe("sent");
        expect(hub.creates).toBe(2);
        expect(repo.getById("window-q")?.state).toBe("blocked");
        if (lost) expect(original.message).toContain("they're in the request's words");
        await answer(binding, original.hubQitemId);
      });

      it("a hub item sent before the options went in words is still this request", async () => {
        hub.humanQuestions = true; const binding = bind(); const id = networkHubRequestId(binding, "window-q");
        hub.items.set(id, { qitemId: id, sourceSession: PARTICIPANT, state: "pending", body: WINDOW[0].question, summary: null, resolution: null,
          closureReason: null, notes: [], requesterOf: null, destinationSession: CHECK, humanQuestions: WINDOW });
        const sent = await askWindow(binding);
        expect(sent.state).toBe("sent");
        expect(repo.getById("window-q")?.state).toBe("blocked");
        expect(hub.items.get(id)!.body).toBe(WINDOW[0].question);
      });

      it.each(["read back after a lost create", "answered to a create"])(
        "an older hub item with the question's words only, %s, is this request; the note says no options to click, not that labels are there", async (path) => {
        const binding = bind(); const id = networkHubRequestId(binding, "window-q");
        const older = () => hub.items.set(id, { qitemId: id, sourceSession: PARTICIPANT, state: "pending", body: WINDOW[0].question, summary: null,
          resolution: null, closureReason: null, notes: [], requesterOf: null, destinationSession: CHECK, humanQuestions: null });
        let sent: Awaited<ReturnType<typeof askWindow>>;
        if (path === "read back after a lost create") {
          hub.down = true; expect((await askWindow(binding)).state).toBe("unknown"); hub.down = false;
          older(); hub.humanQuestions = true;
          sent = await askWindow(binding);
          expect(hub.creates).toBe(0);
        } else {
          older(); hub.humanQuestions = true;
          sent = await askWindow(binding);
          expect(hub.creates).toBe(1);
        }
        expect(sent.state).toBe("sent");
        expect(hub.items.get(id)!.body).toBe(WINDOW[0].question);
        const said = notes("window-q").join(" ") + " " + sent.message;
        expect(said).toContain("The hub's item has no options to click; the answer comes back in words.");
        expect(said).not.toContain("they're in the request's words");
        expect(said).not.toContain("the options went in the request's words");
        await answer(binding, id);
      });

      it.each([
        ["other options", { body: WINDOW_IN_WORDS, humanQuestions: [{ ...WINDOW[0], options: [{ id: "early", label: "Friday" }, WINDOW[0].options[1]] }] }],
        ["other words", { body: "Which release window?", humanQuestions: null }],
      ])("the hub holding %s under the id is another request, refused", async (_name, held) => {
        hub.humanQuestions = true; const binding = bind(); const id = networkHubRequestId(binding, "window-q");
        hub.items.set(id, { qitemId: id, sourceSession: PARTICIPANT, state: "pending", summary: null, resolution: null,
          closureReason: null, notes: [], requesterOf: null, destinationSession: CHECK, ...held });
        const sent = await askWindow(binding);
        expect(sent.state).toBe("refused");
        expect(repo.getById("window-q")?.state).toBe("failed");
      });

      // Review 4938109400: a body can end in the same text another request's options are hashed with. A request sent without
      // options under the same id isn't that request.
      it("a request without options whose words end in another request's options isn't taken for it", async () => {
        hub.humanQuestions = true; const binding = bind();
        await askWindow(binding);
        const local = repo.getById("window-q")!.body!;
        const lead = "Options for the person to click (humanQuestions): ";
        const json = local.slice(local.indexOf(lead) + lead.length).split("\n")[0]!;
        await expect(originateNetworkRequest(deps, binding, { peer: CHECK, requestId: "window-q", body: `${WINDOW[0].question}\n${json}` }))
          .rejects.toMatchObject({ code: "request_id_reused" });
        expect(hub.creates).toBe(1);
      });

      it("a request without options keeps its plain body hash; one with options is tagged", async () => {
        const binding = bind();
        await originateNetworkRequest(deps, binding, { peer: CHECK, requestId: "plain-q", body: "Ship it?" });
        await askWindow(binding);
        const hash = (id: string) => (db.prepare("SELECT body_sha256 FROM network_requests WHERE local_qitem_id = ?").get(id) as { body_sha256: string }).body_sha256;
        expect(hash("plain-q")).toBe(createHash("sha256").update("Ship it?").digest("hex"));
        expect(hash("window-q")).toMatch(/^options:[0-9a-f]{64}$/);
      });

      // Review 4938109424: a lost create's first read-back, the hub holding another request's words under the id, isn't adopted.
      it.each(["command", "pass"])("a lost create read back by the %s, the hub holding other words under the id, is another request, refused", async (recovery) => {
        const binding = bind(); const id = networkHubRequestId(binding, "window-q");
        hub.down = true; expect((await askWindow(binding)).state).toBe("unknown"); hub.down = false;
        hub.items.set(id, { qitemId: id, sourceSession: PARTICIPANT, state: "pending", body: "Which release window?", summary: null, resolution: null,
          closureReason: null, notes: [], requesterOf: null, destinationSession: CHECK, humanQuestions: null });
        if (recovery === "command") expect((await askWindow(binding)).state).toBe("refused"); else await pass(binding.id);
        expect(hub.creates).toBe(0);
        expect(repo.getById("window-q")?.state).toBe("failed");
      });

      // Review 6361712409 (outside the diff): a create refused as a reused id, read back without the options, says so too.
      it("a create refused as a reused id, read back without the options, says the answer comes back in words", async () => {
        hub.humanQuestions = true; const binding = bind(); const id = networkHubRequestId(binding, "window-q");
        hub.items.set(id, { qitemId: id, sourceSession: PARTICIPANT, state: "pending", body: WINDOW_IN_WORDS, summary: null, resolution: null,
          closureReason: null, notes: [], requesterOf: null, destinationSession: CHECK, humanQuestions: null });
        hub.refuseCreate = (input) => input.qitemId === id ? new HubError("refused", `qitemId ${id} is already taken.`, "qitem_id_reuse") : null;
        const sent = await askWindow(binding);
        expect(sent.state).toBe("sent");
        const said = "The hub didn't keep the options to click; they're in the request's words, and the answer comes back in words.";
        expect(sent.message).toContain(said);
        expect(notes("window-q")).toContain(said);
      });

      // Review 6364223025: the notice is written before the receipt is confirmed, which is never read for it again. A write
      // that fails between them leaves the request to be read again, and the notice is written then.
      it.each([["command", "command"], ["command", "pass"], ["pass", "pass"]])("a notice whose write fails in the %s is written when the %s reads the request again", async (failsIn, recovery) => {
        const binding = bind();
        const update = repo.update.bind(repo); let failed = false;
        vi.spyOn(repo, "update").mockImplementation((input) => {
          if (!failed && input.transitionNote?.includes("the answer comes back in words")) { failed = true; throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); }
          return update(input);
        });
        if (failsIn === "command") await expect(askWindow(binding)).rejects.toThrow("disk I/O error");
        else {
          hub.down = true; expect((await askWindow(binding)).state).toBe("unknown"); hub.down = false;
          expect(await pass(binding.id)).toMatchObject({ error: "local" });
        }
        expect(failed).toBe(true);
        if (recovery === "command") expect((await askWindow(binding)).message).toContain("the answer comes back in words");
        else await pass(binding.id);
        expect(notes("window-q").join(" ")).toContain("the answer comes back in words");
        expect(hub.creates).toBe(1);
        await answer(binding, networkHubRequestId(binding, "window-q"));
      });

      // The queue can refuse the notice's write (a handled refusal) while the item stays open. The request isn't confirmed
      // without it: the next command retry or pass reads it again and writes the notice, and nothing is sent again.
      it.each([["command", "command"], ["command", "pass"], ["pass", "pass"]])("a notice the queue refuses in the %s, the item still open, is written when the %s reads the request again", async (refusedIn, recovery) => {
        const binding = bind();
        const update = repo.update.bind(repo); let refused = false;
        vi.spyOn(repo, "update").mockImplementation((input) => {
          if (!refused && input.transitionNote?.includes("the answer comes back in words")) { refused = true; throw new QueueRepositoryError("fixture_refused", "fixture note refusal"); }
          return update(input);
        });
        if (refusedIn === "command") expect((await askWindow(binding)).state).toBe("sent");
        else {
          hub.down = true; expect((await askWindow(binding)).state).toBe("unknown"); hub.down = false;
          await pass(binding.id);
        }
        expect(refused).toBe(true);
        expect(notes("window-q").join(" ")).not.toContain("the answer comes back in words");
        expect(repo.getById("window-q")?.state).toBe("blocked");
        if (recovery === "command") expect((await askWindow(binding)).message).toContain("the answer comes back in words");
        else await pass(binding.id);
        expect(notes("window-q").join(" ")).toContain("the answer comes back in words");
        expect(hub.creates).toBe(1);
        await answer(binding, networkHubRequestId(binding, "window-q"));
      });

      // The id taken on the hub and read back after a create refused as a reused id: the item read back is kept only when it's
      // this request, by the matching a create's own answer gets.
      const takenBy = (binding: ReturnType<typeof bind>, sourceSession: string, destinationSession: string, held: Partial<HubItem>) => {
        const id = networkHubRequestId(binding, "window-q");
        hub.items.set(id, { qitemId: id, sourceSession, destinationSession, state: "pending", body: "", summary: null, resolution: null,
          closureReason: null, notes: [], requesterOf: null, humanQuestions: null, ...held });
        return id;
      };
      const askReused = (binding: ReturnType<typeof bind>, plain: boolean) => plain
        ? originateNetworkRequest(deps, binding, { peer: CHECK, requestId: "window-q", body: "Ship it?" }) : askWindow(binding);
      const OTHER_OPTIONS = [{ ...WINDOW[0], options: [{ id: "early", label: "Friday" }, WINDOW[0].options[1]] }];

      it.each([
        ["other words", false, { body: "Which release window?" }],
        ["other options", false, { body: WINDOW_IN_WORDS, humanQuestions: OTHER_OPTIONS }],
        ["other words, for a request without options", true, { body: "Ship the other build?" }],
      ])("a create refused as a reused id, the hub holding %s there, is another request, refused", async (_name, plain, held) => {
        hub.humanQuestions = true; const binding = bind();
        // Another seat's item under the id: the hub refuses this create as a reused id.
        const id = takenBy(binding, "sender-a@team", CHECK, held);
        const sent = await askReused(binding, plain);
        expect(sent.state).toBe("refused");
        expect(repo.getById("window-q")?.state).toBe("failed");
        expect(hub.creates).toBe(1);
        expect(hub.items.get(id)).toMatchObject({ sourceSession: "sender-a@team", ...held });
      });

      it.each([
        ["the options kept", false, { body: WINDOW_IN_WORDS, humanQuestions: WINDOW }, null],
        ["the options, sent before they went in words", false, { body: WINDOW[0].question, humanQuestions: WINDOW }, null],
        ["the options in its words only", false, { body: WINDOW_IN_WORDS },
          "The hub didn't keep the options to click; they're in the request's words, and the answer comes back in words."],
        ["the question's words only", false, { body: WINDOW[0].question }, "The hub's item has no options to click; the answer comes back in words."],
        ["the words of a request without options", true, { body: "Ship it?" }, null],
      ])("a create refused as a reused id, this request read back moved on there with %s, is found, and its answer comes back", async (_name, plain, held, said) => {
        hub.humanQuestions = true; const binding = bind();
        // An earlier attempt's item, handed to the person since: the hub refuses this create as a reused id.
        const id = takenBy(binding, PARTICIPANT, PERSON, held);
        const sent = await askReused(binding, plain);
        expect(sent.state).toBe("sent");
        expect(hub.creates).toBe(1);
        if (said) { expect(sent.message).toContain(said); expect(notes("window-q")).toContain(said); }
        else { expect(sent.message).not.toContain("the answer comes back in words"); expect(notes("window-q").join(" ")).not.toContain("the answer comes back in words"); }
        await answer(binding, id);
      });

      describe("a question recorded before option hashes were tagged", () => {
        // What the sender wrote then: the same local item, and the untagged hash of the words and options on the receipt and on
        // its wait. The request is recorded with the hub down, so its create is still to come.
        const recordedBefore = async (binding: ReturnType<typeof bind>) => {
          hub.down = true; expect((await askWindow(binding)).state).toBe("unknown"); hub.down = false;
          const { body_sha256: tagged } = db.prepare("SELECT body_sha256 FROM network_requests WHERE local_qitem_id = ?").get("window-q") as { body_sha256: string };
          const untagged = createHash("sha256").update(`${WINDOW[0].question}\n${JSON.stringify(WINDOW)}`).digest("hex");
          db.prepare("UPDATE network_requests SET body_sha256 = ? WHERE local_qitem_id = ?").run(untagged, "window-q");
          db.prepare("UPDATE queue_items SET tags = replace(tags, ?, ?)").run(`network-request-body:${tagged}`, `network-request-body:${untagged}`);
          return networkHubRequestId(binding, "window-q");
        };

        it.each(["command", "pass"])("the %s sends it with its options, and its answer comes back", async (recovery) => {
          hub.humanQuestions = true; const binding = bind(); const id = await recordedBefore(binding);
          if (recovery === "command") expect((await askWindow(binding)).state).toBe("sent"); else await pass(binding.id);
          expect(hub.items.get(id)).toMatchObject({ body: WINDOW_IN_WORDS, humanQuestions: WINDOW });
          await answer(binding, id);
        });

        it.each([
          ["the options kept", { body: WINDOW_IN_WORDS, humanQuestions: WINDOW }, null],
          ["the options, sent before they went in words", { body: WINDOW[0].question, humanQuestions: WINDOW }, null],
          ["the options in its words only", { body: WINDOW_IN_WORDS },
            "The hub didn't keep the options to click; they're in the request's words, and the answer comes back in words."],
          ["the question's words only", { body: WINDOW[0].question }, "The hub's item has no options to click; the answer comes back in words."],
        ])("an earlier create of it on the hub with %s is found by the pass, and its answer comes back", async (_name, held, said) => {
          hub.humanQuestions = true; const binding = bind(); const id = await recordedBefore(binding);
          takenBy(binding, PARTICIPANT, CHECK, held);
          await pass(binding.id);
          expect(hub.creates).toBe(0);
          const told = notes("window-q").join(" ");
          if (said) expect(told).toContain(said); else expect(told).not.toContain("the answer comes back in words");
          await answer(binding, id);
        });

        it.each(["command", "pass"])("another request's answered item under its id isn't its answer: the %s refuses it", async (recovery) => {
          hub.humanQuestions = true; const binding = bind(); const id = await recordedBefore(binding);
          takenBy(binding, PARTICIPANT, CHECK, { body: "A different request", state: "done", resolution: "Another request's answer", closureReason: "no-follow-on" });
          if (recovery === "command") expect((await askWindow(binding)).state).toBe("refused"); else await pass(binding.id);
          expect(repo.getById("window-q")?.state).toBe("failed");
          expect(repo.getById("window-q")?.resolution ?? "").not.toContain("Another request's answer");
          expect(hub.items.get(id)?.resolution).toBe("Another request's answer");
        });

        it("a retry with other options under its id is another request, refused", async () => {
          hub.humanQuestions = true; const binding = bind(); await recordedBefore(binding);
          await expect(askWindow(binding, { humanQuestions: OTHER_OPTIONS })).rejects.toMatchObject({ code: "request_id_reused" });
          expect(hub.creates).toBe(0);
        });

        it("a request without options whose words are its words and options isn't taken for it", async () => {
          hub.humanQuestions = true; const binding = bind(); await recordedBefore(binding);
          await expect(originateNetworkRequest(deps, binding, { peer: CHECK, requestId: "window-q", body: `${WINDOW[0].question}\n${JSON.stringify(WINDOW)}` }))
            .rejects.toMatchObject({ code: "request_id_reused" });
          expect(hub.creates).toBe(0);
        });

        it("nor is it taken for a request without options recorded under that hash: options asked under that id are refused", async () => {
          hub.humanQuestions = true; const binding = bind();
          hub.down = true;
          expect((await originateNetworkRequest(deps, binding, { peer: CHECK, requestId: "window-q", body: `${WINDOW[0].question}\n${JSON.stringify(WINDOW)}` })).state).toBe("unknown");
          hub.down = false;
          await expect(askWindow(binding)).rejects.toMatchObject({ code: "request_id_reused" });
          expect(hub.creates).toBe(0);
        });

        // Review 4940247550: the untagged hash is also that request without options. With the local item erased, nothing
        // says which request the receipt holds, so a retry matched by that hash alone isn't reported as sent.
        const eraseWindow = async (action: "scrub" | "delete") =>
          expect((await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId: "window-q", action }] }, apply: true, nowIso: new Date().toISOString() })).complete).toBe(true);
        it.each(["scrub", "delete"] as const)("with the local item erased (%s), a sent request without options under that hash isn't reported as this one", async (action) => {
          hub.humanQuestions = true; const binding = bind();
          expect((await originateNetworkRequest(deps, binding, { peer: CHECK, requestId: "window-q", body: `${WINDOW[0].question}\n${JSON.stringify(WINDOW)}` })).state).toBe("sent");
          await eraseWindow(action);
          const retry = await askWindow(binding);
          expect(retry.state).toBe("unknown");
          expect(retry.message).toContain("can't tell this request from another one");
          expect(retry.message).toContain("is unknown. Nothing new was sent by this retry.");
          expect(hub.creates).toBe(1);
        });

        it("with the local item erased, a request read by its own hash still reads sent: with options (tagged) or without", async () => {
          hub.humanQuestions = true; const binding = bind();
          await askWindow(binding);
          await eraseWindow("delete");
          expect((await askWindow(binding)).state).toBe("sent");
          await originateNetworkRequest(deps, binding, { peer: CHECK, requestId: "plain-q", body: "Ship it?" });
          expect((await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId: "plain-q", action: "delete" }] }, apply: true, nowIso: new Date().toISOString() })).complete).toBe(true);
          expect((await originateNetworkRequest(deps, binding, { peer: CHECK, requestId: "plain-q", body: "Ship it?" })).state).toBe("sent");
          expect(hub.creates).toBe(2);
        });
      });

      it("other options under the same id are refused here, and the original stays", async () => {
        hub.humanQuestions = true; const binding = bind(); const first = await askWindow(binding);
        const before = repo.getById("window-q")!.body;
        await expect(askWindow(binding, { humanQuestions: [{ ...WINDOW[0], options: [{ id: "early", label: "Friday" }, WINDOW[0].options[1]] }] }))
          .rejects.toMatchObject({ code: "request_id_reused" });
        expect(hub.creates).toBe(1); expect(repo.getById("window-q")!.body).toBe(before);
        expect(hub.items.get(first.hubQitemId)!.humanQuestions).toEqual(WINDOW);
      });

      it("a requester question on a check's work brings the chosen words and who chose back, and releases the work", async () => {
        hub.requesterQuestions = true; hub.humanQuestions = true; const binding = bind();
        hub.add("window-check", "Check the deployment window");
        hub.items.get("window-check")!.sourceSession = PEER;
        await pass(binding.id); const work = runs("window-check")[0]!;
        repo.claim({ qitemId: work.qitemId, destinationSession: work.destinationSession });
        const sent = await originateNetworkRequest(deps, bindings.get(binding.id)!, {
          requesterOf: work.qitemId, requestId: "window-q", body: WINDOW[0].question, humanQuestions: WINDOW });
        // The hub stores the check as the question's requester_of and routes it to the person's own seat.
        Object.assign(hub.items.get(sent.hubQitemId)!, { requesterOf: "window-check" });
        await answer(binding, sent.hubQitemId);
        expect(notes("window-q").at(-1)).toContain('"window":"late"');
        expect(repo.getById(work.qitemId)?.state).not.toBe("blocked");
      });
    });
  });

  describe("requester questions", () => {
    const incoming = async (hubId = "hub-work", claim = true) => {
      const binding = bind();
      hub.add(hubId, "Ask me before choosing the audience.");
      hub.items.get(hubId)!.sourceSession = PEER;
      await runNetworkBindingPass(deps, bindings.get(binding.id)!);
      const work = runs(hubId)[0]!;
      if (claim) repo.claim({ qitemId: work.qitemId, destinationSession: "dev-impl@lab" });
      return { binding: bindings.get(binding.id)!, work: repo.getById(work.qitemId)! };
    };

    it.each(["", "   ", 42, null])("CR rejects explicitly malformed requester target %j before the peer route", async (requesterOf) => {
      const binding = bind();
      await expect(originateNetworkRequest(deps, binding, { peer: PEER, requesterOf, requestId: "malformed-target", body: "Which audience?" })).rejects.toMatchObject({ code: "invalid_request_route" });
      expect(hub.creates).toBe(0);
      expect(repo.getById("malformed-target")).toBeNull();
    });

    it.each([false, true])("CR legacy pre-receipt recovery keeps the first work version (later dependency=%s)", async (changed) => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const input = { requesterOf: work.qitemId, requestId: "rollback-question", body: "Which audience?" };
      const hubId = networkHubRequestId(binding, input.requestId), peer = "requester of " + work.qitemId;
      // The former create-before-receipt path retained this item even when the receipt/wait transaction rolled back.
      const version = createHash("sha256").update(JSON.stringify([work.state, work.blockedOn ?? null, work.destinationSession])).digest("hex");
      await repo.create({ qitemId: input.requestId, sourceSession: "dev-impl@lab", destinationSession: OPENRIG_SENDER,
        body: "To " + peer + " through the network hub https://hub.example/mcp, as " + PARTICIPANT + " (hub item " + hubId + ").\n\n"
          + input.body + "\n\n---\nWhen the hub item closes, OpenRig closes this item with its answer and says who gave it. Read it with rig queue show " + input.requestId + ".",
        tags: ["network-binding:" + binding.id, "network-peer:" + peer, "network-hub-item:" + hubId, "network-direction:outbound",
          "network-requester-question", "network-requester-state:" + version, "network-requester-prior:" + work.state + ":" + (work.blockedOn ?? "")], nudge: false });
      expect(db.prepare("SELECT count(*) AS n FROM network_requests WHERE local_qitem_id = ?").get(input.requestId)).toEqual({ n: 0 });
      if (changed) {
        await repo.create({ qitemId: "owner-later-wait", sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "Later decision", nudge: false });
        repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: "owner-later-wait" });
      }
      expect((await originateNetworkRequest(deps, binding, input)).state).toBe("sent");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: changed ? "owner-later-wait" : input.requestId });
    });

    it("CR wait notifications follow the receipt commit", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const observed: boolean[] = [];
      const notify = EventBus.prototype.notifySubscribers;
      vi.spyOn(EventBus.prototype, "notifySubscribers").mockImplementation(function(this: EventBus, event) {
        observed.push(db.inTransaction); return notify.call(this, event);
      });
      await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "commit-question", body: "Which audience?" });
      expect(observed.length).toBeGreaterThan(0);
      expect(observed).not.toContain(true);
    });

    it.each([
      ["work", "unavailable"], ["question", "unavailable"], ["write", "unavailable"],
      ["work", "revoked"], ["question", "revoked"], ["write", "revoked"],
    ] as const)("CR optional wait %s failure %s preserves answer or revocation handling", async (stage, kind) => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const sent = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "optional-question", body: "Which audience?" });
      const other = await originateNetworkRequest(deps, binding, { peer: PEER, requestId: "other-answer", body: "Other question" });
      Object.assign(hub.items.get(other.hubQitemId)!, { state: "done", closureReason: "no-follow-on", resolution: "Other answer" });
      let failed = false;
      const connect: HubConnect = async (...args) => {
        const session = await hub.connect(...args);
        return { ...session, show: async id => {
          if (!failed && ((stage === "work" && id === "hub-work") || (stage === "question" && id === sent.hubQitemId))) {
            failed = true; throw new HubError(kind, "fixture: optional wait read failed");
          }
          return session.show(id);
        }, block: async (...blockArgs) => {
          if (stage === "write") throw new HubError(kind, "fixture: optional wait write failed");
          return session.block(...blockArgs);
        } };
      };
      await runNetworkBindingPass({ ...deps, connect }, binding);
      if (kind === "unavailable") expect(repo.getById("other-answer")).toMatchObject({ state: "done", resolution: "Other answer" });
      else expect(repo.getById("other-answer")!.state).toBe("blocked");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "optional-question" });
    });

    it("CR wait reporting preserves another hub dependency", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "hub-block-question", body: "Which audience?" });
      hub.add("hub-owner-dependency", "Owner-selected dependency");
      Object.assign(hub.items.get("hub-work")!, { state: "blocked", blockedOn: "hub-owner-dependency" });
      await runNetworkBindingPass(deps, binding);
      expect(hub.items.get("hub-work")).toMatchObject({ state: "blocked", blockedOn: "hub-owner-dependency" });
    });

    it.each(["unavailable", "revoked"] as const)("CR blocker read %s remains generic or stops on revocation", async (kind) => {
      const binding = bind();
      const first = await originateNetworkRequest(deps, binding, { peer: PEER, requestId: "blocked-answer", body: "First question" });
      const second = await originateNetworkRequest(deps, binding, { peer: PEER, requestId: "readable-answer", body: "Second question" });
      Object.assign(hub.items.get(first.hubQitemId)!, { state: "blocked", blockedOn: "unreadable-blocker" });
      Object.assign(hub.items.get(second.hubQitemId)!, { state: "done", closureReason: "no-follow-on", resolution: "Answer still returns" });
      hub.duringShow = id => { if (id === "unreadable-blocker") throw new HubError(kind, "fixture: blocker read failed"); };
      await runNetworkBindingPass(deps, binding);
      if (kind === "unavailable") {
        expect(repo.getById("blocked-answer")!.networkWait).toMatchObject({ kind: "another-request", hubQitemId: null });
        expect(repo.getById("readable-answer")).toMatchObject({ state: "done", resolution: "Answer still returns" });
      } else expect(repo.getById("readable-answer")!.state).toBe("blocked");
    });

    it("CR an unreadable hub handoff clears a previous wait projection", async () => {
      const binding = bind();
      const sent = await originateNetworkRequest(deps, binding, { peer: PEER, requestId: "handoff-wait", body: "Which audience?" });
      Object.assign(hub.items.get(sent.hubQitemId)!, { state: "blocked", blockedOn: null });
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("handoff-wait")!.networkWait).toMatchObject({ kind: "another-request" });
      Object.assign(hub.items.get(sent.hubQitemId)!, { state: "handed-off", successor: null });
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("handoff-wait")).not.toHaveProperty("networkWait");
      expect(repo.getById("handoff-wait")!.state).toBe("blocked");
    });

    it.each([true, false])("R1 uncertain retry preserves the current dependency (owner selected another=%s)", async (changed) => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const input = { requesterOf: work.qitemId, requestId: "qitem-old-question", body: "Which audience?" };
      const hubId = networkHubRequestId(binding, input.requestId);
      hub.loseCreateAnswer.add(hubId);
      expect((await originateNetworkRequest(deps, binding, input)).state).toBe("unknown");
      if (changed) {
        await repo.create({ qitemId: "qitem-new-question", sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "A later decision", nudge: false });
        repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: "qitem-new-question" });
      }
      expect((await originateNetworkRequest(deps, binding, input)).state).toBe("sent");
      expect.soft(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: changed ? "qitem-new-question" : input.requestId });
      expect(hub.creates).toBe(1);
      Object.assign(hub.items.get(hubId)!, { state: "done", closureReason: "no-follow-on", resolution: "Old question's answer" });
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById(input.requestId)!.state).toBe("done");
      expect(repo.getById(work.qitemId)).toMatchObject(changed ? { state: "blocked", blockedOn: "qitem-new-question" } : { state: "pending", blockedOn: null });
      if (changed) expect(repo.getById("qitem-new-question")!.state).toBe("pending");
    });

    it("R1 overlapping first attempts establish the wait only on the actual receipt insert", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const input = { requesterOf: work.qitemId, requestId: "qitem-overlap", body: "Which audience?" };
      let entered!: () => void, release!: () => void;
      const waiting = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const connect = deps.connect!; let first = true;
      deps.connect = async (...args) => {
        const session = await connect(...args), offers = session.offers.bind(session);
        session.offers = async (...query) => {
          const supported = await offers(...query);
          if (first) { first = false; entered(); await gate; }
          return supported;
        };
        return session;
      };
      const delayed = originateNetworkRequest(deps, binding, input);
      await Promise.race([waiting, delayed.then(() => { throw new Error("Origination finished before reaching the overlap gate"); })]);
      try {
        const hubId = networkHubRequestId(binding, input.requestId);
        hub.loseCreateAnswer.add(hubId);
        expect((await originateNetworkRequest(deps, binding, input)).state).toBe("unknown");
        await repo.create({ qitemId: "qitem-overlap-new", sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "Later dependency", nudge: false });
        repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: "qitem-overlap-new" });
      } finally { release(); }
      expect((await delayed).state).toBe("sent"); deps.connect = connect;
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qitem-overlap-new" });
      expect([...hub.items.values()].filter(x => x.requesterOf === "hub-work")).toHaveLength(1);
    });

    it.each([false, true])("an atomic requester failure accepts nothing; same-id retry records the current wait (changed=%s)", async changed => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const input = { requesterOf: work.qitemId, requestId: "qitem-incomplete", body: "Which audience?" };
      const update = repo.updateWithinTransaction.bind(repo);
      const spy = vi.spyOn(repo, "updateWithinTransaction").mockImplementation((change) => {
        if (change.qitemId === work.qitemId && change.blockedOn === input.requestId) {
          spy.mockRestore(); throw Object.assign(new Error("fixture: initial wait interrupted"), { code: "SQLITE_IOERR" });
        }
        return update(change);
      });
      await expect(originateNetworkRequest(deps, binding, input)).rejects.toMatchObject({ code: "local_request_failed", status: 503, message: expect.stringContaining("saved no request changes") });
      expect(db.prepare("SELECT count(*) AS n FROM network_requests WHERE local_qitem_id = ?").get(input.requestId)).toEqual({ n: 0 });
      expect(repo.getById(input.requestId)).toBeNull();
      expect(repo.getById(work.qitemId)!.state).toBe("in-progress");
      if (changed) {
        await repo.create({ qitemId: "new-owner-wait", sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "New decision", nudge: false });
        repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: "new-owner-wait" });
      }
      expect((await originateNetworkRequest(deps, binding, input)).state).toBe("sent");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: input.requestId });
      expect(hub.creates).toBe(1);
      expect(db.prepare("SELECT count(*) AS n FROM queue_items WHERE qitem_id=?").get(input.requestId)).toEqual({ n: 1 });
      expect(repo.getById(input.requestId)!.tags).toContain("network-requester-prior:" + (changed ? "blocked:new-owner-wait" : "in-progress:"));
    });

    it.each(["missing", "unreadable"] as const)("R1 a %s requester advertisement cannot prevent an existing answer from returning", async (mode) => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const sent = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qitem-confirmed-question", body: "Which audience?" });
      await runNetworkBindingPass(deps, binding);
      Object.assign(hub.items.get(sent.hubQitemId)!, { state: "done", closureReason: "no-follow-on", resolution: "Person Alex: use the public audience." });
      if (mode === "missing") hub.requesterQuestions = false;
      else hub.failToolList = true;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qitem-confirmed-question")).toMatchObject({ state: "done", resolution: "Person Alex: use the public audience." });
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(hub.creates).toBe(1);
    });

    it("R1 canceling a deferred unsupported question releases the work without a create", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      let connects = 0;
      hub.duringConnect = () => { if (++connects === 2) hub.requesterQuestions = false; };
      expect((await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qitem-deferred", body: "Which audience?" })).state).toBe("unknown");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qitem-deferred" });
      repo.update({ qitemId: "qitem-deferred", actorSession: "dev-impl@lab", state: "done", closureReason: "canceled", resolution: "Canceled the question" });
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(hub.creates).toBe(0);
    });

    // A second question while the first is open: the hub refuses it and leaves the work waiting on the first, and so does
    // this side; the first question's answer then releases the work once.
    const asked = async (hubId?: string) => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming(hubId);
      const first = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q1", body: "First question" });
      expect(first.state).toBe("sent");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-q1" });
      return { binding, work, first };
    };
    const unparks = (qitemId: string) => (db.prepare(`SELECT transition_note AS note FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE 'auto-unparked:%'`)
      .all(qitemId) as Array<{ note: string }>).map((row) => row.note);
    const refusing = (code: string, first: { hubQitemId: string }) => (input: { requesterOf?: string }) => input.requesterOf
      ? new HubError("refused", `Queue item ${input.requesterOf} already waits on its question (${first.hubQitemId}). Wait for that answer before asking another.`, code)
      : null;

    it.each(["suffix", "prefix", "dot", "slash", "plus"] as const)("a refusal maps no local id onto a lookalike hub id (%s)", async (kind) => {
      const { binding, work, first } = await asked();
      const token = kind === "suffix" ? first.hubQitemId + "-other" : kind === "prefix" ? "xhub-work"
        : kind === "dot" ? "hub-work.other" : kind === "slash" ? "hub-work/other" : "hub-work+other";
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("refused", "Unknown item " + token + ".", "question_open") : null;
      const answer = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      expect(answer.message).not.toContain(" is " + work.qitemId + " here");
      expect(answer.message).not.toContain(" is qr-q1 here");
      expect(repo.getById(work.qitemId)!.blockedOn).toBe("qr-q1");
    });

    it.each(["hub-work", "hub.work/path+literal"])("a refusal maps complete hub ids in quotes and punctuation to local ids (%s)", async (hubId) => {
      const { binding, work, first } = await asked(hubId);
      hub.refuseCreate = (input) => input.requesterOf
        ? new HubError("refused", 'Item "' + hubId + '", question (' + first.hubQitemId + ").", "question_open") : null;
      const answer = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      expect(answer.message).toContain("hub item " + hubId + " is " + work.qitemId + " here");
      expect(answer.message).toContain("hub item " + first.hubQitemId + " is qr-q1 here");
    });

    it("a refusal keeps why the earlier wait couldn't be put back, and still closes the question", async () => {
      const { binding, work, first } = await asked();
      const update = repo.updateWithinTransaction.bind(repo);
      vi.spyOn(repo, "updateWithinTransaction").mockImplementation((input) => {
        if (input.qitemId === work.qitemId && input.blockedOn === "qr-q1") {
          throw new QueueRepositoryError("fixture_refused", "fixture restore refusal");
        }
        return update(input);
      });
      hub.refuseCreate = refusing("question_open", first);
      const answer = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      expect(answer.state).toBe("refused");
      expect(repo.getById("qr-q2")!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(unparks(work.qitemId)).toHaveLength(1);
      const record = db.prepare("SELECT last_error FROM network_requests WHERE local_qitem_id = ?").get("qr-q2") as { last_error: string };
      expect(record.last_error).toContain("fixture restore refusal");
      expect(record.last_error).toContain("question_open");
      expect(repo.getById("qr-q2")!.resolution).toContain("fixture restore refusal");
      expect(answer.message).toContain("fixture restore refusal");
    });

    it("a refusal keeps both reasons when the question's close is refused too", async () => {
      const { binding, work, first } = await asked();
      const updateWithin = repo.updateWithinTransaction.bind(repo);
      vi.spyOn(repo, "updateWithinTransaction").mockImplementation((input) => {
        if (input.qitemId === work.qitemId && input.blockedOn === "qr-q1") throw new QueueRepositoryError("fixture_refused", "fixture restore refusal");
        return updateWithin(input);
      });
      const update = repo.update.bind(repo);
      vi.spyOn(repo, "update").mockImplementation((input) => {
        if (input.qitemId === "qr-q2" && input.state === "failed") throw new QueueRepositoryError("fixture_refused", "fixture close refusal");
        return update(input);
      });
      hub.refuseCreate = refusing("question_open", first);
      await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      const record = db.prepare("SELECT last_error, settled_at FROM network_requests WHERE local_qitem_id = ?").get("qr-q2") as { last_error: string; settled_at: string | null };
      expect(record.last_error).toContain("fixture restore refusal");
      expect(record.last_error).toContain("fixture close refusal");
      expect(record.settled_at).toBeNull();
      expect(repo.getById("qr-q2")!.state).toBe("blocked");
    });

    it("a long hub message keeps the code and complete local-id mappings within 500 characters", async () => {
      const { binding, work, first } = await asked();
      const message = "Queue item hub-work waits on question (" + first.hubQitemId + "). " + "x".repeat(600);
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("refused", message, "question_open", message) : null;
      const answer = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      const record = db.prepare("SELECT last_error FROM network_requests WHERE local_qitem_id = ?").get("qr-q2") as { last_error: string };
      expect(record.last_error.length).toBeLessThanOrEqual(500);
      expect(record.last_error).toContain("(question_open)");
      expect(record.last_error).toContain("hub item hub-work is " + work.qitemId + " here");
      expect(record.last_error).toContain("hub item " + first.hubQitemId + " is qr-q1 here");
      expect(answer.message).toContain("(question_open)");
      expect(answer.hubDetail).toBe(message);
    });

    it("a text-only transient hub reply leaves the outcome unknown and the new question's wait in place", async () => {
      const { binding, work } = await asked();
      hub.refuseCreate = (input) => {
        if (!input.requesterOf) return null;
        try {
          parseHubToolResult({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: "daemon_timeout", message: "The hub could not tell." }) }] });
        } catch (error) { return error as HubError; }
        throw new Error("expected failed tool result");
      };
      const answer = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      expect(answer.state).toBe("unknown");
      expect(repo.getById("qr-q2")!.state).toBe("blocked");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-q2" });
    });

    it.each(["daemon_unreachable", "daemon_timeout", "request_failed"])("a text-only %s code reads as unavailable, not as a refusal", (code) => {
      let caught: unknown;
      try { parseHubToolResult({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: code, message: "Try again." }) }] }); }
      catch (error) { caught = error; }
      expect(caught).toMatchObject({ kind: "unavailable", code, message: "Try again." });
    });

    it.each([8, 9])("a refused chain of %i earlier waits keeps its first open question", async (hops) => {
      const { binding, work, first } = await asked();
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("unavailable", "Not confirmed yet.") : null;
      const hubIds: string[] = [];
      for (let n = 2; n <= hops + 1; n++) {
        hubIds.push((await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qitem-depth-" + n, body: "Question " + n })).hubQitemId);
      }
      // The hub refuses the earlier ones while the work waits on the last, which stays unconfirmed for now.
      const last = hubIds.at(-1)!;
      hub.refuseCreate = (input) => !input.requesterOf ? null : input.qitemId === last ? new HubError("refused", "Not now.")
        : new HubError("refused", "No second question.", "question_open");
      await runNetworkBindingPass(deps, binding);
      for (let n = 2; n <= hops; n++) expect(repo.getById("qitem-depth-" + n)!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qitem-depth-" + (hops + 1) });
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("refused", "No second question.", "question_open") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qitem-depth-" + (hops + 1))!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-q1" });
      expect(unparks(work.qitemId)).toEqual([]);
      hub.refuseCreate = null;
      Object.assign(hub.items.get(first.hubQitemId)!, { state: "done", closureReason: "no-follow-on", resolution: "The answer." });
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(unparks(work.qitemId)).toHaveLength(1);
    });

    // Questions asked while the one before was still unconfirmed overlap: the second records the first's wait, and the third the
    // second's. Refused in either order, the work ends up waiting on the first, which is still open, and its answer releases it.
    it.each(["the second first", "the third first"] as const)("overlapping questions refused in either order (%s) leave the work waiting on the first", async (order) => {
      const { binding, work, first } = await asked();
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("unavailable", "The hub couldn't be reached: socket hang up") : null;
      const second = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      const third = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q3", body: "Third question" });
      expect([second.state, third.state]).toEqual(["unknown", "unknown"]);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-q3" });
      const refusal = () => new HubError("refused", "Queue item hub-work already waits on its question.", "question_open");
      const refusedFirst = order === "the second first" ? second : third;
      // One pass refuses that question; the other's create gets an answer that settles nothing yet.
      hub.refuseCreate = (input) => input.qitemId === refusedFirst.hubQitemId ? refusal()
        : input.requesterOf ? new HubError("refused", "Not now.") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById(refusedFirst.localQitemId)!.state).toBe("failed");
      hub.refuseCreate = (input) => input.requesterOf ? refusal() : null;
      await runNetworkBindingPass(deps, binding);
      expect([repo.getById("qr-q2")!.state, repo.getById("qr-q3")!.state]).toEqual(["failed", "failed"]);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-q1" });
      expect(unparks(work.qitemId)).toEqual([]);
      hub.refuseCreate = null;
      Object.assign(hub.items.get(first.hubQitemId)!, { state: "done", closureReason: "no-follow-on", resolution: "Three sentences." });
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(unparks(work.qitemId)).toHaveLength(1);
    });

    it("a long hub message and a failed restore keep the code, the local ids and the restore's reason within 500 characters", async () => {
      const { binding, work, first } = await asked();
      const updateWithin = repo.updateWithinTransaction.bind(repo);
      vi.spyOn(repo, "updateWithinTransaction").mockImplementation((input) => {
        if (input.qitemId === work.qitemId && input.blockedOn === "qr-q1") throw new QueueRepositoryError("fixture_refused", "fixture restore refusal");
        return updateWithin(input);
      });
      const message = "Queue item hub-work waits on question (" + first.hubQitemId + "). " + "x".repeat(600);
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("refused", message, "question_open", message) : null;
      const answer = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      const record = db.prepare("SELECT last_error FROM network_requests WHERE local_qitem_id = ?").get("qr-q2") as { last_error: string };
      expect(record.last_error.length).toBeLessThanOrEqual(500);
      for (const part of ["(question_open)", "hub item hub-work is " + work.qitemId + " here", "hub item " + first.hubQitemId + " is qr-q1 here",
        "fixture restore refusal"]) {
        expect(record.last_error).toContain(part);
        expect(answer.message).toContain(part);
      }
    });

    it.each(["question_open", "requester_gone", "qitem_closed"])("a second question the hub refuses (%s) leaves the work waiting on the open first one, which then releases it once", async (code) => {
      const { binding, work, first } = await asked();
      hub.refuseCreate = refusing(code, first);
      const second = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      expect(second.state).toBe("refused");
      expect(repo.getById("qr-q2")!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-q1" });
      expect(unparks(work.qitemId)).toEqual([]);
      // The explanation keeps the hub's words and code, and names the local ids this binding knows.
      expect(second.message).toContain(`(${code})`);
      expect(second.message).toContain(`hub item hub-work is ${work.qitemId} here`);
      expect(second.message).toContain(`hub item ${first.hubQitemId} is qr-q1 here`);
      hub.refuseCreate = null;
      Object.assign(hub.items.get(first.hubQitemId)!, { state: "done", closureReason: "no-follow-on", resolution: "Three sentences." });
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qr-q1")).toMatchObject({ state: "done", resolution: "Three sentences." });
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(unparks(work.qitemId)).toHaveLength(1);
      expect(unparks(work.qitemId)[0]).toContain("qr-q1");
    });

    it("an owner's change to the work while the question is refused is kept", async () => {
      const { binding, work, first } = await asked();
      await repo.create({ qitemId: "owner-choice", sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "Owner's choice", nudge: false });
      hub.refuseCreate = (input) => {
        if (!input.requesterOf) return null;
        repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: "owner-choice" });
        return refusing("question_open", first)(input);
      };
      expect((await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" })).state).toBe("refused");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "owner-choice" });
    });

    it("a first question closed meanwhile isn't waited on again: the queue releases the work as before", async () => {
      const { binding, work, first } = await asked();
      hub.refuseCreate = (input) => {
        if (!input.requesterOf) return null;
        repo.update({ qitemId: "qr-q1", actorSession: OPENRIG_SENDER, state: "done", closureReason: "no-follow-on", resolution: "Answered meanwhile" });
        return refusing("question_open", first)(input);
      };
      expect((await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" })).state).toBe("refused");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
    });

    it("a refusal the connector's pass finds later puts the work's wait back the same way", async () => {
      const { binding, work, first } = await asked();
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("unavailable", "The hub couldn't be reached: socket hang up") : null;
      expect((await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" })).state).toBe("unknown");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-q2" });
      hub.refuseCreate = refusing("question_open", first);
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qr-q2")!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-q1" });
      expect(unparks(work.qitemId)).toEqual([]);
    });

    // A question refused outright leaves its work as it was before it asked: in progress with the same claim, or pending.
    // The queue releases nothing and stages no wake, since no answer came. The asking command's reply reports the refusal;
    // a refusal the connector's pass finds later is on the work's transitions. These attach the queue's wake store, so a
    // wake the refusal staged would show here (the answered control shows one).
    const wakesFor = (qitemId: string) => (db.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ? ORDER BY rowid")
      .all(qitemId) as Array<{ outbox_id: string }>).map((row) => row.outbox_id);
    const lastNote = (qitemId: string) => repo.listTransitions(qitemId).at(-1)?.transitionNote ?? "";
    const questioned = async (claim = true) => {
      repo.attachOutbox(new OutboxHandler(db));
      hub.requesterQuestions = true;
      const asking = await incoming("hub-work", claim);
      expect(asking.work.state).toBe(claim ? "in-progress" : "pending");
      return asking;
    };


    it.each(["answered", "refused"])("r1 requester question has the explicit %s wake counts", async disposition => {
      const { binding, work } = await questioned();
      const before = wakesFor(work.qitemId).length;
      if (disposition === "refused") hub.refuseCreate = () => new HubError("refused", "No question can be accepted.", "requester_gone");
      const sent = await originateNetworkRequest(deps, binding,
        { requesterOf: work.qitemId, requestId: "qitem-question-count", body: "Which audience?" });
      if (disposition === "answered") {
        Object.assign(hub.items.get(sent.hubQitemId)!, { state: "done", resolution: "Use the public notes." });
        await pass(binding.id);
      }
      expect(wakesFor(work.qitemId)).toHaveLength(before + (disposition === "answered" ? 1 : 0));
      expect(wakesFor(sent.continuationQitemId!)).toHaveLength(1);
      expect(repo.getById(sent.continuationQitemId!)?.state).toBe("pending");
    });

    const withdrawClaimAndWait = (workId: string, questionId: string) => {
      repo.claim({ qitemId: workId, destinationSession: "dev-impl@lab" });
      repo.unclaim(workId, "dev-impl@lab", "The owner returned this work to the queue.");
      repo.update({ qitemId: workId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: questionId });
    };

    it("a refused question never revives a claim its owner withdrew before re-blocking on the same question", async () => {
      const { binding, work } = await questioned();
      const input = { requesterOf: work.qitemId, requestId: "withdrawn-question", body: "Which audience?" };
      hub.refuseCreate = item => item.requesterOf ? new HubError("unavailable", "Unknown transport outcome.") : null;
      expect((await originateNetworkRequest(deps, binding, input)).state).toBe("unknown");
      withdrawClaimAndWait(work.qitemId, input.requestId);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", claimedAt: null, closureRequiredAt: null });
      hub.refuseCreate = item => item.requesterOf ? new HubError("refused", "The requester is gone.", "requester_gone") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null, claimedAt: null, closureRequiredAt: null });
      expect(lastNote(work.qitemId)).not.toContain("as it was when the question was asked");
    });

    it.each(["the first first", "the second first"] as const)("a withdrawn claim is not revived through a newer refused question (%s)", async order => {
      const { binding, work } = await questioned();
      hub.refuseCreate = input => input.requesterOf ? new HubError("unavailable", "Unknown transport outcome.") : null;
      const first = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "withdrawn-q1", body: "First question" });
      withdrawClaimAndWait(work.qitemId, first.localQitemId);
      const second = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "withdrawn-q2", body: "Second question" });
      const chosen = order === "the first first" ? first : second;
      hub.refuseCreate = input => input.qitemId === chosen.hubQitemId
        ? new HubError("refused", "The requester is gone.", "requester_gone")
        : input.requesterOf ? new HubError("refused", "Not now.") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: order === "the first first" ? second.localQitemId : first.localQitemId, claimedAt: null });
      hub.refuseCreate = input => input.requesterOf ? new HubError("refused", "The requester is gone.", "requester_gone") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null, claimedAt: null, closureRequiredAt: null });
    });

    it("an in-progress state that already had no claim before asking remains in progress", async () => {
      const { binding, work } = await questioned(false);
      repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", state: "in-progress" });
      const wakes = wakesFor(work.qitemId);
      hub.refuseCreate = input => input.requesterOf ? new HubError("refused", "The requester is gone.", "requester_gone") : null;
      await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "unclaimed-progress", body: "Which audience?" });
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "in-progress", blockedOn: null, claimedAt: null });
      expect(wakesFor(work.qitemId)).toEqual(wakes);
    });

    it("a note-only update during the question does not end the original wait", async () => {
      const { binding, work } = await questioned();
      const input = { requesterOf: work.qitemId, requestId: "noted-question", body: "Which audience?" };
      hub.refuseCreate = item => item.requesterOf ? new HubError("unavailable", "Unknown transport outcome.") : null;
      expect((await originateNetworkRequest(deps, binding, input)).state).toBe("unknown");
      repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", transitionNote: "Keep this continuation after the question." });
      const wakes = wakesFor(work.qitemId);
      hub.refuseCreate = item => item.requesterOf ? new HubError("refused", "The requester is gone.", "requester_gone") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "in-progress", blockedOn: null, claimedAt: work.claimedAt });
      expect(wakesFor(work.qitemId)).toEqual(wakes);
      expect(repo.listTransitions(work.qitemId).some(t => t.transitionNote === "Keep this continuation after the question.")).toBe(true);
    });

    it.each(["requester_gone", "qitem_closed"])("a first question the hub refuses (%s) puts in-progress work back in progress with its claim, and stages no wake", async (code) => {
      const { binding, work } = await questioned();
      const wakes = wakesFor(work.qitemId);
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("refused", "The requester's work can't take a question.", code) : null;
      const answer = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-only", body: "Only question" });
      expect(answer.state).toBe("refused");
      expect(answer.message).toContain(`(${code})`);
      expect(repo.getById("qr-only")!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "in-progress", blockedOn: null, claimedAt: work.claimedAt, closureRequiredAt: work.closureRequiredAt });
      expect(lastNote(work.qitemId)).toContain(`refused the requester question qr-only (${code}), so this work is in progress again, as it was when the question was asked`);
      expect(unparks(work.qitemId)).toEqual([]);
      expect(wakesFor(work.qitemId)).toEqual(wakes);
    });

    it("a first question the hub refuses puts pending work back to pending, and stages no wake", async () => {
      const { binding, work } = await questioned(false);
      const wakes = wakesFor(work.qitemId);
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("refused", "The requester is gone.", "requester_gone") : null;
      expect((await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-only", body: "Only question" })).state).toBe("refused");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null, claimedAt: null });
      expect(lastNote(work.qitemId)).toContain("so this work is pending again");
      expect(unparks(work.qitemId)).toEqual([]);
      expect(wakesFor(work.qitemId)).toEqual(wakes);
    });

    it.each([true, false])("a refusal the connector's pass finds later puts the work back the same way, with no wake (claimed=%s)", async (claim) => {
      const { binding, work } = await questioned(claim);
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("unavailable", "The hub couldn't be reached: socket hang up") : null;
      expect((await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-only", body: "Only question" })).state).toBe("unknown");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-only" });
      const wakes = wakesFor(work.qitemId);
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("refused", "The requester's work is closed.", "qitem_closed") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qr-only")!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: claim ? "in-progress" : "pending", blockedOn: null, claimedAt: work.claimedAt });
      expect(lastNote(work.qitemId)).toContain("No answer is coming; the hub's reason is on qr-only.");
      expect(unparks(work.qitemId)).toEqual([]);
      expect(wakesFor(work.qitemId)).toEqual(wakes);
    });

    it.each(["the first first", "the second first"] as const)("two unconfirmed questions refused in either order (%s) put in-progress work back in progress", async (order) => {
      const { binding, work } = await questioned();
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("unavailable", "The hub couldn't be reached: socket hang up") : null;
      const first = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q1", body: "First question" });
      const second = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-q2" });
      const wakes = wakesFor(work.qitemId);
      const refusal = () => new HubError("refused", "The requester is gone.", "requester_gone");
      const refusedFirst = order === "the first first" ? first : second;
      hub.refuseCreate = (input) => input.qitemId === refusedFirst.hubQitemId ? refusal() : input.requesterOf ? new HubError("refused", "Not now.") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById(refusedFirst.localQitemId)!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: order === "the first first" ? "qr-q2" : "qr-q1" });
      hub.refuseCreate = (input) => input.requesterOf ? refusal() : null;
      await runNetworkBindingPass(deps, binding);
      expect([repo.getById("qr-q1")!.state, repo.getById("qr-q2")!.state]).toEqual(["failed", "failed"]);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "in-progress", blockedOn: null, claimedAt: work.claimedAt });
      expect(unparks(work.qitemId)).toEqual([]);
      expect(wakesFor(work.qitemId)).toEqual(wakes);
    });

    it("control: an answered question still releases in-progress work once, with its wake", async () => {
      const { binding, work } = await questioned();
      const sent = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-only", body: "Only question" });
      expect(sent.state).toBe("sent");
      const wakes = wakesFor(work.qitemId);
      Object.assign(hub.items.get(sent.hubQitemId)!, { state: "done", closureReason: "no-follow-on", resolution: "Use the public audience." });
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(unparks(work.qitemId)).toHaveLength(1);
      expect(wakesFor(work.qitemId).filter((id) => !wakes.includes(id))).toEqual([expect.stringMatching(/^wake-intent-blocker-\d+$/)]);
    });

    it("an owner who parks the work elsewhere and then on the question again owns that wait: the refusal releases it once, with its wake, and restores nothing", async () => {
      const { binding, work } = await questioned();
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("unavailable", "The hub couldn't be reached: socket hang up") : null;
      expect((await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-only", body: "Only question" })).state).toBe("unknown");
      await repo.create({ qitemId: "owner-other", sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "Another dependency", nudge: false });
      repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: "owner-other", transitionNote: "Waiting on the other dependency first." });
      repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: "qr-only", transitionNote: "Back to waiting on the question, my call." });
      const wakes = wakesFor(work.qitemId);
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("refused", "The requester is gone.", "requester_gone") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qr-only")!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(repo.listTransitions(work.qitemId).some((t) => t.transitionNote?.includes("as it was when the question was asked"))).toBe(false);
      expect(unparks(work.qitemId)).toHaveLength(1);
      expect(wakesFor(work.qitemId).filter((id) => !wakes.includes(id))).toEqual([expect.stringMatching(/^wake-intent-blocker-\d+$/)]);
    });

    it("a seat whose occupant changed while the question was open gets the work released to pending with one wake, never in progress under a claim it didn't make", async () => {
      const { binding, work } = await questioned();
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("unavailable", "The hub couldn't be reached: socket hang up") : null;
      expect((await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-only", body: "Only question" })).state).toBe("unknown");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-only" });
      // The handover: a new occupant, and the retiree's in-progress claims released. This work is blocked, so none is.
      occupants.set("dev-impl@lab", "gen-2");
      expect(repo.releaseClaimsByGeneration("gen-1")).toBe(0);
      const wakes = wakesFor(work.qitemId);
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("refused", "The requester is gone.", "requester_gone") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qr-only")!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(repo.listTransitions(work.qitemId).some((t) => t.transitionNote?.includes("as it was when the question was asked"))).toBe(false);
      expect(unparks(work.qitemId)).toHaveLength(1);
      expect(wakesFor(work.qitemId).filter((id) => !wakes.includes(id))).toEqual([expect.stringMatching(/^wake-intent-blocker-\d+$/)]);
    });

    it("an earlier question answered meanwhile isn't walked through: the queue releases the work, so the answer reaches it", async () => {
      const { binding, work } = await questioned();
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("unavailable", "The hub couldn't be reached: socket hang up") : null;
      const first = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q1", body: "First question" });
      await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qr-q2", body: "Second question" });
      // The first is created and answered on the hub; the pass reads its answer while the work waits on the second.
      hub.refuseCreate = (input) => input.qitemId === first.hubQitemId ? null : input.requesterOf ? new HubError("refused", "Not now.") : null;
      await runNetworkBindingPass(deps, binding);
      Object.assign(hub.items.get(first.hubQitemId)!, { state: "done", closureReason: "no-follow-on", resolution: "Use the public audience." });
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qr-q1")).toMatchObject({ state: "done", resolution: "Use the public audience." });
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qr-q2" });
      hub.refuseCreate = (input) => input.requesterOf ? new HubError("refused", "The requester is gone.", "requester_gone") : null;
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qr-q2")!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
      expect(unparks(work.qitemId)).toHaveLength(1);
    });

    it("an old hub writes no question, receipt or wait and never tries name-based create", async () => {
      const { binding, work } = await incoming();
      const count = db.prepare("SELECT count(*) AS n FROM queue_items").get();
      await expect(originateNetworkRequest(deps, binding, {
        requesterOf: work.qitemId, requestId: "qitem-question-old", body: "Who is the audience?",
      })).rejects.toMatchObject({ code: "requester_question_unsupported" });
      expect(db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual(count);
      expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
      expect(hub.creates).toBe(0);
      expect(repo.getById(work.qitemId)!.state).toBe("in-progress");
    });

    it.each([false, true])("the HTTP request route forwards requesterOf and the named outcome (supported=%s)", async (supported) => {
      hub.requesterQuestions = supported;
      const { binding, work } = await incoming();
      const app = new Hono();
      app.use("*", async (c, next) => { c.set("rigRepo" as never, new RigRepository(db) as never); c.set("queueRepo" as never, repo as never); await next(); });
      app.route("/api/network", networkRoutes({ home, hubConnect: hub.connect }));
      const request = { requesterOf: work.qitemId, requestId: "route-question", body: "Which audience?", returnRoute: "auto" };
      const res = await app.request(`/api/network/bindings/${binding.id}/requests`, { method: "POST",
        headers: { "content-type": "application/json", "X-OpenRig-Session": "reviewer@lab" }, body: JSON.stringify(request) });
      expect(res.status).toBe(supported ? 201 : 409);
      const response = await res.json();
      expect(response).toMatchObject(supported ? { localQitemId: "route-question", state: "sent" } : { error: "requester_question_unsupported" });
      expect(hub.creates).toBe(supported ? 1 : 0);
      if (!supported) expect(repo.getById("route-question")).toBeNull();
      else {
        const local = repo.getById("route-question")!;
        expect(local).toMatchObject({ sourceSession: "reviewer@lab", returnRouteBasis: "issued" });
        expect(repo.listTransitions("route-question")[0]).toMatchObject({ identityProvenance: "transport:v1" });
        expect(local.returnRoute).toMatch(/^conversation-[a-f0-9]{12}@kernel$/);
        expect(local.tags).toContain("network-requester-question");
        expect(hub.items.get(response.hubQitemId)).toMatchObject({ requesterOf: "hub-work" });
        const retry = await app.request(`/api/network/bindings/${binding.id}/requests`, { method: "POST",
          headers: { "content-type": "application/json", "X-OpenRig-Session": "later-caller@lab" }, body: JSON.stringify(request) });
        expect(retry.status).toBe(201);
        expect(await retry.json()).toMatchObject({ sourceSession: "reviewer@lab", returnRoute: local.returnRoute, returnRouteBasis: "issued" });
        expect(hub.creates).toBe(1);
      }
    });

    it("pins the route by work id, mirrors its wait, and resumes the same work on the explicit answer", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const sent = await originateNetworkRequest(deps, binding, {
        requesterOf: work.qitemId, requestId: "qitem-question", body: "Who is the audience? Ask the person; do not infer it.",
      });
      expect(sent.state).toBe("sent");
      expect(hub.items.get(sent.hubQitemId)).toMatchObject({ requesterOf: "hub-work", destinationSession: PEER });
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "qitem-question", claimedAt: work.claimedAt });
      await runNetworkBindingPass(deps, binding);
      expect(hub.items.get("hub-work")).toMatchObject({ state: "blocked", blockedOn: sent.hubQitemId });
      // An explicit answer fixture for the question's destination. This is not a real person/UI journey.
      expect(hub.items.get(sent.hubQitemId)!.destinationSession).toBe(PEER);
      const connection = await hub.connect("https://hub.example/mcp", "tok");
      await connection.close(sent.hubQitemId, { state: "done", closureReason: "no-follow-on", resolution: "The reader is a first-time event organiser." });
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qitem-question")).toMatchObject({ state: "done", resolution: "The reader is a first-time event organiser." });
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", claimedAt: work.claimedAt });
      expect(hub.items.get("hub-work")!.state).toBe("in-progress");
      expect(runs("hub-work")).toHaveLength(1);
      expect(hub.creates).toBe(1);
    });

    it("recovers a lost create reply with the same question id, never a second question or pickup", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const id = networkHubRequestId(binding, "lost-question");
      hub.loseCreateAnswer.add(id);
      expect((await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "lost-question", body: "Which audience?" })).state).toBe("unknown");
      await runNetworkBindingPass(deps, binding);
      await runNetworkBindingPass(deps, binding);
      expect(hub.creates).toBe(1);
      expect(runs("hub-work")).toHaveLength(1);
      expect(hub.items.get("hub-work")).toMatchObject({ state: "blocked", blockedOn: id });
      expect(hub.items.get("hub-work")!.notes.filter(n => n.startsWith("Picked up"))).toHaveLength(1);
    });

    it("keeps the same question and blocked work across connector restart and binding replacement", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const result = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "rebound-question", body: "Which audience?" });
      await runNetworkBindingPass(deps, binding);
      expect(hub.items.get("hub-work")!.state).toBe("blocked");
      bindings.disconnect(binding.id);
      const replacement = bindings.create({ session: binding.localSession, hubUrl: binding.hubUrl, hubSeat: binding.hubSeat, token: "replacement" });
      await runNetworkBindingPass({ ...deps }, bindings.get(replacement.id)!);
      expect(db.prepare("SELECT binding_id FROM network_receipts WHERE local_qitem_id = ?").get(work.qitemId)).toEqual({ binding_id: replacement.id });
      Object.assign(hub.items.get(result.hubQitemId)!, { state: "done", closureReason: "no-follow-on", resolution: "Person Alex: use the public audience." });
      await runNetworkBindingPass({ ...deps }, bindings.get(replacement.id)!);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", claimedAt: work.claimedAt });
      expect(repo.getById("rebound-question")).toMatchObject({ state: "done", resolution: "Person Alex: use the public audience." });
      expect(runs("hub-work")).toHaveLength(1);
      expect(hub.creates).toBe(1);
    });

    it("rechecks the original work after capability discovery before creating remotely", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      let connects = 0;
      hub.duringConnect = () => {
        if (++connects === 2) repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "canceled", resolution: "No longer needed" });
      };
      const result = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "stopped-question", body: "Which audience?" });
      expect(result.state).toBe("refused");
      expect(hub.creates).toBe(0);
      expect(repo.getById("stopped-question")!.state).toBe("failed");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "done", closureReason: "canceled" });
    });

    it("does not confirm a lost-reply readback that lacks the persisted original-work relation", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const hubId = networkHubRequestId(binding, "unconfirmed-question");
      hub.loseCreateAnswer.add(hubId);
      await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "unconfirmed-question", body: "Which audience?" });
      hub.items.get(hubId)!.requesterOf = null;
      await runNetworkBindingPass(deps, binding);
      expect(db.prepare("SELECT hub_created_at FROM network_requests WHERE local_qitem_id = 'unconfirmed-question'").get()).toEqual({ hub_created_at: null });
      expect(repo.getById("unconfirmed-question")!.state).toBe("blocked");
      expect(hub.creates).toBe(1);
      expect(hub.items.get("hub-work")!.state).toBe("in-progress");
    });

    it("keeps unrelated local waits and private notes off the hub", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      await repo.create({ qitemId: "private-local", sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "private" });
      repo.update({ qitemId: work.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: "private-local", transitionNote: "PRIVATE-NOTE" });
      await runNetworkBindingPass(deps, binding);
      expect(hub.items.get("hub-work")).toMatchObject({ state: "in-progress" });
      expect(hub.items.get("hub-work")!.notes.join(" ")).not.toContain("PRIVATE");
    });

    it("refuses unreachable original requesters without a name fallback and puts the work back in progress", async () => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      hub.seats.delete(PEER);
      const result = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "unreachable-question", body: "Which audience?" });
      expect(result.state).toBe("refused");
      expect(result.message).toContain("requester_unreachable");
      expect(repo.getById("unreachable-question")!.state).toBe("failed");
      // The hub's refusal is definite, so the work is as it was before it asked: in progress, with nothing released.
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "in-progress", blockedOn: null, claimedAt: work.claimedAt });
      expect(repo.listTransitions(work.qitemId).some((t) => t.transitionNote?.startsWith("auto-unparked:"))).toBe(false);
      expect(hub.items.has(result.hubQitemId)).toBe(false);
      expect(hub.creates).toBe(1);
    });

    it.each([true, false])("retains explicit remote waits without copying notes or hidden identities (visible=%s)", async (visible) => {
      const binding = bind();
      const sent = await originateNetworkRequest(deps, bindings.get(binding.id)!, { peer: PEER, requestId: "outgoing-work", body: "Do the work" });
      const local = await repo.create({ qitemId: "local-dependent", sourceSession: "dev-impl@lab", destinationSession: "dev-impl@lab", body: "Wait for it" });
      repo.update({ qitemId: local.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: "outgoing-work" });
      hub.add("remote-question", "PRIVATE QUESTION TEXT");
      Object.assign(hub.items.get("remote-question")!, { requesterOf: sent.hubQitemId, sourceSession: PEER });
      Object.assign(hub.items.get(sent.hubQitemId)!, { state: "blocked", blockedOn: visible ? "remote-question" : null });
      await runNetworkBindingPass(deps, bindings.get(binding.id)!);
      const expected = visible ? { kind: "requester-question", hubQitemId: "remote-question", localQitemId: runs("remote-question")[0]!.qitemId, blockerState: "in-progress" }
        : { kind: "another-request", hubQitemId: null, localQitemId: null, blockerState: null };
      expect(repo.getById("outgoing-work")!.networkWait).toMatchObject(expected);
      expect(repo.getById(local.qitemId)!.waiting!.blocker!.networkWait).toMatchObject(expected);
      const stored = db.prepare("SELECT remote_wait FROM network_requests WHERE local_qitem_id = 'outgoing-work'").get() as { remote_wait: string };
      expect(stored.remote_wait).not.toContain("PRIVATE");
      hub.items.get(sent.hubQitemId)!.state = "in-progress";
      await runNetworkBindingPass(deps, bindings.get(binding.id)!);
      expect(repo.getById("outgoing-work")).not.toHaveProperty("networkWait");
    });

    it.each(["failed", "canceled", "denied"] as const)("a %s question releases the local wait without becoming approval", async (state) => {
      hub.requesterQuestions = true;
      const { binding, work } = await incoming();
      const sent = await originateNetworkRequest(deps, binding, { requesterOf: work.qitemId, requestId: "qitem-not-approved", body: "May I proceed?" });
      Object.assign(hub.items.get(sent.hubQitemId)!, { state, closureReason: state === "failed" ? null : state, resolution: "No approval was given." });
      await runNetworkBindingPass(deps, binding);
      expect(repo.getById("qitem-not-approved")).toMatchObject({ state: state === "failed" ? "failed" : "done", resolution: "No approval was given." });
      if (state !== "failed") expect(repo.getById("qitem-not-approved")!.closureReason).toBe(state);
      expect(repo.getById(work.qitemId)!.state).toBe("pending");
      expect(hub.items.get("hub-work")!.state).toBe("in-progress");
    });
  });

  describe("requests the seat sends through its hub", () => {
    const send = (bindingId: string, requestId: string, body = "Review the release notes", peer = PEER) =>
      originateNetworkRequest(deps, bindings.get(bindingId)!, { peer, requestId, body, summary: "Release notes review" });
    const answer = (hubId: string, fields: Partial<HubItem>) => Object.assign(hub.items.get(hubId)!, fields);
    const outcome = (requestId: string) => db.prepare("SELECT outcome FROM network_requests WHERE local_qitem_id = ?").get(requestId);


    describe("automatic request continuation", () => {
      const continuations = (id: string) => repo.list({ limit: 500 }).filter(item => item.tags?.includes("network-request:" + id));
      const wakes = (id: string) => (db.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ?").all(id) as unknown[]).length;
      beforeEach(() => repo.attachOutbox(new OutboxHandler(db)));

      it("parks one continuation under the bound seat before dispatch, not the caller address", async () => {
        const b = bind();
        hub.afterCreate = () => {
          expect(continuations("qitem-follow")[0]).toMatchObject({ state: "blocked", blockedOn: "qitem-follow", destinationSession: b.localSession });
        };
        const result = await originateNetworkRequest(deps, b, { peer: PEER, requestId: "qitem-follow", body: "Review the notes",
          caller: { sourceSession: "person@external" } });
        const waiting = continuations("qitem-follow");
        expect(waiting).toHaveLength(1);
        expect(waiting[0]).toMatchObject({ sourceSession: OPENRIG_SENDER, destinationSession: b.localSession, state: "blocked", blockedOn: "qitem-follow" });
        expect(result).toMatchObject({ continuationQitemId: waiting[0].qitemId });
        expect(waiting[0].body).toContain("rig queue show qitem-follow");
        expect(waiting[0].body).toContain(result.hubQitemId);
        expect(waiting[0].body).toContain("Original request: qitem-follow");
        expect(waiting[0].body).not.toContain("Review the notes"); // Context is referenced, not copied into a second store.
        expect(waiting[0].summary).not.toMatch(/answer arrived/i);
        expect(wakes(waiting[0].qitemId)).toBe(0);
      });

      it.each(["blocked", "answered"] as const)("scrubbing a request by id leaves no copied request text in its %s continuation", async state => {
        const b = bind(), id = "qitem-scrub-" + state;
        const summary = "private-summary-" + state, body = "private-question-" + state;
        const sent = await originateNetworkRequest(deps, b, { peer: PEER, requestId: id, body, summary });
        const waiting = continuations(id)[0];
        expect(repo.getById(id)?.summary).toContain(summary);
        expect(repo.getById(id)?.body).toContain(body);
        if (state === "answered") {
          answer(sent.hubQitemId, { state: "done", resolution: "The peer finished." });
          await pass(b.id);
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(wakes(waiting.qitemId)).toBe(1);
        }

        const erased = await eraseQueue(db, { scope: { kind: "ids", entries: [{ qitemId: id, action: "scrub" }] }, apply: true });
        expect(erased.complete).toBe(true);
        expect(erased.qitems.map(item => item.qitemId)).toEqual([id]);
        expect(repo.getById(id)).toMatchObject({ body: "", summary: null });
        // The continuation remains useful without the request's text. Its persisted history and wake must not keep a copy either.
        expect(repo.getById(waiting.qitemId)).toMatchObject({ state: state === "blocked" ? "blocked" : "pending" });
        expect(repo.getById(waiting.qitemId)?.body).toContain("rig queue show " + id);
        const tables = ["queue_items", "queue_transitions", "queue_transitions_archive", "events", "outbox_entries", "inbox_entries"];
        const retained = tables.map(table => JSON.stringify(db.prepare(`SELECT * FROM "${table}"`).all())).join("\n");
        expect(retained.includes(summary), "request summary retained after scrub").toBe(false);
        expect(retained.includes(body), "request body retained after scrub").toBe(false);
      });

      it.each(["done", "failed", "canceled"] as const)("an early hub %s wakes once with the actual disposition; retry never reopens a consumed continuation", async state => {
        const b = bind(), id = "qitem-early-" + state;
        hub.afterCreate = hubId => answer(hubId, { state, resolution: state === "done" ? "Use the short notes" : "Unable to continue" });
        const sent = await send(b.id, id);
        await pass(b.id);
        const waiting = continuations(id);
        expect(waiting).toHaveLength(1);
        expect(waiting[0].state).toBe("pending");
        expect(wakes(waiting[0].qitemId)).toBe(1);
        expect(repo.getById(id)).toMatchObject({ state: state === "failed" ? "failed" : "done", resolution: state === "done" ? "Use the short notes" : "Unable to continue" });
        if (state === "canceled") expect(repo.getById(id)?.closureReason).toBe("canceled");
        repo.update({ qitemId: waiting[0].qitemId, actorSession: b.localSession, state: "done", closureReason: "no-follow-on" });
        await send(b.id, id);
        await pass(b.id);
        expect(continuations(id)).toHaveLength(1);
        expect(repo.getById(waiting[0].qitemId)?.state).toBe("done");
        expect(wakes(waiting[0].qitemId)).toBe(1);
        expect(hub.creates).toBe(1);
        expect(sent.hubQitemId).toBe(networkHubRequestId(b, id));
      });

      it("unknown create, rename and restart reuse the original continuation owner and request", async () => {
        const b = bind(), id = "qitem-lost-create";
        hub.loseCreateAnswer.add(networkHubRequestId(b, id));
        await send(b.id, id);
        expect(continuations(id)).toHaveLength(1);
        const waiting = continuations(id)[0];
        expect(waiting.state).toBe("blocked");
        // A later session address does not redirect an already recorded continuation.
        db.prepare("UPDATE sessions SET session_name='new-name@lab' WHERE id='s1'").run();
        const again = await send(b.id, id);
        expect(continuations(id)).toEqual([expect.objectContaining({ qitemId: waiting.qitemId, destinationSession: b.localSession })]);
        answer(again.hubQitemId, { state: "done", resolution: "Checked after restart" });
        await new NetworkConnectorService(deps, { intervalMs: 1000 }).round();
        expect(repo.getById(waiting.qitemId)?.state).toBe("pending");
        expect(wakes(waiting.qitemId)).toBe(1);
        expect(hub.creates).toBe(1);
      });

      it("a local cancellation before hub dispatch wakes the continuation and sends nothing", async () => {
        const b = bind(), id = "qitem-early-cancel";
        hub.duringConnect = () => repo.update({ qitemId: id, actorSession: b.localSession, state: "done", closureReason: "canceled" });
        await send(b.id, id);
        const waiting = continuations(id);
        expect(waiting).toHaveLength(1);
        expect(waiting[0].state).toBe("pending");
        expect(waiting[0].body).toContain("Local cancellation");
        expect(wakes(waiting[0].qitemId)).toBe(1);
        expect(hub.creates).toBe(0);
      });

      it("a dead blocker becomes actionable once without claiming a remote answer", async () => {
        const b = bind(), id = "qitem-dead-request";
        await send(b.id, id);
        const waiting = continuations(id);
        expect(waiting).toHaveLength(1);
        // Simulate a previously committed terminal row whose completion propagation was lost.
        db.prepare("UPDATE queue_items SET state='done', closure_reason='canceled' WHERE qitem_id=?").run(id);
        await pass(b.id);
        await pass(b.id);
        await send(b.id, id);
        expect(repo.getById(waiting[0].qitemId)).toMatchObject({ state: "pending", blockedOn: null });
        expect(wakes(waiting[0].qitemId)).toBe(1);
        expect(hub.items.get(networkHubRequestId(b, id))?.state).toBe("pending");
      });


      it("a full held-message quota does not undo a dead-blocker repair or fail an accepted request", async () => {
        const b = bind(), id = "qitem-dead-quota";
        await send(b.id, id);
        const waiting = continuations(id)[0];
        const outbox = new OutboxHandler(db);
        repo.attachOutbox(outbox);
        repo.attachTransport({ retentionTarget: session => ({ nodeId: b.nodeId, session, occupant: "gen-1", pane: null }),
          send: async () => ({ ok: true, verified: true }) });
        vi.spyOn(outbox, "retain").mockImplementation(() => {
          throw Object.assign(new Error("Held-message quota is full"), { code: "retained_quota_full" });
        });
        db.prepare("UPDATE queue_items SET state='done', closure_reason='canceled' WHERE qitem_id=?").run(id);
        await expect(send(b.id, id)).resolves.toMatchObject({ state: "sent" });
        expect(repo.getById(waiting.qitemId)).toMatchObject({ state: "pending", blockedOn: null });
        expect(repo.getById(waiting.qitemId)?.lastNudgeResult).toMatch(/^failed:wake not retained:/);
        expect(hub.creates).toBe(1);
      });

      it.each([
        ["held", "answer"], ["draft-aware", "answer"],
        ["held", "remote-cancel"], ["draft-aware", "remote-cancel"],
        ["held", "local-cancel"], ["draft-aware", "local-cancel"],
      ] as const)("a full held-message quota keeps a confirmed %s %s and its continuation", async (guard, close) => {
        const b = bind(), id = "quota-" + guard + "-" + close;
        const sent = await send(b.id, id);
        const waiting = continuations(id)[0];
        const outbox = new OutboxHandler(db);
        repo.attachOutbox(outbox);
        const target = { nodeId: b.nodeId, session: b.localSession, occupant: "gen-1", pane: null };
        // Real capacity, with distinct senders: no same-sender coalescing can make room.
        for (let i = 0; i < HELD_QUOTA_COUNT; i++) outbox.retain({
          outboxId: "full-" + i, senderSession: "sender-" + i + "@lab",
          destinationSession: b.localSession, body: "Previously held message " + i,
        }, target);
        const write = vi.fn(async () => ({ ok: true, verified: true }));
        repo.attachTransport({
          ...(guard === "held" ? { retentionTarget: () => target } : { draftAwareTarget: () => target }),
          send: write,
        });
        expect(outbox.heldCount(b.nodeId)).toBe(HELD_QUOTA_COUNT);
        if (close === "local-cancel") {
          repo.update({ qitemId: id, actorSession: b.localSession, state: "done",
            closureReason: "canceled", resolution: "No longer needed" });
        } else {
          answer(sent.hubQitemId, close === "answer"
            ? { state: "done", closureReason: "no-follow-on", resolution: "Confirmed answer" }
            : { state: "canceled", closureReason: "canceled", resolution: "Peer declined" });
          await pass(b.id);
        }
        expect(repo.getById(id)).toMatchObject({ state: "done",
          closureReason: close === "answer" ? "no-follow-on" : "canceled",
          resolution: close === "answer" ? "Confirmed answer" : close === "local-cancel" ? "No longer needed" : "Peer declined" });
        expect(repo.getById(waiting.qitemId)).toMatchObject({ state: "pending", blockedOn: null,
          lastNudgeResult: expect.stringMatching(/^failed:wake not retained:/) });
        expect(repo.findUndelivered({ qitemId: waiting.qitemId })).toHaveLength(1);
        expect(wakes(waiting.qitemId)).toBe(0);
        expect(write).not.toHaveBeenCalled();
        expect(outbox.heldCount(b.nodeId)).toBe(HELD_QUOTA_COUNT);
        // Reconciliation and same-id retry cannot lose the result or invent another continuation/wake.
        await pass(b.id);
        await send(b.id, id);
        expect(continuations(id)).toHaveLength(1);
        expect(repo.getById(waiting.qitemId)?.state).toBe("pending");
        expect(wakes(waiting.qitemId)).toBe(0);
        expect(hub.creates).toBe(1);
        if (close !== "local-cancel") expect(outcome(id)).toEqual({ outcome: close === "answer" ? "done" : "canceled" });
      });

      it.each(["revoked", "disconnected", "unreadable-handoff"] as const)("keeps the continuation blocked when the outcome is %s", async mode => {
        const b = bind(), id = "qitem-unknown-" + mode;
        const sent = await send(b.id, id);
        const waiting = continuations(id)[0];
        if (mode === "revoked") hub.revoked = true;
        if (mode === "disconnected") hub.down = true;
        if (mode === "unreadable-handoff") answer(sent.hubQitemId, { state: "handed-off", successor: null });
        await pass(b.id);
        expect(repo.getById(waiting.qitemId)).toMatchObject({ state: "blocked", blockedOn: id });
        expect(wakes(waiting.qitemId)).toBe(0);
        hub.revoked = false;
        hub.down = false;
        const active = mode === "revoked" ? bindings.create({ session: b.localSession, hubUrl: b.hubUrl, hubSeat: b.hubSeat, token: "tok-2" }) : b;
        answer(sent.hubQitemId, { state: "done", successor: undefined, resolution: "The actual answer" });
        await pass(active.id);
        expect(repo.getById(waiting.qitemId)?.state).toBe("pending");
        expect(wakes(waiting.qitemId)).toBe(1);
      });

      it("a deliberately canceled continuation is never reopened by the answer or a retry", async () => {
        const b = bind(), sent = await send(b.id, "qitem-cancel-wait");
        const waiting = continuations("qitem-cancel-wait")[0];
        repo.update({ qitemId: waiting.qitemId, actorSession: b.localSession, state: "done", closureReason: "canceled" });
        answer(sent.hubQitemId, { state: "done", resolution: "Actual answer" });
        await pass(b.id);
        await send(b.id, "qitem-cancel-wait");
        expect(repo.getById(waiting.qitemId)).toMatchObject({ state: "done", closureReason: "canceled" });
        expect(wakes(waiting.qitemId)).toBe(0);
      });

      it("does not backfill an older settled request on retry", async () => {
        const b = bind(), sent = await send(b.id, "qitem-old-request");
        const waiting = continuations("qitem-old-request")[0];
        // A journal from before this change had no companion. It still has no companion on retry.
        db.prepare("DELETE FROM queue_items WHERE qitem_id=?").run(waiting.qitemId);
        answer(sent.hubQitemId, { state: "done", resolution: "Old answer" });
        await pass(b.id);
        const retry = await send(b.id, "qitem-old-request");
        expect(retry.continuationQitemId).toBeUndefined();
        expect(continuations("qitem-old-request")).toEqual([]);
        expect(hub.creates).toBe(1);
      });


      it.each(["human@kernel", "robin@host"].flatMap(id =>
        ["answer", "local-cancel"].map(close => ({ id, close }))))(
        "r3 person-shaped id $id dispatches and resumes after $close", async ({ id, close }) => {
          humanEntities.push({ entityId: "robin", class: "human", displayName: "Robin", address: "robin@external",
            connectorBindings: [], prefs: { deliveryClass: "A" } });
          const b = bind(), sent = await send(b.id, id);
          expect(sent).toMatchObject({ state: "sent", localQitemId: id });
          const waiting = continuations(id)[0];
          expect(waiting.blockedOn).toBe(`external:network-request-local/${sent.hubQitemId}`);
          await repo.create({ qitemId: "qitem-real-person-gate", sourceSession: b.localSession,
            destinationSession: b.localSession, body: "Wait for the person's decision", nudge: false });
          repo.update({ qitemId: "qitem-real-person-gate", actorSession: b.localSession, state: "blocked",
            blockedOn: id, summary: "Ask the person", evidenceRef: "/fixture/question.md" });
          if (close === "answer") {
            answer(sent.hubQitemId, { state: "done", resolution: "Actual answer" });
            await pass(b.id);
            expect(repo.getById(id)?.resolution).toBe("Actual answer");
          } else {
            db.prepare("UPDATE network_bindings SET state='disconnected' WHERE id=?").run(b.id);
            const contacts = hub.tokens.length;
            repo.update({ qitemId: id, actorSession: b.localSession, state: "canceled" });
            expect(hub.tokens).toHaveLength(contacts);
          }
          expect(repo.getById(waiting.qitemId)?.state).toBe("pending");
          expect(wakes(waiting.qitemId)).toBe(1);
          expect(repo.getById("qitem-real-person-gate")).toMatchObject({ state: "blocked", blockedOn: id });
          expect(hub.creates).toBe(1);
        });

      it("r3 typed external-looking id releases locally while the actual person gate remains blocked", async () => {
        const b = bind(), id = "fold:custom@external";
        const sent = await send(b.id, id);
        const waiting = continuations(id)[0];
        expect(waiting.blockedOn).toBe(`external:network-request-local/${sent.hubQitemId}`);
        await repo.create({ qitemId: "qitem-real-person-gate", sourceSession: b.localSession,
          destinationSession: b.localSession, body: "Wait for the actual person", nudge: false });
        repo.update({ qitemId: "qitem-real-person-gate", actorSession: b.localSession, state: "blocked",
          blockedOn: "human@kernel", summary: "Ask the person", evidenceRef: "/fixture/question.md" });
        db.prepare("UPDATE network_bindings SET state='disconnected' WHERE id=?").run(b.id);
        const contacts = hub.tokens.length;
        repo.update({ qitemId: id, actorSession: b.localSession, state: "canceled" });
        expect(repo.getById(waiting.qitemId)?.state).toBe("pending");
        expect(wakes(waiting.qitemId)).toBe(1);
        expect(repo.getById("qitem-real-person-gate")).toMatchObject({ state: "blocked", blockedOn: "human@kernel" });
        expect(hub.tokens).toHaveLength(contacts);
        expect(hub.creates).toBe(1);
      });

      it.each(["external:custom", "fold:custom", "auth:custom"])("keeps request id %s and releases its recorded continuation", async id => {
        const b = bind(), sent = await send(b.id, id);
        answer(sent.hubQitemId, { state: "done", resolution: "Actual answer" });
        await pass(b.id);
        await pass(b.id);
        const waiting = continuations(id)[0];
        expect(waiting.state).toBe("pending");
        expect(wakes(waiting.qitemId)).toBe(1);
        expect(repo.getById(id)?.resolution).toBe("Actual answer");
      });

      it.each(["external:custom", "fold:custom", "auth:custom"].flatMap(id =>
        ["ended", "unavailable"].map(connection => ({ id, connection }))))(
        "r1 local cancel of $id wakes without the $connection binding or hub", async ({ id, connection }) => {
          const b = bind();
          await send(b.id, id);
          const waiting = continuations(id)[0];
          // A literal typed gate with the same spelling still belongs to its own resolver.
          await repo.create({ qitemId: "qitem-unrelated-gate", sourceSession: b.localSession,
            destinationSession: b.localSession, body: "Wait for the actual gate", nudge: false });
          repo.update({ qitemId: "qitem-unrelated-gate", actorSession: b.localSession, state: "blocked", blockedOn: id });
          if (connection === "ended") db.prepare("UPDATE network_bindings SET state='disconnected' WHERE id=?").run(b.id);
          else hub.down = true;
          const contacts = hub.tokens.length;
          repo.update({ qitemId: id, actorSession: b.localSession, state: "canceled" });
          expect(repo.getById(waiting.qitemId)?.state).toBe("pending");
          expect(wakes(waiting.qitemId)).toBe(1);
          expect(repo.getById("qitem-unrelated-gate")?.state).toBe("blocked");
          expect(hub.tokens).toHaveLength(contacts);
          expect(hub.creates).toBe(1);
        });

      it("r1 bare fold prefix is a supported request id, not a malformed park", async () => {
        const b = bind(), sent = await send(b.id, "fold:");
        expect(sent.localQitemId).toBe("fold:");
        expect(repo.getById("fold:")?.state).toBe("blocked");
        expect(continuations("fold:")[0].blockedOn).not.toBe("fold:");
        expect(hub.creates).toBe(1);
      });

      it.each(["done", "canceled", "reblocked"])("r1 typed-id local close preserves a %s continuation", async disposition => {
        const b = bind(), id = "fold:keep";
        await send(b.id, id);
        const waiting = continuations(id)[0];
        if (disposition === "reblocked") {
          await repo.create({ qitemId: "qitem-another-wait", sourceSession: b.localSession,
            destinationSession: b.localSession, body: "Another dependency", nudge: false });
          repo.update({ qitemId: waiting.qitemId, actorSession: b.localSession,
            state: "blocked", blockedOn: "qitem-another-wait" });
        } else repo.update({ qitemId: waiting.qitemId, actorSession: b.localSession,
          state: disposition as "done" | "canceled", ...(disposition === "done" ? { closureReason: "no-follow-on" } : {}) });
        const before = repo.getById(waiting.qitemId);
        repo.update({ qitemId: id, actorSession: b.localSession, state: "canceled" });
        expect(repo.getById(waiting.qitemId)).toMatchObject({ state: before!.state, blockedOn: before!.blockedOn });
        expect(wakes(waiting.qitemId)).toBe(0);
      });

      it("r1 retry describes a deliberately reblocked continuation truthfully", async () => {
        const b = bind(), id = "qitem-reblocked-hint";
        await send(b.id, id);
        const waiting = continuations(id)[0];
        await repo.create({ qitemId: "qitem-other-purpose", sourceSession: b.localSession,
          destinationSession: b.localSession, body: "Another purpose", nudge: false });
        repo.update({ qitemId: waiting.qitemId, actorSession: b.localSession,
          state: "blocked", blockedOn: "qitem-other-purpose" });
        const reply = await send(b.id, id);
        expect(reply.message).toContain("qitem-other-purpose");
        expect(reply.message).not.toContain("wakes that seat when the local request finishes");
      });

      it.each([
        ["done", null, "Answered"], ["canceled", null, "Canceled"],
        ["denied", null, "Refused"], ["failed", null, "Failed"],
        ["done", "canceled", "Canceled"], ["done", "denied", "Refused"],
      ] as const)("r1 closing note names %s/%s as %s", async (state, closureReason, label) => {
        const b = bind(), id = "qitem-outcome";
        const sent = await send(b.id, id);
        answer(sent.hubQitemId, { state, closureReason, resolution: "The peer's words." });
        await pass(b.id);
        const local = repo.getById(id)!;
        expect(repo.closingTransition(id, local.state)?.transitionNote).toMatch(new RegExp("^" + label + " (by|at) "));
        expect(local.summary).toMatch(new RegExp("^" + label + ": "));
        expect(local.resolution).toBe("The peer's words.");
        expect(wakes(continuations(id)[0].qitemId)).toBe(1);
      });

      it("r1 a continuation notification error still delivers the committed recovery wake", async () => {
        const b = bind(), id = "qitem-notify-recovery";
        await send(b.id, id);
        const waiting = continuations(id)[0];
        db.prepare("UPDATE queue_items SET state='done', closure_reason='canceled' WHERE qitem_id=?").run(id);
        const notify = vi.spyOn(repo, "notifyCommitted").mockImplementation(() => { throw new Error("fixture subscriber failure"); });
        const delivery = vi.spyOn(repo, "deliverWakeForSuccessor");
        try {
          const retried = await send(b.id, id);
          expect(retried.localQitemId).toBe(id);
          expect(repo.getById(waiting.qitemId)?.state).toBe("pending");
          expect(wakes(waiting.qitemId)).toBe(1);
          expect(delivery).toHaveBeenCalledWith(waiting.qitemId, waiting.destinationSession, undefined, OPENRIG_SENDER);
        } finally { notify.mockRestore(); delivery.mockRestore(); }
      });

      it("a transport restart drains the one retained wake to the recorded seat", async () => {
        const b = bind();
        db.prepare("INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES (?, ?, ?, ?)").run("terminal", b.nodeId, b.localSession, "%1");
        const sent = await send(b.id, "qitem-stopped-seat");
        const waiting = continuations("qitem-stopped-seat")[0];
        answer(sent.hubQitemId, { state: "done", resolution: "Read after restart" });
        await pass(b.id);
        const delivered: string[] = [];
        const recovering = new QueueRepository(db, new EventBus(db), { validateRig: () => true,
          loadHumanRegistry: () => ({ ok: true, entities: [] }), resolveOccupantGeneration: session => occupants.get(session) ?? null });
        recovering.attachOutbox(new OutboxHandler(db));
        recovering.attachTransport({ send: async (session, text) => { delivered.push(session + "\n" + text); return { ok: true, verified: true }; } });
        const drain = await recovering.drainPendingWakeIntents();
        await recovering.drainPendingWakeIntents();
        expect(delivered, JSON.stringify({ drain, entries: db.prepare("SELECT outbox_id, delivery_state, guard_delivery FROM outbox_entries WHERE audit_pointer=?").all(waiting.qitemId), last: recovering.getById(waiting.qitemId)?.lastNudgeResult })).toHaveLength(1);
        expect(delivered[0]).toContain(waiting.qitemId);
        expect(delivered[0]).toContain(b.localSession);
      });

      it("a protected receiver retains the ordinary wake without typing or activating it", async () => {
        const b = bind(), delivered = vi.fn(async () => ({ ok: true, verified: true }));
        repo.attachTransport({ retentionTarget: session => ({ nodeId: b.nodeId, session, occupant: "gen-1", pane: null }), send: delivered });
        const sent = await send(b.id, "qitem-protected-seat");
        answer(sent.hubQitemId, { state: "done", resolution: "Actual answer" });
        await pass(b.id);
        await new Promise<void>(resolve => setImmediate(resolve));
        const waiting = continuations("qitem-protected-seat")[0];
        expect(waiting.state).toBe("pending");
        expect(wakes(waiting.qitemId)).toBe(1);
        expect(delivered).not.toHaveBeenCalled();
      });


      it("an erased pre-dispatch request makes the continuation actionable with an unknown outcome", async () => {
        const b = bind(), id = "qitem-erased-before-send";
        hub.duringConnect = () => { db.prepare("UPDATE queue_items SET body='' WHERE qitem_id=?").run(id); };
        const sent = await send(b.id, id);
        const waiting = continuations(id)[0];
        expect(sent.state).toBe("unknown");
        expect(waiting.state).toBe("pending");
        expect(repo.listTransitions(waiting.qitemId).at(-1)?.transitionNote).toContain("text is gone");
        expect(wakes(waiting.qitemId)).toBe(1);
        expect(hub.creates).toBe(0);
        await pass(b.id);
        expect(wakes(waiting.qitemId)).toBe(1);
      });

      it("a continuation write failure rolls back request, journal and wait before any dispatch", async () => {
        const b = bind(), create = repo.createWithinTransaction.bind(repo);
        vi.spyOn(repo, "createWithinTransaction").mockImplementation(input => {
          if (input.tags?.includes("network-request:qitem-wait-write")) throw Object.assign(new Error("disk failed"), { code: "SQLITE_IOERR" });
          return create(input);
        });
        await expect(send(b.id, "qitem-wait-write")).rejects.toMatchObject({ code: "local_request_failed" });
        expect(repo.getById("qitem-wait-write")).toBeNull();
        expect(continuations("qitem-wait-write")).toEqual([]);
        expect(outcome("qitem-wait-write")).toBeUndefined();
        expect(hub.creates).toBe(0);
      });
    });

    describe("pre-receipt local write failure", () => {
      let other: Database.Database;
      beforeEach(() => {
        const file = join(home, "concurrent.sqlite");
        writeFileSync(file, db.serialize());
        db.close();
        db = new Database(file, { timeout: 25 });
        db.pragma("journal_mode = WAL");
        db.exec("CREATE TABLE fixture_clock (n INTEGER); INSERT INTO fixture_clock VALUES (0)");
        other = new Database(file, { timeout: 25 });
        repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }),
          resolveOccupantGeneration: (session) => occupants.get(session) ?? null });
        bindings = new NetworkBindingStore(db, home);
        deps = { ...deps, db, queueRepo: repo, bindings };
      });
      afterEach(() => other.close());

      // A stored item from the old create-before-block path, before any network receipt existed.
      const legacy = async (id: string) => {
        const binding = bind(), hubId = networkHubRequestId(binding, id);
        await repo.create({ qitemId: id, sourceSession: binding.localSession, destinationSession: OPENRIG_SENDER,
          body: "To " + PEER + " through the network hub https://hub.example/mcp, as " + PARTICIPANT + " (hub item " + hubId + ").\n\nReview the release notes\n\n---\nWhen the hub item closes, OpenRig closes this item with its answer and says who gave it. Read it with rig queue show " + id + ".",
          tags: ["network-binding:" + binding.id, "network-peer:" + PEER, "network-hub-item:" + hubId, "network-direction:outbound"], nudge: false });
        return binding;
      };

      // This is a real WAL snapshot conflict, not an error object standing in for SQLite.
      const conflict = (id: string, count: number, close?: "done" | "canceled") => {
        const codes: string[] = [], reads: number[] = [];
        const target = repo as any;
        const update = target.updateInTransactionalContext.bind(repo);
        vi.spyOn(target, "updateInTransactionalContext").mockImplementation((input: any, ...rest: any[]) => {
          if (input.qitemId === id && reads.length < count) {
            expect(db.inTransaction).toBe(true);
            reads.push((db.prepare("SELECT n FROM fixture_clock").get() as { n: number }).n);
            other.prepare("UPDATE fixture_clock SET n = n + 1").run();
            if (close) other.prepare("UPDATE queue_items SET state=?, closure_reason=? WHERE qitem_id=?")
              .run(close, close === "done" ? "no-follow-on" : "canceled", id);
            try { return update(input, ...rest); }
            catch (error) { codes.push((error as { code: string }).code); throw error; }
          }
          return update(input, ...rest);
        });
        return { codes, reads };
      };

      it("retries a real pre-receipt BUSY_SNAPSHOT from a fresh transaction, then finds a lost hub reply by the same id", async () => {
        const b = await legacy("pre-snapshot"), race = conflict("pre-snapshot", 1);
        const hubId = networkHubRequestId(b, "pre-snapshot");
        hub.loseCreateAnswer.add(hubId);
        expect(await send(b.id, "pre-snapshot")).toMatchObject({ state: "unknown", hubQitemId: hubId });
        expect(race.codes).toEqual(["SQLITE_BUSY_SNAPSHOT"]);
        expect(db.inTransaction).toBe(false);
        expect(repo.getById("pre-snapshot")).toMatchObject({ state: "blocked", blockedOn: networkRequestBlocker(hubId) });
        expect(hub.creates).toBe(1);
        await pass(b.id);
        expect(hub.creates).toBe(1);
        expect((await send(b.id, "pre-snapshot")).state).toBe("sent");
        expect(db.prepare("SELECT count(*) AS n FROM network_requests WHERE local_qitem_id=?").get("pre-snapshot")).toEqual({ n: 1 });
        expect(hub.items.size).toBe(1);
      });

      it("bounds repeated snapshot conflicts, reports a same-id retry, and succeeds when that local conflict ends", async () => {
        const b = await legacy("pre-exhausted"), race = conflict("pre-exhausted", 99);
        await expect(send(b.id, "pre-exhausted")).rejects.toMatchObject({
          code: "local_request_failed", status: 503, message: expect.stringContaining("same id"),
        });
        expect(race.codes).toEqual(["SQLITE_BUSY_SNAPSHOT", "SQLITE_BUSY_SNAPSHOT", "SQLITE_BUSY_SNAPSHOT"]);
        expect(race.reads).toEqual([0, 1, 2]); // An UPDATE retry inside the stale snapshot would keep seeing zero.
        expect(db.inTransaction).toBe(false);
        expect(outcome("pre-exhausted")).toBeUndefined();
        expect(hub.creates).toBe(0);
        vi.restoreAllMocks();
        expect((await send(b.id, "pre-exhausted")).state).toBe("sent");
        expect(hub.creates).toBe(1);
      });

      it.each(["done", "canceled"] as const)("a %s during the rolled-back attempt stops same-id recovery", async state => {
        const b = await legacy("pre-closed"), race = conflict("pre-closed", 1, state);
        await expect(send(b.id, "pre-closed")).rejects.toMatchObject({ code: "request_id_reused" });
        expect(race.codes).toEqual(["SQLITE_BUSY_SNAPSHOT"]);
        expect(repo.getById("pre-closed")!.state).toBe(state);
        expect(outcome("pre-closed")).toBeUndefined();
        expect(hub.creates).toBe(0);
      });

      it("an initial receipt read error returns safe same-id retry advice before any write or hub create", async () => {
        const b = bind(), prepare = db.prepare.bind(db);
        const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
          const statement = prepare(sql);
          if (sql === "SELECT * FROM network_requests WHERE local_qitem_id = ?") vi.spyOn(statement, "get").mockImplementation(() => {
            throw Object.assign(new Error("fixture: receipt read failed"), { code: "SQLITE_IOERR" });
          });
          return statement;
        }) as any);
        const app = new Hono();
        app.use("*", async (c, next) => { c.set("rigRepo" as never, new RigRepository(db) as never); c.set("queueRepo" as never, repo as never); await next(); });
        app.route("/api/network", networkRoutes({ home, hubConnect: hub.connect }));
        const request = () => app.request("/api/network/bindings/" + b.id + "/requests", { method: "POST",
          headers: { "content-type": "application/json", "X-OpenRig-Session": b.localSession },
          body: JSON.stringify({ peer: PEER, requestId: "pre-read", body: "Review the release notes" }) });
        const failed = await request();
        expect(failed.status).toBe(503);
        expect(await failed.json()).toMatchObject({ error: "local_request_failed",
          message: expect.stringContaining("Safe to retry with the same id (--id pre-read)") });
        expect(repo.getById("pre-read")).toBeNull();
        expect(outcome("pre-read")).toBeUndefined();
        expect(hub.creates).toBe(0);
        spy.mockRestore();
        const retry = await request();
        expect(retry.status).toBe(201);
        expect(await retry.json()).toMatchObject({ state: "sent", localQitemId: "pre-read" });
        expect(db.prepare("SELECT count(*) AS n FROM network_requests WHERE local_qitem_id=?").get("pre-read")).toEqual({ n: 1 });
        expect(hub.creates).toBe(1);
      });

      it.each([false, true])("a post-commit notification failure still reaches the hub and returns the request id (hub down: %s)", async down => {
        const b = bind();
        hub.down = down;
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(repo, "notifyCommitted").mockImplementationOnce(events => {
          expect(db.inTransaction).toBe(false);
          expect(repo.getById("post-notify")!.state).toBe("blocked");
          expect(outcome("post-notify")).toEqual({ outcome: null });
          expect(events.length).toBeGreaterThan(0);
          throw new Error("fixture: notification read failed");
        });
        const sent = await send(b.id, "post-notify");
        expect(sent).toMatchObject({ localQitemId: "post-notify", hubQitemId: networkHubRequestId(b, "post-notify"),
          state: down ? "unknown" : "sent", message: expect.stringContaining("Notification of this recorded request failed") });
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("post-notify"), expect.objectContaining({ message: "fixture: notification read failed" }));
        if (!down) expect(hub.items.get(sent.hubQitemId)!.body).toBe("Review the release notes");
        hub.down = false;
        expect((await send(b.id, "post-notify")).state).toBe("sent");
        expect(hub.items.size).toBe(1);
        expect(db.prepare("SELECT count(*) AS n FROM network_requests WHERE local_qitem_id=?").get("post-notify")).toEqual({ n: 1 });
      });

      it.each([false, true])("a legacy fragment-header orphan is absorbed only with unchanged request text (changed: %s)", async changed => {
        const first = bind();
        bindings.disconnect(first.id);
        const b = bindings.create({ session: first.localSession, hubUrl: "https://hub.example/mcp?key=pasted-key#frag=pasted", hubSeat: PARTICIPANT, token: "tok-f" });
        const id = "pre-fragment", hubId = networkHubRequestId(b, id);
        await repo.create({ qitemId: id, sourceSession: b.localSession, destinationSession: OPENRIG_SENDER,
          body: "To " + PEER + " through the network hub https://hub.example/mcp#frag=pasted (query hidden), as " + PARTICIPANT + " (hub item " + hubId + ").\n\n"
            + (changed ? "Different request" : "Review the release notes") + "\n\n---\nWhen the hub item closes, OpenRig closes this item with its answer and says who gave it. Read it with rig queue show " + id + ".",
          nudge: false });
        if (changed) {
          await expect(send(b.id, id)).rejects.toMatchObject({ code: "request_id_reused" });
          expect(outcome(id)).toBeUndefined();
          expect(hub.creates).toBe(0);
        } else {
          expect(await send(b.id, id)).toMatchObject({ state: "sent", localQitemId: id });
          expect(hub.items.get(hubId)!.body).toBe("Review the release notes");
          expect(repo.getById(id)!.body).toContain("#frag=pasted (query hidden)");
        }
      });

      it("a failed receipt insert rolls back the new local item and its events, then the same id succeeds", async () => {
        const b = bind(), prepare = db.prepare.bind(db);
        const notify = vi.spyOn(EventBus.prototype, "notifySubscribers");
        const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
          const statement = prepare(sql);
          if (/INSERT INTO network_requests/.test(sql)) vi.spyOn(statement, "run").mockImplementation(() => {
            throw Object.assign(new Error("fixture: receipt disk write failed"), { code: "SQLITE_IOERR" });
          });
          return statement;
        }) as any);
        await expect(send(b.id, "pre-atomic")).rejects.toMatchObject({ code: "local_request_failed", status: 503 });
        expect(repo.getById("pre-atomic")).toBeNull();
        expect(repo.listTransitions("pre-atomic")).toEqual([]);
        expect(db.prepare("SELECT count(*) AS n FROM events WHERE json_extract(payload, '$.qitemId')=?").get("pre-atomic")).toEqual({ n: 0 });
        expect(notify).not.toHaveBeenCalled();
        expect(outcome("pre-atomic")).toBeUndefined();
        expect(hub.creates).toBe(0);
        spy.mockRestore();
        expect((await send(b.id, "pre-atomic")).state).toBe("sent");
        expect(hub.creates).toBe(1);
      });

      it("the HTTP route returns a safe same-id retry after exhausted local snapshot conflicts", async () => {
        const b = await legacy("pre-http"), race = conflict("pre-http", 99);
        const app = new Hono();
        app.use("*", async (c, next) => { c.set("rigRepo" as never, new RigRepository(db) as never); c.set("queueRepo" as never, repo as never); await next(); });
        app.route("/api/network", networkRoutes({ home, hubConnect: hub.connect }));
        const request = () => app.request("/api/network/bindings/" + b.id + "/requests", { method: "POST",
          headers: { "content-type": "application/json", "X-OpenRig-Session": b.localSession },
          body: JSON.stringify({ peer: PEER, requestId: "pre-http", body: "Review the release notes" }) });
        const failed = await request();
        expect(failed.status).toBe(503);
        expect(await failed.json()).toMatchObject({ error: "local_request_failed",
          message: expect.stringContaining("Safe to retry with the same id (--id pre-http)") });
        expect(race.codes).toHaveLength(3);
        expect(hub.creates).toBe(0);
        vi.restoreAllMocks();
        const retry = await request();
        expect(retry.status).toBe(201);
        expect(await retry.json()).toMatchObject({ state: "sent", localQitemId: "pre-http", hubQitemId: networkHubRequestId(b, "pre-http") });
        expect(hub.creates).toBe(1);
      });

      it("a new request retries a real snapshot conflict before creation without leaking a partial item", async () => {
        const b = bind(), create = repo.createWithinTransaction.bind(repo), codes: string[] = [];
        let raced = false;
        vi.spyOn(repo, "createWithinTransaction").mockImplementation(input => {
          if (input.qitemId === "pre-new" && !raced) {
            raced = true;
            expect(db.inTransaction).toBe(true);
            other.prepare("UPDATE fixture_clock SET n=n+1").run();
            try { return create(input); } catch (error) { codes.push((error as any).code); throw error; }
          }
          return create(input);
        });
        expect((await send(b.id, "pre-new")).state).toBe("sent");
        expect(codes).toEqual(["SQLITE_BUSY_SNAPSHOT"]);
        expect(db.prepare("SELECT count(*) AS n FROM queue_items WHERE qitem_id=?").get("pre-new")).toEqual({ n: 1 });
        expect(db.prepare("SELECT count(*) AS n FROM network_requests WHERE local_qitem_id=?").get("pre-new")).toEqual({ n: 1 });
        expect(repo.listTransitions("pre-new").filter(x => x.state === "pending")).toHaveLength(1);
        expect(hub.creates).toBe(1);
      });

      it("a pre-receipt retry keeps the original caller and exact body", async () => {
        const b = await legacy("pre-identity");
        await expect(originateNetworkRequest(deps, b, { peer: PEER, requestId: "pre-identity", body: "Review the release notes",
          caller: { sourceSession: "other@lab" } })).rejects.toMatchObject({ code: "request_id_reused" });
        await expect(send(b.id, "pre-identity", "Changed instruction")).rejects.toMatchObject({ code: "request_id_reused" });
        expect(hub.creates).toBe(0);
        expect(outcome("pre-identity")).toBeUndefined();
      });
    });

    it("a create whose answer was lost is found by its id on the next pass: one hub item, and its answer closes the local item", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-1");
      hub.loseCreateAnswer.add(hubId);
      expect(await send(b.id, "req-1")).toMatchObject({ localQitemId: "req-1", hubQitemId: hubId, peer: PEER, state: "unknown" });
      // Recorded first, from the seat to OpenRig, parked on the hub item.
      const local = repo.getById("req-1")!;
      expect(local).toMatchObject({ sourceSession: b.localSession, destinationSession: OPENRIG_SENDER, state: "blocked", blockedOn: networkRequestBlocker(hubId) });
      expect(local.tags).toEqual(expect.arrayContaining([`network-hub-item:${hubId}`, `network-peer:${PEER}`, "network-direction:outbound"]));
      expect(hub.creates).toBe(1);
      await pass(b.id);
      expect(hub.creates).toBe(1);
      expect(repo.getById("req-1")!.state).toBe("blocked");
      answer(hubId, { state: "done", closureReason: "no-follow-on", resolution: "Two typos; otherwise fine." });
      await pass(b.id);
      expect(repo.getById("req-1")).toMatchObject({ state: "done", closureReason: "no-follow-on", resolution: "Two typos; otherwise fine." });
      expect(repo.listTransitions("req-1").at(-1)!.transitionNote).toBe(`Answered by ${PEER} via network hub https://hub.example/mcp (hub item ${hubId}).`);
      expect(outcome("req-1")).toEqual({ outcome: "done" });
      await pass(b.id);
      expect(hub.creates).toBe(1);
      expect([...hub.items.values()].filter((item) => item.destinationSession === PEER)).toHaveLength(1);
    });

    it("a create that never reached the hub is created on the next pass under the same id", async () => {
      const b = bind();
      hub.down = true;
      expect((await send(b.id, "req-7")).state).toBe("unknown");
      expect(hub.creates).toBe(0);
      hub.down = false;
      await pass(b.id);
      expect(hub.creates).toBe(1);
      expect(hub.items.get(networkHubRequestId(b, "req-7"))).toMatchObject({ destinationSession: PEER, body: "Review the release notes" });
      await pass(b.id);
      expect(hub.creates).toBe(1);
    });

    it("the same request id with another request is refused and sends nothing; the same request returns where it stands", async () => {
      const b = bind();
      const sent = await send(b.id, "req-2");
      expect(sent.state).toBe("sent");
      // First-send and retry name the same ordinary seat-owned continuation.
      expect(sent.message).toContain("OpenRig attempts to wake that seat when the local request finishes");
      await expect(send(b.id, "req-2", "Something else entirely")).rejects.toMatchObject({ code: "request_id_reused", status: 409 });
      expect(await send(b.id, "req-2")).toMatchObject({ state: "sent", continuationQitemId: sent.continuationQitemId });
      expect(hub.creates).toBe(1);
      expect(repo.getById("req-2")!.body).toContain("Review the release notes");
      // An id that already names another local item is refused too.
      hub.add("hub-in");
      await pass(b.id);
      const [inbound] = runs("hub-in");
      await expect(send(b.id, inbound!.qitemId)).rejects.toMatchObject({ code: "request_id_reused" });
      expect(hub.creates).toBe(1);
    });

    // The wait the help teaches: a row of the seat's own, parked on the request item. Parked first, the answer wakes it.
    // Parked after the answer, nothing will, which is why the help says to check the request once after the park.
    it("a row parked on a request wakes when the answer lands; parked after the answer it never would, and the retry says so", async () => {
      const b = bind();
      const park = (row: string, on: string) =>
        repo.update({ qitemId: row, actorSession: b.localSession, state: "blocked", blockedOn: on, transitionNote: "waiting for the answer" });
      const waitRow = async (id: string) => { await repo.create({ qitemId: id, sourceSession: b.localSession, destinationSession: b.localSession, body: "Report the answer", nudge: false }); };

      expect((await send(b.id, "req-8")).state).toBe("sent");
      await waitRow("req-8-wait");
      park("req-8-wait", "req-8");
      answer(networkHubRequestId(b, "req-8"), { state: "done", closureReason: "no-follow-on", resolution: "Looks fine." });
      await pass(b.id);
      expect(repo.getById("req-8")!.state).toBe("done");
      expect(repo.getById("req-8-wait")).toMatchObject({ state: "pending", blockedOn: null });

      expect((await send(b.id, "req-9")).state).toBe("sent");
      answer(networkHubRequestId(b, "req-9"), { state: "done", closureReason: "no-follow-on", resolution: "Looks fine." });
      await pass(b.id);
      // The same-id retry of an answered request no longer invites a park.
      const again = await send(b.id, "req-9");
      expect(again).toMatchObject({ state: "sent", message: expect.stringContaining("It has closed; read its actual disposition with rig queue show req-9.") });
      expect(again.message).not.toContain("park a row");
      // Parked too late: the completion has already passed, and block refuses the closed request item whatever its id.
      await waitRow("req-9-wait");
      expect(() => park("req-9-wait", "req-9")).toThrow(expect.objectContaining({ code: "blocker_not_live" }));
      await pass(b.id);
      expect(repo.getById("req-9-wait")).toMatchObject({ state: "pending", blockedOn: null });
      // A qitem-shaped request id is refused the same way.
      const shaped = "qitem-20000101000000-00000009";
      expect((await send(b.id, shaped)).state).toBe("sent");
      answer(networkHubRequestId(b, shaped), { state: "done", closureReason: "no-follow-on", resolution: "Looks fine." });
      await pass(b.id);
      await waitRow(`${shaped}-wait`);
      expect(() => park(`${shaped}-wait`, shaped)).toThrow(expect.objectContaining({ code: "blocker_not_live" }));
    });

    it("a peer the hub doesn't know closes the request failed with the hub's words, and nothing more is read", async () => {
      const b = bind();
      const sent = await send(b.id, "req-3", "Review the release notes", PEER.replace(/^sam/, "kim"));
      expect(sent.state).toBe("refused");
      expect(repo.getById("req-3")).toMatchObject({ state: "failed" });
      expect(repo.getById("req-3")!.resolution).toContain("destination_not_found");
      expect(outcome("req-3")).toEqual({ outcome: "refused" });
      await pass(b.id);
      expect(hub.creates).toBe(1);
    });

    it("a revoked binding leaves its open request open and says once that its answer can't be read here; a new binding brings the answer back", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-4");
      expect((await send(b.id, "req-4")).state).toBe("sent");
      hub.revoked = true;
      expect((await pass(b.id)).error).toBe("revoked");
      const ended = () => repo.listTransitions("req-4").filter((t) => t.transitionNote?.startsWith("The network binding this request was sent through has ended"));
      expect(ended()).toHaveLength(1);
      expect(repo.getById("req-4")!.state).toBe("blocked");
      expect(outcome("req-4")).toEqual({ outcome: null });
      hub.revoked = false;
      const again = bindings.create({ session: b.localSession, hubUrl: b.hubUrl, hubSeat: b.hubSeat, token: "tok-2" });
      answer(hubId, { state: "done", closureReason: "no-follow-on", resolution: "Looks good." });
      await pass(again.id);
      expect(repo.getById("req-4")).toMatchObject({ state: "done", resolution: "Looks good." });
      expect(ended()).toHaveLength(1);
    });

    it("a hub item handed on to one this participant can't read isn't an answer: the request stays open, said once; a readable successor's answer closes it", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-5");
      await send(b.id, "req-5");
      answer(hubId, { state: "handed-off", successor: null });
      await pass(b.id);
      await pass(b.id);
      expect(repo.getById("req-5")!.state).toBe("blocked");
      expect(repo.listTransitions("req-5").filter((t) => t.transitionNote?.startsWith("The hub item was handed off to an item this connection can't read"))).toHaveLength(1);
      const next = PEER.replace(/^sam/, "lee");
      hub.add("hub-next", "Review the release notes", next);
      answer("hub-next", { state: "done", closureReason: "no-follow-on", resolution: "Done by the next seat." });
      answer(hubId, { successor: "hub-next" });
      await pass(b.id);
      expect(repo.getById("req-5")).toMatchObject({ state: "done", resolution: "Done by the next seat." });
      expect(repo.listTransitions("req-5").at(-1)!.transitionNote).toBe(`Answered by ${next} via network hub https://hub.example/mcp (hub item hub-next).`);
    });

    it("peers reads the team for the participant's rig, and the routes send a request as the seat's participant", async () => {
      const b = bind();
      expect(await listNetworkPeers(deps, b)).toMatchObject({ bindingId: b.id, hubSeat: PARTICIPANT, team: { seats: [{ session: PEER }] } });
      expect(hub.teamCalls).toEqual([PARTICIPANT.slice(PARTICIPANT.indexOf("@") + 1)]);
      const app = new Hono();
      app.use("*", async (c, next) => { c.set("rigRepo" as never, new RigRepository(db) as never); c.set("queueRepo" as never, repo as never); await next(); });
      app.route("/api/network", networkRoutes({ home, hubConnect: hub.connect }));
      const peers = await app.request(`/api/network/bindings/${b.id}/peers`);
      expect(peers.status).toBe(200);
      const res = await app.request(`/api/network/bindings/${encodeURIComponent(b.localSession)}/requests`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ peer: PEER, requestId: "req-6", body: "Review the release notes" }) });
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ localQitemId: "req-6", hubQitemId: networkHubRequestId(b, "req-6"), peer: PEER, state: "sent" });
      expect(hub.tokens.at(-1)).toBe("tok-1");
    });

    it("a hub handoff-and-complete (done, handed_off_to) is a handoff, not an answer: its successor's answer closes the request", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-8");
      await send(b.id, "req-8");
      answer(hubId, { state: "done", closureReason: "handed_off_to", resolution: "Passed to the next seat.", successor: null });
      await pass(b.id);
      expect(repo.getById("req-8")!.state).toBe("blocked");
      expect(repo.listTransitions("req-8").filter((t) => t.transitionNote?.startsWith("The hub item was handed off to an item this connection can't read"))).toHaveLength(1);
      const next = PEER.replace(/^sam/, "lee");
      hub.add("hub-next-2", "Review the release notes", next);
      answer("hub-next-2", { state: "done", closureReason: "no-follow-on", resolution: "Reviewed by the next seat." });
      answer(hubId, { successor: "hub-next-2" });
      await pass(b.id);
      expect(repo.getById("req-8")).toMatchObject({ state: "done", resolution: "Reviewed by the next seat." });
    });

    it("a hub close as escalation closes the request no-follow-on with the reason named, and the pass goes on", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-9");
      await send(b.id, "req-9");
      answer(hubId, { state: "done", closureReason: "escalation", resolution: "Raised with the lead." });
      expect((await pass(b.id)).error).toBeUndefined();
      expect(repo.getById("req-9")).toMatchObject({ state: "done", closureReason: "no-follow-on", resolution: "Raised with the lead." });
      expect(repo.listTransitions("req-9").at(-1)!.transitionNote).toBe(`Answered by ${PEER} via network hub https://hub.example/mcp (hub item ${hubId}); closed there as escalation.`);
      expect(outcome("req-9")).toEqual({ outcome: "done" });
    });

    it("a request canceled here while the hub's answer is being read keeps that cancel, and the pass goes on", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-10");
      await send(b.id, "req-10");
      answer(hubId, { state: "done", closureReason: "no-follow-on", resolution: "Too late." });
      hub.duringShow = (id) => { if (id === hubId) repo.update({ qitemId: "req-10", actorSession: b.localSession, state: "done", closureReason: "canceled" }); };
      expect((await pass(b.id)).error).toBeUndefined();
      expect(repo.getById("req-10")).toMatchObject({ state: "done", closureReason: "canceled" });
      expect(outcome("req-10")).toEqual({ outcome: "local_closed" });
    });

    it("the receipt holds no request text, and a request whose local text was erased is never sent", async () => {
      const b = bind();
      await send(b.id, "req-11", "Confidential request text");
      expect(JSON.stringify(db.prepare("SELECT * FROM network_requests WHERE local_qitem_id = 'req-11'").get())).not.toContain("Confidential request text");
      hub.down = true;
      expect((await send(b.id, "req-12", "Another confidential text")).state).toBe("unknown");
      hub.down = false;
      // As queue erasure's scrub leaves an item: its content gone, its record kept.
      db.prepare("UPDATE queue_items SET body = '', summary = NULL WHERE qitem_id = 'req-12'").run();
      const creates = hub.creates;
      await pass(b.id);
      expect(hub.creates).toBe(creates);
      expect(outcome("req-12")).toEqual({ outcome: "unknown" });
    });

    it("a hub URL's query is hidden in the request's queue text, which keeps the answer's provenance", async () => {
      const first = bind();
      bindings.disconnect(first.id);
      const b = bindings.create({ session: first.localSession, hubUrl: "https://hub.example/mcp?key=pasted-key", hubSeat: PARTICIPANT, token: "tok-q" });
      const hubId = networkHubRequestId(b, "req-13");
      await send(b.id, "req-13");
      answer(hubId, { state: "done", closureReason: "no-follow-on", resolution: "Done." });
      await pass(b.id);
      const texts = [repo.getById("req-13")!.body, ...repo.listTransitions("req-13").map((t) => t.transitionNote)].join("\n");
      expect(texts).not.toContain("pasted-key");
      expect(texts).toContain("https://hub.example/mcp (query hidden)");
    });

    it("a request recorded before fragments were hidden still reads back: its unconfirmed create is sent, not settled as erased", async () => {
      const first = bind();
      bindings.disconnect(first.id);
      const b = bindings.create({ session: first.localSession, hubUrl: "https://hub.example/mcp?key=pasted-key#frag=pasted", hubSeat: PARTICIPANT, token: "tok-f" });
      hub.down = true;
      expect((await send(b.id, "req-14")).state).toBe("unknown");
      expect((await send(b.id, "req-15", "A second request")).state).toBe("unknown");
      expect(repo.getById("req-14")!.body).toContain("https://hub.example/mcp (query and fragment hidden)");
      // As an item recorded before the upgrade reads: the query hidden, the fragment shown.
      const recordedBefore = (id: string) => db.prepare("UPDATE queue_items SET body = replace(body, ?, ?) WHERE qitem_id = ?")
        .run("https://hub.example/mcp (query and fragment hidden)", "https://hub.example/mcp#frag=pasted (query hidden)", id);
      recordedBefore("req-14");
      recordedBefore("req-15");
      // One whose request text changed since is still refused by the body hash.
      db.prepare("UPDATE queue_items SET body = replace(body, 'A second request', 'A changed request') WHERE qitem_id = 'req-15'").run();
      hub.down = false;
      await pass(b.id);
      expect(hub.items.get(networkHubRequestId(b, "req-14"))).toMatchObject({ destinationSession: PEER, body: "Review the release notes" });
      expect(outcome("req-14")).toEqual({ outcome: null });
      expect(repo.getById("req-14")!.state).toBe("blocked");
      expect(hub.items.has(networkHubRequestId(b, "req-15"))).toBe(false);
      expect(outcome("req-15")).toEqual({ outcome: "unknown" });
    });

    it("a command retry of an unconfirmed create shows the hub item first: one the hub rerouted after the lost reply is found, not refused", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-20");
      hub.loseCreateAnswer.add(hubId);
      expect((await send(b.id, "req-20")).state).toBe("unknown");
      expect(hub.creates).toBe(1);
      // The hub hands the item to another seat before the command is retried.
      answer(hubId, { destinationSession: `relief-${PEER}` });
      const shows: string[] = [];
      hub.duringShow = (id) => { shows.push(id); };
      expect(await send(b.id, "req-20")).toMatchObject({ state: "sent", hubQitemId: hubId });
      expect(shows).toEqual([hubId]);
      expect(hub.creates).toBe(1);
      expect(repo.getById("req-20")!.state).toBe("blocked");
      hub.duringShow = null;
      answer(hubId, { state: "done", closureReason: "no-follow-on", resolution: "Done by the relief." });
      await pass(b.id);
      expect(repo.getById("req-20")).toMatchObject({ state: "done", resolution: "Done by the relief." });
      expect(hub.creates).toBe(1);
    });

    it.each(["cancel", "erasure", "disconnect"] as const)("the person's %s while the pass reads a missing hub item starts no create", async (what) => {
      const b = bind();
      hub.down = true;
      expect((await send(b.id, "req-21")).state).toBe("unknown");
      hub.down = false;
      hub.duringShow = () => {
        if (what === "cancel") repo.update({ qitemId: "req-21", actorSession: b.localSession, state: "done", closureReason: "canceled" });
        if (what === "erasure") db.prepare("UPDATE queue_items SET body = '', summary = NULL WHERE qitem_id = 'req-21'").run();
        if (what === "disconnect") bindings.disconnect(b.id);
      };
      await pass(b.id);
      expect(hub.creates).toBe(0);
      expect(outcome("req-21")).toEqual({ outcome: what === "cancel" ? "local_closed" : what === "erasure" ? "unknown" : null });
    });

    it.each(["cancel", "disconnect"] as const)("the person's %s while the command reaches the hub starts no create", async (what) => {
      const b = bind();
      hub.duringConnect = () => {
        if (what === "cancel") repo.update({ qitemId: "req-22", actorSession: b.localSession, state: "done", closureReason: "canceled" });
        else bindings.disconnect(b.id);
      };
      expect((await send(b.id, "req-22")).state).toBe("unknown");
      hub.duringConnect = null;
      expect(hub.creates).toBe(0);
      expect(outcome("req-22")).toEqual({ outcome: what === "cancel" ? "local_closed" : null });
    });

    it("a retry after a local cancel sends nothing; a refusal from show that isn't not-found neither creates nor closes", async () => {
      const b = bind();
      hub.down = true;
      expect((await send(b.id, "req-14")).state).toBe("unknown");
      hub.down = false;
      repo.update({ qitemId: "req-14", actorSession: b.localSession, state: "done", closureReason: "canceled" });
      expect((await send(b.id, "req-14")).state).toBe("unknown");
      expect(hub.creates).toBe(0);
      expect(outcome("req-14")).toEqual({ outcome: "local_closed" });

      hub.down = true;
      expect((await send(b.id, "req-15")).state).toBe("unknown");
      hub.down = false;
      const hubId = networkHubRequestId(b, "req-15");
      hub.duringShow = (id) => { if (id === hubId) throw new HubError("refused", "Item is outside what this connection may reach.", "out_of_scope"); };
      await pass(b.id);
      expect(hub.creates).toBe(0);
      expect(repo.getById("req-15")!.state).toBe("blocked");
      expect(outcome("req-15")).toEqual({ outcome: null });
    });

    it("a show answering unavailable with a not-found code creates nothing, and the request stays unknown", async () => {
      const b = bind();
      hub.down = true;
      expect((await send(b.id, "req-17")).state).toBe("unknown");
      hub.down = false;
      const hubId = networkHubRequestId(b, "req-17");
      hub.duringShow = (id) => { if (id === hubId) throw new HubError("unavailable", "The hub couldn't tell.", "qitem_not_found"); };
      expect((await send(b.id, "req-17")).state).toBe("unknown");
      await pass(b.id);
      expect(hub.creates).toBe(0);
      expect(repo.getById("req-17")!.state).toBe("blocked");
      expect(outcome("req-17")).toEqual({ outcome: null });
    });

    it("a hub holding a different request under the derived id refuses it rather than confirming it", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-16");
      hub.items.set(hubId, { qitemId: hubId, sourceSession: PARTICIPANT, destinationSession: PEER, state: "pending", body: "someone else's text",
        summary: null, resolution: null, closureReason: null, notes: [] });
      expect((await send(b.id, "req-16")).state).toBe("refused");
      expect(repo.getById("req-16")!.state).toBe("failed");
      expect(repo.getById("req-16")!.resolution).toContain("qitem_body_not_saved");
    });

    it("a command retry and a pass that both find the hub item missing: the create that loses to a rerouted one reads it back, and its answer closes the request", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-30");
      hub.down = true;
      expect((await send(b.id, "req-30")).state).toBe("unknown");
      hub.down = false;
      // Both shows answer not-found only once both have asked; the first create to land is rerouted there at once.
      let asked = 0, release!: () => void;
      const both = new Promise<void>((resolve) => { release = resolve; });
      hub.duringShow = async (id) => { if (id !== hubId) return; if (++asked === 2) release(); await both; };
      hub.afterCreate = (id) => { if (id === hubId) answer(hubId, { destinationSession: `relief-${PEER}` }); };
      const [retry, passed] = await Promise.all([send(b.id, "req-30"), pass(b.id)]);
      hub.duringShow = null; hub.afterCreate = null;
      expect(retry.state).toBe("sent");
      expect(passed.error).toBeUndefined();
      expect(hub.creates).toBe(2);
      expect([...hub.items.keys()].filter((id) => id === hubId)).toHaveLength(1);
      expect(repo.getById("req-30")!.state).toBe("blocked");
      expect(outcome("req-30")).toEqual({ outcome: null });
      answer(hubId, { state: "done", closureReason: "no-follow-on", resolution: "Done by the relief." });
      await pass(b.id);
      expect(repo.getById("req-30")).toMatchObject({ state: "done", resolution: "Done by the relief." });
      expect(repo.listTransitions("req-30").filter((t) => t.transitionNote?.startsWith("Answered by"))).toHaveLength(1);
    });

    it("a taken id whose item can't be read back leaves the request unknown and open, not failed", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-31");
      hub.add(hubId, "another seat's item", PEER);
      hub.duringShow = (id) => { if (id === hubId) throw new HubError("refused", "Item is outside what this connection may reach.", "out_of_scope"); };
      expect((await send(b.id, "req-31")).state).toBe("unknown");
      expect(repo.getById("req-31")!.state).toBe("blocked");
      expect(outcome("req-31")).toEqual({ outcome: null });
    });

    it("a lost create reply, then a command retry the hub refuses with 401: the request stays open and unknown, and a new binding reads its answer once", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-32");
      hub.loseCreateAnswer.add(hubId);
      expect((await send(b.id, "req-32")).state).toBe("unknown");
      hub.revoked = true;
      const unknownNote = (t: { transitionNote?: string | null }) => t.transitionNote?.startsWith("The hub refused this binding's credential");
      for (let retry = 0; retry < 2; retry++) {
        expect(await send(b.id, "req-32")).toMatchObject({ state: "unknown", hubQitemId: hubId });
        expect(repo.getById("req-32")!.state).toBe("blocked");
        expect(outcome("req-32")).toEqual({ outcome: null });
      }
      expect(repo.listTransitions("req-32").filter(unknownNote)).toHaveLength(1);
      expect((await pass(b.id)).error).toBe("revoked");
      hub.revoked = false;
      const again = bindings.create({ session: b.localSession, hubUrl: b.hubUrl, hubSeat: b.hubSeat, token: "tok-2" });
      answer(hubId, { state: "done", closureReason: "no-follow-on", resolution: "Ran while you were away." });
      await pass(again.id);
      expect(repo.getById("req-32")).toMatchObject({ state: "done", resolution: "Ran while you were away." });
      expect(hub.creates).toBe(1);
      expect(repo.listTransitions("req-32").filter((t) => t.transitionNote?.startsWith("Answered by"))).toHaveLength(1);
    });

    it("a first try whose create meets a taken id and whose readback is refused with 401 stays open and unknown; a new binding reads the accepted work once", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-42");
      // As if a pass had created this request after the command recorded it, and the hub had moved it on since.
      hub.items.set(hubId, { qitemId: hubId, sourceSession: PARTICIPANT, destinationSession: `relief-${PEER}`, state: "pending", body: "Review the release notes",
        summary: null, resolution: null, closureReason: null, notes: [] });
      hub.duringShow = (id) => { if (id === hubId) throw new HubError("revoked", "The hub refused this participant's credential."); };
      expect(await send(b.id, "req-42")).toMatchObject({ state: "unknown", hubQitemId: hubId });
      expect(repo.getById("req-42")!.state).toBe("blocked");
      expect(outcome("req-42")).toEqual({ outcome: null });
      expect(repo.listTransitions("req-42").filter((t) => t.transitionNote?.startsWith("The hub refused this binding's credential"))).toHaveLength(1);
      hub.duringShow = null;
      hub.revoked = true;
      expect((await pass(b.id)).error).toBe("revoked");
      hub.revoked = false;
      const again = bindings.create({ session: b.localSession, hubUrl: b.hubUrl, hubSeat: b.hubSeat, token: "tok-2" });
      answer(hubId, { state: "done", closureReason: "no-follow-on", resolution: "Accepted and done." });
      await pass(again.id);
      expect(repo.getById("req-42")).toMatchObject({ state: "done", resolution: "Accepted and done." });
      expect(repo.listTransitions("req-42").filter((t) => t.transitionNote?.startsWith("Answered by"))).toHaveLength(1);
    });

    it("a tool list the hub can't serve still reads the answers: the request closes, and the pass reports the failure", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-41");
      expect((await send(b.id, "req-41")).state).toBe("sent");
      answer(hubId, { state: "done", closureReason: "no-follow-on", resolution: "Reviewed." });
      hub.add("hub-in-41");
      hub.failToolList = true;
      const passed = await pass(b.id);
      expect(repo.getById("req-41")).toMatchObject({ state: "done", resolution: "Reviewed." });
      expect(passed.error).toBe("unavailable");
      expect(bindings.get(b.id)!.lastError).toBe("The hub's tool list couldn't be read, so no work was taken in this pass: The hub couldn't be reached: tools/list failed");
      expect(runs("hub-in-41")).toHaveLength(0);
    });

    it("a new request the hub refuses with 401 is refused: nothing was ever accepted", async () => {
      const b = bind();
      hub.revoked = true;
      expect((await send(b.id, "req-33")).state).toBe("refused");
      expect(repo.getById("req-33")!.state).toBe("failed");
      expect(outcome("req-33")).toEqual({ outcome: "refused" });
    });

    it("a hub that stops answering while requests are read makes the pass unavailable and back off; the request stays open, and a later pass reads its answer", async () => {
      const b = bind();
      const hubId = networkHubRequestId(b, "req-34");
      await send(b.id, "req-34");
      const hangUp = (which: string) => { hub.duringShow = (id) => { if (id === which) throw new HubError("unavailable", "The hub couldn't be reached: socket hang up"); }; };
      let now = new Date("2026-11-21T23:00:00.000Z");
      const service = new NetworkConnectorService({ ...deps, now: () => now }, { intervalMs: 30_000, random: () => 0.5 });
      hangUp(hubId);
      await service.round();
      expect(service.snapshot().bindings[0]).toMatchObject({ backoffMs: 60_000, lastPass: expect.objectContaining({ error: "unavailable" }) });
      expect(bindings.get(b.id)!.lastError).toBe("The hub couldn't be reached: socket hang up");
      expect(repo.getById("req-34")!.state).toBe("blocked");
      // The same on the followed successor of an item handed on there.
      hub.add("hub-next-34", "Review the release notes", PEER);
      answer(hubId, { state: "handed-off", successor: "hub-next-34" });
      hangUp("hub-next-34");
      now = new Date(now.getTime() + 60_001);
      await service.round();
      expect(service.snapshot().bindings[0]).toMatchObject({ backoffMs: 120_000, lastPass: expect.objectContaining({ error: "unavailable" }) });
      expect(repo.getById("req-34")!.state).toBe("blocked");
      hub.duringShow = null;
      answer("hub-next-34", { state: "done", closureReason: "no-follow-on", resolution: "Reviewed." });
      now = new Date(now.getTime() + 120_001);
      await service.round();
      expect(repo.getById("req-34")).toMatchObject({ state: "done", resolution: "Reviewed." });
      expect(service.snapshot().bindings[0]!.backoffMs).toBe(30_000);
      expect(bindings.get(b.id)!.lastError).toBeNull();
    });

    /** A hub whose grant offers only `offered`, over MCP's Streamable HTTP. As OpenRig's hub does for an external grant
     *  (packages/cli/src/mcp-server.ts, externalTools and offered), a tool the grant doesn't name isn't listed, and a call
     *  to it gets the answer McpServer gives an unknown tool (the SDK's server/mcp.js: "Tool <name> not found", as a tool
     *  error). */
    async function grantHub(offered: string[], requesterQuestions = false) {
      const { createServer } = await import("node:http");
      const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
      const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
      const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
      const items = new Map<string, HubItem>();
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
      const refused = (text: string, code?: string) => ({ isError: true, content: [{ type: "text" as const, text }], ...(code ? { structuredContent: { code } } : {}) });
      const tools: Record<string, (args: Record<string, unknown>) => unknown> = {
        rig_team: () => json({ rig: "team", seats: [{ session: PEER }] }),
        rig_queue_create: (args) => {
          const id = String(args.qitemId);
          if (!items.has(id)) items.set(id, { qitemId: id, sourceSession: PARTICIPANT, destinationSession: args.requesterOf ? items.get(String(args.requesterOf))!.sourceSession! : String(args.destination), state: "pending",
            requesterOf: typeof args.requesterOf === "string" ? args.requesterOf : null,
            body: String(args.body), summary: null, resolution: null, closureReason: null });
          return json(items.get(id));
        },
        rig_queue_show: (args) => { const item = items.get(String(args.qitemId)); return item ? json({ item }) : refused(`qitem ${String(args.qitemId)} not found`, "qitem_not_found"); },
        rig_queue_list: (args) => json([...items.values()].filter((item) => item.destinationSession === PARTICIPANT && item.state === args.state)),
        rig_queue_claim: (args) => {
          const item = items.get(String(args.qitemId));
          if (item?.state !== "pending") return refused("That item can't be claimed.");
          item.state = "in-progress";
          return json(item);
        },
        rig_queue_update: (args) => {
          const item = items.get(String(args.qitemId));
          if (!item) return refused("No such item.", "qitem_not_found");
          if (typeof args.state === "string") Object.assign(item, { state: args.state, resolution: args.resolution ?? null, closureReason: args.closureReason ?? null });
          return json(item);
        },
      };
      const server = createServer((req, res) => {
        const mcp = new Server({ name: "grant hub", version: "1" }, { capabilities: { tools: {} } });
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: offered.map((name) => ({ name, inputSchema: { type: "object" as const, additionalProperties: false,
          ...(name === "rig_queue_create" && requesterQuestions ? { properties: { requesterOf: { type: "string" } } } : {}) } })) }));
        mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
          calls.push({ name: request.params.name, args: request.params.arguments ?? {} });
          return (offered.includes(request.params.name) ? tools[request.params.name]!(request.params.arguments ?? {})
            : refused(`MCP error -32602: Tool ${request.params.name} not found`)) as never;
        });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => { void transport.close(); void mcp.close(); });
        void mcp.connect(transport).then(() => transport.handleRequest(req, res));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      return { items, calls, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`,
        close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
    }

    it.each([false, true])("requester routing checks the real MCP input schema (advertised=%s) before any local write", async (advertised) => {
      const real = await grantHub(["rig_queue_create", "rig_queue_show"], advertised);
      try {
        const first = bind();
        bindings.disconnect(first.id);
        const b = bindings.create({ session: first.localSession, hubUrl: real.url, hubSeat: PARTICIPANT, token: "tok-grant", allowHttp: true });
        const work = await repo.create({ qitemId: "wire-work", sourceSession: OPENRIG_SENDER, destinationSession: first.localSession, body: "Work" });
        repo.claim({ qitemId: work.qitemId, destinationSession: first.localSession });
        db.prepare("INSERT INTO network_receipts (binding_id, hub_qitem_id, local_qitem_id, created_at) VALUES (?, ?, ?, ?)")
          .run(b.id, "wire-hub-work", work.qitemId, new Date().toISOString());
        real.items.set("wire-hub-work", { qitemId: "wire-hub-work", sourceSession: PEER, destinationSession: PARTICIPANT, state: "in-progress", body: "Work", summary: null, resolution: null, closureReason: null });
        const send = originateNetworkRequest({ ...deps, connect: connectMcpHub }, bindings.get(b.id)!, { requesterOf: work.qitemId, requestId: "wire-question", body: "Which audience?" });
        if (advertised) {
          const result = await send;
          expect(result.state).toBe("sent");
          const create = real.calls.filter(c => c.name === "rig_queue_create");
          expect(create).toHaveLength(1);
          expect(create[0]!.args).toMatchObject({ requesterOf: "wire-hub-work", body: "Which audience?" });
          expect(create[0]!.args).not.toHaveProperty("destination");
          expect(real.items.get(result.hubQitemId)).toMatchObject({ requesterOf: "wire-hub-work", destinationSession: PEER });
        } else {
          await expect(send).rejects.toMatchObject({ code: "requester_question_unsupported" });
          expect(real.calls).toEqual([]);
          expect(repo.getById("wire-question")).toBeNull();
          expect(repo.getById(work.qitemId)!.state).toBe("in-progress");
          expect(db.prepare("SELECT count(*) AS n FROM network_requests").get()).toEqual({ n: 0 });
        }
      } finally { await real.close(); }
    });

    it.each([
      ["sending only (team, create and show)", ["rig_team", "rig_queue_create", "rig_queue_show"]],
      ["both ways", ["rig_team", "rig_queue_create", "rig_queue_show", "rig_queue_list", "rig_queue_claim", "rig_queue_update"]],
    ])("a grant for %s sends a request and reads its answer back into it, through a real MCP hub", async (_grant, offered) => {
      const real = await grantHub(offered);
      try {
        const first = bind();
        bindings.disconnect(first.id);
        const b = bindings.create({ session: first.localSession, hubUrl: real.url, hubSeat: PARTICIPANT, token: "tok-grant", allowHttp: true });
        const viaHub = { ...deps, connect: connectMcpHub };
        const hubId = networkHubRequestId(b, "req-40");
        expect(await originateNetworkRequest(viaHub, bindings.get(b.id)!, { peer: PEER, requestId: "req-40", body: "Review the release notes" })).toMatchObject({ state: "sent" });
        // Work for the participant, which only a grant with the queue's list, claim and update can take.
        real.items.set("hub-in-40", { qitemId: "hub-in-40", sourceSession: PEER, destinationSession: PARTICIPANT, state: "pending", body: "Summarize the notes",
          summary: "Summarize the notes", resolution: null, closureReason: null });
        Object.assign(real.items.get(hubId)!, { state: "done", closureReason: "no-follow-on", resolution: "Looks good." });
        const passed = await runNetworkBindingPass(viaHub, bindings.get(b.id)!);
        expect(passed.error).toBeUndefined();
        expect(bindings.get(b.id)!.lastError).toBeNull();
        expect(repo.getById("req-40")).toMatchObject({ state: "done", resolution: "Looks good." });
        expect(runs("hub-in-40")).toHaveLength(offered.includes("rig_queue_list") ? 1 : 0);
        expect(real.items.get("hub-in-40")!.state).toBe(offered.includes("rig_queue_list") ? "in-progress" : "pending");
      } finally {
        await real.close();
      }
    });
  });

  it("reads a hub tool result: unknown outcome, a fair-use hold and the hub's transient codes are unavailable; other codes are refusals", () => {
    const failure = (structuredContent: Record<string, unknown>) => {
      try { parseHubToolResult({ isError: true, content: [{ type: "text", text: "failed" }], structuredContent }); } catch (error) { return error as HubError; }
      throw new Error("expected a HubError");
    };
    expect(failure({ code: "request_failed", outcome: "unknown" })).toMatchObject({ kind: "unavailable", code: "request_failed" });
    expect(failure({ code: "fair_use_retry_later", retryable: true })).toMatchObject({ kind: "unavailable" });
    for (const code of ["daemon_unreachable", "daemon_timeout", "request_failed"]) expect(failure({ code })).toMatchObject({ kind: "unavailable", code });
    expect(failure({ code: "destination_not_found" })).toMatchObject({ kind: "refused", code: "destination_not_found" });
    expect(parseHubToolResult({ content: [{ type: "text", text: "{\"qitemId\":\"x\"}" }] })).toEqual({ qitemId: "x" });
  });
});
