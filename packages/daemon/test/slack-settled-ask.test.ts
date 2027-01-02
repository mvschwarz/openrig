// Real queue transitions and gateway; Slack HTTP is an in-memory conversation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../src/db/connection.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { buildSlackGatewayWire, makeHumanReplyResolver } from "../src/domain/gateway/slack/slack-subsystem.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/domain/gateway/slack/config.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { REPLY_TO_CHOICE_ACTOR } from "../src/domain/reply-to-choice.js";
import { keptHandoffNote } from "../src/domain/queue-erasure.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const human = "person@external";
const registry = { ok: true as const, entities: [{ entityId: "person", class: "human" as const,
  displayName: "Person", address: human, connectorBindings: [{ kind: "slack" as const,
    connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UPERSON" }],
  prefs: { deliveryClass: "A" as const } }] };
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
type Message = { channel: string; ts: string; text: string; blocks: Array<Record<string, unknown>>; thread_ts?: string };

describe("posted asks follow settlement outside Slack", () => {
  let home: string;
  let db: ReturnType<typeof createDb>;
  let bus: EventBus;
  let repo: QueueRepository;
  let wire: ReturnType<typeof buildSlackGatewayWire>;
  let messages: Message[];
  let updates: Array<Record<string, unknown>>;
  let postCount: number;
  let apiHook: ((method: string, body: Record<string, unknown>) => Response | undefined | Promise<Response | undefined>) | undefined;
  let methods: string[];
  let requests: Array<{ url: string; method: string; body: BodyInit | null | undefined; headers: Record<string, string> }>;
  const logs: string[] = [];

  function start() {
    wire = buildSlackGatewayWire({ home, queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle }, log: (m) => logs.push(m),
      fetchImpl: async (url, init) => {
        const api = new URL(url);
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
        const method = api.pathname.split("/").at(-1)!;
        methods.push(method);
        requests.push({ url, method: init?.method ?? "GET", body: init?.body, headers: init?.headers as Record<string, string> });
        // Tolerate the old read shape here to isolate reopen/blocker/fairness bugs. The request-shape cell below
        // independently requires GET, query arguments and no body; this tolerance is not the Slack contract.
        const params = { ...Object.fromEntries(api.searchParams), ...body };
        const override = await apiHook?.(method, params);
        if (override) return override;
        if (api.pathname.endsWith("chat.postMessage")) {
          postCount++;
          const message = { ...body, ts: `${postCount}.000001` } as Message;
          messages.push(message);
          return response({ ok: true, ts: message.ts });
        }
        if (api.pathname.endsWith("chat.update")) {
          updates.push(body);
          const message = messages.find((m) => m.ts === body.ts && m.channel === body.channel)!;
          Object.assign(message, body);
          return response({ ok: true, ts: body.ts, channel: body.channel });
        }
        if (api.pathname.endsWith("conversations.history") || api.pathname.endsWith("conversations.replies")) {
          const ts = params.latest ?? params.oldest ?? params.ts;
          return response({ ok: true, messages: messages.filter((m) => m.channel === params.channel && (!ts || m.ts === ts)) });
        }
        return response({ ok: true, messages: [] });
      },
    });
    wire.startServices?.();
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "slack-settled-"));
    db = createAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { loadHumanRegistry: () => registry });
    const secrets = join(home, "fake.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n");
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-ASKS", secretsEnvFile: secrets }, home);
    messages = []; updates = []; postCount = 0; logs.length = 0; methods = []; requests = []; apiHook = undefined;
    start();
  });
  afterEach(() => { wire.stop(); vi.useRealTimers(); db.close(); rmSync(home, { recursive: true, force: true }); });

  async function postAsk(detail?: string, recommendedLabel?: string) {
    const before = postCount;
    const item = await repo.create({ sourceSession: "author@rig", destinationSession: human,
      summary: "Ship the change?", body: "Original **brief** with its evidence.", humanDetail: detail,
      humanQuestions: [{ id: "ship", question: "Ship now?", options: [{ id: "yes", label: recommendedLabel ?? "Ship", ...(recommendedLabel ? { recommended: true } : {}) }, { id: "hold", label: "Hold" }] }], nudge: false });
    const [alert] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
    expect(alert?.qitemId).toBe(item.qitemId);
    expect(wire.dispatcher.dispatch("post_message", human, alert)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(repo.currentHumanRequiredEpisode(item.qitemId)?.receipt?.messageTs).toBe(`${before + 1}.000001`));
    expect(messages[before]!.blocks.some((b) => b.type === "actions")).toBe(true);
    expect(messages[before]!.text).toContain("Reply in this thread after this question");
    return item;
  }

  it.each(["done", "canceled"] as const)("edits the original primary after a CLI-style %s transition, preserving its content and marker", async (state) => {
    const item = await postAsk();
    const original = structuredClone(messages[0]!);
    const successor = state === "canceled" ? await repo.create({ sourceSession: "author@rig", destinationSession: "worker@rig",
      summary: "Replacement work", body: "The successor owns the remaining work.", nudge: false }) : undefined;
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state,
      closureReason: "superseded", ...(successor ? { closureTarget: successor.qitemId } : {}), transitionNote: "Handled in the pane after the merge." });
    const closed = repo.listTransitions(item.qitemId).at(-1)!;
    expect(repo.getById(item.qitemId)?.state).toBe(state);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    const edited = updates[0]!;
    expect(edited).toMatchObject({ channel: original.channel, ts: original.ts });
    expect(edited.text).toContain(state === "done" ? "Done" : "Canceled");
    expect(edited.text).not.toContain("superseded");
    expect(edited.text).toContain(closed.ts);
    expect(edited.text).toContain("author@rig");
    expect(edited.text).toContain("Handled in the pane after the merge.");
    expect(edited.text).toContain(original.text.slice(original.text.lastIndexOf("\n") + 1));
    const keptText = original.text.split("\n").filter((line) => !line.startsWith("Or reply in this thread") && !line.startsWith("Reply in this thread after this question")).join("\n");
    expect(String(edited.text).endsWith(keptText)).toBe(true);
    const blocks = edited.blocks as Array<Record<string, unknown>>;
    expect(blocks.some((b) => b.type === "actions")).toBe(false);
    expect(JSON.stringify(blocks)).not.toMatch(/reply in this thread/i);
    for (const block of original.blocks.filter((b) => b.type !== "actions" && b.type !== "context")) expect(blocks).toContainEqual(block);
    expect(postCount).toBe(1);
    wire.stop(); start();
    await new Promise((r) => setTimeout(r, 25));
    expect(updates).toHaveLength(1);
    expect(postCount).toBe(1);
  });

  it("bounds settled context text after escaping a closure note", async () => {
    const item = await postAsk();
    const note = "🧪 " + "&&<".repeat(300);
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done",
      closureReason: "no-follow-on", transitionNote: note });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    const edited = updates[0]!;
    const blocks = edited.blocks as Array<{ block_id?: string; type?: string; elements?: Array<{ text: string }> }>;
    const status = blocks.find((block) => block.block_id === "or-settled")!.elements![0]!.text;
    expect(status.length).toBeLessThanOrEqual(3000);
    expect(status).toMatch(/^Done · .* · by author@rig · 🧪 /);
    expect(status).toMatch(/(?:&amp;|&lt;)…$/);
    expect(String(edited.text).split("\n")[0]).toBe(status);
    expect(blocks.some((block) => block.type === "actions")).toBe(false);
    expect(repo.listTransitions(item.qitemId).some((transition) => transition.transitionNote === note)).toBe(true);
  });

  it("bounds the settled fallback text when the status and a long original fallback don't fit together", async () => {
    const item = await postAsk();
    // A fallback that fit when posted, near the post-time budget.
    messages[0]!.text = "&lt;" + "brief ".repeat(640) + messages[0]!.text;
    const original = messages[0]!.text;
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done",
      closureReason: "no-follow-on", transitionNote: "Closed after review. ".repeat(45) });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    const text = String(updates[0]!.text);
    const blocks = updates[0]!.blocks as Array<{ block_id?: string; elements?: Array<{ text: string }> }>;
    const status = blocks.find((block) => block.block_id === "or-settled")!.elements![0]!.text;
    expect(text.length).toBeLessThanOrEqual(3900);
    expect(text.startsWith(status + "\n&lt;brief brief")).toBe(true);
    expect(text.endsWith("…")).toBe(true);
    expect(original.startsWith(text.slice(status.length + 1, -1))).toBe(true);
  });

  it("doesn't retry an edit Slack refused as msg_too_long until a restart", async () => {
    const item = await postAsk();
    apiHook = (method) => method === "chat.update" ? response({ ok: false, error: "msg_too_long" }) : undefined;
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("msg_too_long"));
    const edits = () => methods.filter((m) => m === "chat.update").length;
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", transitionNote: "Follow-up note." });
    await new Promise((r) => setTimeout(r, 50));
    expect(edits()).toBe(1);
    expect(wire.status?.()).toMatchObject({ settlement: { pending: 0 } });
    wire.stop(); apiHook = undefined; start();
    await vi.waitFor(() => expect(updates).toHaveLength(1));
  });

  it("labels a done denial as Denied while retaining its stored closure reason", async () => {
    const item = await postAsk();
    repo.update({ qitemId: item.qitemId, actorSession: human, state: "done", closureReason: "denied" });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(String(updates[0]!.text).split("\n")[0]).toMatch(/^Denied · /);
    expect(repo.getById(item.qitemId)).toMatchObject({ state: "done", closureReason: "denied" });
    expect((updates[0]!.blocks as Array<Record<string, unknown>>).some((b) => b.type === "actions")).toBe(false);
    expect(postCount).toBe(1);
  });

  it("settles only the primary of a multipart ask", async () => {
    const item = await postAsk("Supplemental evidence, unchanged.");
    expect(messages).toHaveLength(2);
    const supplement = structuredClone(messages[1]!);
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]!.ts).toBe("1.000001");
    expect(messages[1]).toEqual(supplement);
    expect(postCount).toBe(2);
  });

  it("recovers a closure while the wire was stopped from the existing posted receipt and stamp", async () => {
    const item = await postAsk();
    wire.stop();
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    expect(updates).toHaveLength(0);
    start();
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]!.ts).toBe("1.000001");
    expect(postCount).toBe(1);
  });

  it("keeps an unanswered open ask and ordinary progress notes interactive", async () => {
    const item = await postAsk();
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", transitionNote: "Still waiting for the person's choice." });
    await new Promise((r) => setTimeout(r, 25));
    expect(updates).toHaveLength(0);
    expect(messages[0]!.blocks.some((b) => b.type === "actions")).toBe(true);
    expect(postCount).toBe(1);
  });

  it("edits the original on a typed answer and names the answering person", async () => {
    const item = await postAsk();
    expect(repo.resolveDirectHumanReply({ qitemId: item.qitemId, actorSession: human, decision: "Ship it" })).toBe(true);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]!.text).toContain("Answered");
    expect(String(updates[0]!.text).split("\n")[0]).not.toContain("no-follow-on");
    expect(updates[0]!.text).toContain(`by ${human}`);
    expect(postCount).toBe(1);
  });

  // C8 (0.7.18, 0.7.19): a person scanning the channel sees what was chosen on the settled card itself.
  it("names the clicked option on the settled card, and only says a typed reply was given for one", async () => {
    const clicked = await postAsk();
    expect(repo.recordHumanAnswer({ qitemId: clicked.qitemId, actorSession: human, questionId: "ship", optionId: "hold" }))
      .toMatchObject({ status: "recorded", complete: true });
    // As the click handler continues a complete set: its formatted answers resolve the ask.
    expect(repo.resolveDirectHumanReply({ qitemId: clicked.qitemId, actorSession: human, decision: "Ship now?: Hold" })).toBe(true);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    const chose = String(updates[0]!.text).split("\n")[0]!;
    expect(chose.split(" · ")[0]).toBe("Answered: Hold");
    expect(chose).toContain(`by ${human}`);

    const typed = await postAsk();
    expect(repo.resolveDirectHumanReply({ qitemId: typed.qitemId, actorSession: human, decision: "Hold it until Friday" })).toBe(true);
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    const replied = String(updates[1]!.text).split("\n")[0]!;
    expect(replied.split(" · ")[0]).toBe("Answered with a typed reply");
    expect(replied).not.toContain("Hold it until Friday");

    // Each card's status is stable: a restart re-reads both and edits neither again.
    wire.stop(); start();
    await new Promise((r) => setTimeout(r, 25));
    expect(updates).toHaveLength(2);
    expect(postCount).toBe(2);
  });

  // C8: a chosen label reaches the settled status as the question card renders it, secrets redacted.
  it("redacts a secret-shaped chosen label in the settled status, in its text and its block, and keeps an ordinary one", async () => {
    const label = "Ship with xoxb-EXAMPLE-label";
    const statusOf = (update: Record<string, unknown>) => {
      const [status] = update.blocks as Array<{ block_id?: string; elements?: Array<{ text?: string }> }>;
      expect(status?.block_id).toBe("or-settled");
      return { text: String(update.text).split("\n")[0]!.split(" · ")[0], block: String(status?.elements?.[0]?.text).split(" · ")[0] };
    };
    const secret = await postAsk(undefined, label);
    expect(repo.recordHumanAnswer({ qitemId: secret.qitemId, actorSession: human, questionId: "ship", optionId: "yes" }))
      .toMatchObject({ status: "recorded", complete: true });
    expect(repo.resolveDirectHumanReply({ qitemId: secret.qitemId, actorSession: human, decision: `Ship now?: ${label}` })).toBe(true);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(statusOf(updates[0]!)).toEqual({ text: "Answered: Ship with [redacted-secret]", block: "Answered: Ship with [redacted-secret]" });
    expect(JSON.stringify(updates[0])).not.toContain("xoxb-EXAMPLE-label");

    const ordinary = await postAsk();
    expect(repo.recordHumanAnswer({ qitemId: ordinary.qitemId, actorSession: human, questionId: "ship", optionId: "hold" }))
      .toMatchObject({ status: "recorded", complete: true });
    expect(repo.resolveDirectHumanReply({ qitemId: ordinary.qitemId, actorSession: human, decision: "Ship now?: Hold" })).toBe(true);
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    expect(statusOf(updates[1]!)).toEqual({ text: "Answered: Hold", block: "Answered: Hold" });
  });

  it("shows a chosen label's *, _ and ~ literally on the settled status line", async () => {
    const label = "Blue *B20* _fast_ ~old~";
    const item = await postAsk(undefined, label);
    expect(repo.recordHumanAnswer({ qitemId: item.qitemId, actorSession: human, questionId: "ship", optionId: "yes" }))
      .toMatchObject({ status: "recorded", complete: true });
    expect(repo.resolveDirectHumanReply({ qitemId: item.qitemId, actorSession: human, decision: `Ship now?: ${label}` })).toBe(true);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    const [status] = updates[0]!.blocks as Array<{ block_id?: string; elements?: Array<{ type?: string; text?: string }> }>;
    expect(status?.block_id).toBe("or-settled");
    expect(status?.elements).toHaveLength(1);
    expect(status?.elements?.[0]?.type).toBe("plain_text");
    expect(String(status?.elements?.[0]?.text).split(" · ")[0]).toBe(`Answered: ${label}`);
  });

  // C8 on a re-park: each park is its own question, and the item keeps one set of answers, so a card names only what its
  // own park recorded. The decision is asked of the person and parked on them by its asker; Slack resumes it.
  describe("a decision parked on the person again", () => {
    const status = (index: number) => String(messages[index]!.text).split("\n")[0]!.split(" · ")[0];
    async function parkOnPerson(qitemId: string) {
      const ts = `${postCount + 1}.000001`;
      repo.update({ qitemId, actorSession: "author@rig", state: "blocked", blockedOn: human, transitionNote: "Need the person's answer." });
      const [alert] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
      expect(alert?.qitemId).toBe(qitemId);
      expect(wire.dispatcher.dispatch("post_message", human, alert)).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(repo.currentHumanRequiredEpisode(qitemId)?.receipt?.messageTs).toBe(ts));
      return ts;
    }
    const resume = (input: { qitemId: string; decision: string; messageTs: string; typedReply?: boolean }) =>
      makeHumanReplyResolver(repo, new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo,
        actionLog: new MissionControlActionLog(db) }))({ ...input, actorSession: human });
    async function click(qitemId: string, optionId: "yes" | "hold", posted: string) {
      const clickedTs = posted.replace(/\.\d+$/, ".5");
      expect(repo.recordHumanAnswer({ qitemId, actorSession: human, questionId: "ship", optionId, clickedTs }))
        .toMatchObject({ status: "recorded", complete: true });
      // As the click handler continues a complete set: its formatted answers resolve the park.
      const decision = `Ship now?: ${optionId === "yes" ? "Ship" : "Hold"}`;
      await expect(resume({ qitemId, decision, messageTs: clickedTs })).resolves.toBe("resolved");
    }
    const words = async (qitemId: string, posted: string) =>
      expect(resume({ qitemId, decision: "Hold it until Friday", messageTs: posted.replace(/\.\d+$/, ".5"), typedReply: true }))
        .resolves.toBe("resolved");
    // A pass makes two edits (four Slack calls; the burst cell above), and the first park's already used them. A restart
    // starts the next pass now instead of in 15 seconds; a card's status is the same whichever pass edits it.
    const nextPass = () => { wire.stop(); start(); };
    async function stable() {
      const before = updates.length;
      wire.stop(); start();
      await new Promise((r) => setTimeout(r, 25));
      expect(updates).toHaveLength(before);
    }

    it("names the re-park's click on its own card and leaves the earlier park's card at Answered", async () => {
      const { qitemId } = await postAsk();
      await click(qitemId, "yes", await parkOnPerson(qitemId));
      await vi.waitFor(() => expect(status(1)).toBe("Answered: Ship"));
      await click(qitemId, "hold", await parkOnPerson(qitemId));
      nextPass();
      await vi.waitFor(() => expect(status(2)).toBe("Answered: Hold"));
      await vi.waitFor(() => expect(status(1)).toBe("Answered"));
      await stable();
      expect(status(1)).toBe("Answered");
    });

    it("names nothing on a re-park answered in words, though the earlier park's click is still on record", async () => {
      const { qitemId } = await postAsk();
      await click(qitemId, "yes", await parkOnPerson(qitemId));
      await vi.waitFor(() => expect(status(1)).toBe("Answered: Ship"));
      await words(qitemId, await parkOnPerson(qitemId));
      // The words found no unanswered question, so the earlier park's click stays in the item's answers.
      expect(repo.getById(qitemId)?.humanAnswers).toEqual({ ship: "yes" });
      nextPass();
      await vi.waitFor(() => expect(status(2)).toBe("Answered"));
      await vi.waitFor(() => expect(status(1)).toBe("Answered"));
      await stable();
      expect(status(2)).toBe("Answered");
    });

    it("says a first park was answered in words, and a re-park's click then names only the re-park", async () => {
      const { qitemId } = await postAsk();
      await words(qitemId, await parkOnPerson(qitemId));
      await vi.waitFor(() => expect(status(1)).toBe("Answered with a typed reply"));
      await click(qitemId, "hold", await parkOnPerson(qitemId));
      nextPass();
      await vi.waitFor(() => expect(status(2)).toBe("Answered: Hold"));
      await vi.waitFor(() => expect(status(1)).toBe("Answered"));
      await stable();
      expect(status(1)).toBe("Answered");
    });
  });

  it.each(["Ship", "Ship (recommended)", "Ship (Recommended)"])("keeps the recommendation once when %s becomes settled history", async (label) => {
    const item = await postAsk(undefined, label);
    expect(repo.resolveDirectHumanReply({ qitemId: item.qitemId, actorSession: human, decision: "Ship it" })).toBe(true);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    const sections = (updates[0]!.blocks as Array<Record<string, unknown>>).filter((b) => b.type === "section");
    expect(JSON.stringify(sections).match(/\(recommended\)/gi)).toHaveLength(1);
    expect(repo.getById(item.qitemId)?.closureReason).toBe("no-follow-on");
  });

  it("keeps a button label literal when it becomes settled history", async () => {
    const label = "Deploy *literal* _build_id_";
    const item = await postAsk(undefined, label);
    expect(repo.resolveDirectHumanReply({ qitemId: item.qitemId, actorSession: human, decision: "Ship it" })).toBe(true);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]!.blocks).toContainEqual({
      type: "section", text: { type: "plain_text", text: `• ${label} (recommended)\n• Hold` },
    });
  });

  it("retains a refused private-channel read without claiming the edit, then recovers on restart", async () => {
    const item = await postAsk();
    apiHook = (method) => method === "conversations.history" ? response({ ok: false, error: "missing_scope" }) : undefined;
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("missing_scope"));
    expect(methods).not.toContain("chat.update");
    expect(repo.listTransitions(item.qitemId).some((t) => t.transitionNote?.startsWith("slack-ask-settled "))).toBe(false);
    expect(wire.status?.()).toMatchObject({ settlement: { pending: 0, lastFailure: expect.stringContaining("not done") } });
    wire.stop(); apiHook = undefined; start();
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(postCount).toBe(1);
  });

  it("honors a chat.update Retry-After, without a success receipt until the retry succeeds", async () => {
    const item = await postAsk();
    wire.stop(); vi.useFakeTimers();
    let limited = true;
    apiHook = (method) => method === "chat.update" && limited
      ? new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": "60" } }) : undefined;
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(methods.filter((m) => m === "chat.update")).toHaveLength(1);
    expect(updates).toHaveLength(0);
    expect(repo.listTransitions(item.qitemId).some((t) => t.transitionNote?.startsWith("slack-ask-settled "))).toBe(false);
    wire.stop(); start(); // Retry-After survives the wire, like the posted receipt.
    await vi.advanceTimersByTimeAsync(0);
    expect(methods.filter((m) => m === "chat.update")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(methods.filter((m) => m === "chat.update")).toHaveLength(1);
    limited = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(updates).toHaveLength(1);
    expect(repo.listTransitions(item.qitemId).some((t) => t.transitionNote?.startsWith("slack-ask-settled "))).toBe(true);
    expect(postCount).toBe(1);
  });

  it("replays an edit whose HTTP result was lost without duplicating status or posting anew", async () => {
    const item = await postAsk();
    apiHook = (method, body) => {
      if (method !== "chat.update") return;
      Object.assign(messages[0]!, body); // Slack applied it, but its answer was lost.
      throw new Error("response lost");
    };
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("response lost"));
    expect(repo.listTransitions(item.qitemId).some((t) => t.transitionNote?.startsWith("slack-ask-settled "))).toBe(false);
    wire.stop(); apiHook = undefined; start();
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(messages[0]!.blocks.filter((b) => b.block_id === "or-settled")).toHaveLength(1);
    expect(messages[0]!.text.match(/^Done/gm)).toHaveLength(1);
    expect(postCount).toBe(1);
  });

  it("bounds a closure burst to the recovery call budget and drains the remaining primary later", async () => {
    const items = [await postAsk(), await postAsk(), await postAsk()];
    wire.stop(); vi.useFakeTimers();
    for (const item of items) repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(updates).toHaveLength(2);
    expect(methods.filter((m) => m === "conversations.history")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(updates).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(updates).toHaveLength(3);
    expect(new Set(updates.map((m) => m.ts)).size).toBe(3);
    expect(postCount).toBe(3);
  });

  it("unparks an answered gate and keeps its next thread-primary interactive until that park ends", async () => {
    const item = await repo.create({ sourceSession: "author@rig", destinationSession: "worker@rig",
      summary: "Choose the next step", body: "Original work", nudge: false });
    const park = () => repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human,
      summary: "May I continue?", evidenceRef: "https://example.com/proof", transitionNote: "Need the person's answer." });
    const send = async (ts: string) => {
      const [alert] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
      expect(alert?.qitemId).toBe(item.qitemId);
      expect(wire.dispatcher.dispatch("post_message", human, alert)).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(repo.currentHumanRequiredEpisode(item.qitemId)?.receipt?.messageTs).toBe(ts));
    };
    park(); await send("1.000001");
    expect(messages[0]!.text).toContain("Reply in this thread after this question");
    repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "in-progress", transitionNote: "Answered in the pane; continuing." });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    park(); await send("2.000001");
    expect(messages[1]!.thread_ts).toBe("1.000001");
    expect(messages[1]!.text).toContain("Reply in this thread after this question");
    expect(updates).toHaveLength(1);
    repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "in-progress", transitionNote: "Second answer received." });
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    expect(updates[1]!.ts).toBe("2.000001");
    expect(methods).toContain("conversations.replies");
    expect(messages[1]!.text).not.toContain("Reply in this thread after this question");
    expect(postCount).toBe(2);
  });

  it("reads the original with GET query arguments and no body, then writes chat.update as JSON", async () => {
    const item = await postAsk();
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    const read = requests.find((r) => new URL(r.url).pathname.endsWith("conversations.history"))!;
    expect(read.method).toBe("GET");
    expect(read.body).toBeUndefined();
    expect(read.headers["content-type"]).toBeUndefined();
    expect(new URL(read.url).searchParams.get("channel")).toBe("C-ASKS");
    expect(new URL(read.url).searchParams.get("latest")).toBe("1.000001");
    expect(new URL(read.url).searchParams.get("inclusive")).toBe("true");
    const write = requests.find((r) => new URL(r.url).pathname.endsWith("chat.update"))!;
    expect(write.method).toBe("POST");
    expect(write.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(String(write.body))).toMatchObject({ channel: "C-ASKS", ts: "1.000001" });
  });

  it("makes the same direct ask visibly open again after close/edit/reopen, without a new post", async () => {
    const item = await postAsk();
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(messages[0]!.text).toMatch(/^Done/);
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "pending", reopen: true, transitionNote: "The decision is needed again." });
    expect(repo.getById(item.qitemId)?.state).toBe("pending");
    await vi.waitFor(() => expect(messages[0]!.text).toMatch(/^Open again/));
    expect(messages[0]!.text).toContain("Reply in this thread to answer");
    expect(postCount).toBe(1);
    wire.stop(); start();
    await new Promise((r) => setTimeout(r, 25));
    expect(messages[0]!.text).toMatch(/^Open again/);
    expect(updates).toHaveLength(2);
  });

  it("keeps the earlier answer on a reopened answered ask without inviting a discarded thread reply", async () => {
    const item = await postAsk();
    const input = { sourceSession: human, destinationSession: item.sourceSession, summary: "Answer", body: "Ship it",
      inboundReplyTo: item.qitemId, gatewayInbound: true, nudge: false };
    const answer = await repo.createHumanAnswer(input);
    expect(repo.getHumanAnswer(item.qitemId, human)?.qitemId).toBe(answer.qitemId);
    expect(repo.resolveDirectHumanReply({ qitemId: item.qitemId, actorSession: human, decision: "Ship it" })).toBe(true);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "pending", reopen: true, transitionNote: "Revisit the decision." });
    expect(repo.getById(item.qitemId)?.state).toBe("pending");
    const repeated = await repo.createHumanAnswer({ ...input, body: "A different answer" });
    expect(repeated.qitemId).toBe(answer.qitemId);
    expect(repeated.body).toBe("Ship it");
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    expect(messages[0]!.text).toMatch(/^Open again/);
    expect(messages[0]!.text).not.toContain("Reply in this thread to answer");
    expect(messages[0]!.text).toContain("Earlier answer retained");
    expect(postCount).toBe(1);
  });

  it.each(["read", "update"] as const)("reconciles a reopen during an awaited %s, instead of acknowledging obsolete Done", async (stage) => {
    const item = await postAsk();
    let entered = false;
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => { release = resolve; });
    apiHook = (method, body) => {
      if (entered || method !== (stage === "read" ? "conversations.history" : "chat.update")) return;
      entered = true;
      if (stage === "update") { Object.assign(messages[0]!, body); updates.push(body); }
      return gate;
    };
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(entered).toBe(true));
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "pending", reopen: true, transitionNote: "Ask is still needed." });
    expect(repo.getById(item.qitemId)?.state).toBe("pending");
    release(stage === "read" ? response({ ok: true, messages: [structuredClone(messages[0]!)] })
      : response({ ok: true, ts: "1.000001", channel: "C-ASKS" }));
    await vi.waitFor(() => expect(messages[0]!.text).toMatch(/^Open again/));
    expect(messages[0]!.text).toContain("Reply in this thread to answer");
    expect(postCount).toBe(1);
  });

  it("settles a person's park moved to a live queue blocker, keeping a same-person note interactive", async () => {
    const item = await repo.create({ sourceSession: "author@rig", destinationSession: "worker@rig", summary: "Work", body: "Work", nudge: false });
    repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human,
      summary: "May I proceed?", evidenceRef: "https://example.com/proof" });
    const [alert] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
    expect(wire.dispatcher.dispatch("post_message", human, alert)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(repo.currentHumanRequiredEpisode(item.qitemId)?.receipt?.messageTs).toBe("1.000001"));
    repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human, transitionNote: "Still waiting for the same person." });
    await new Promise((r) => setTimeout(r, 25));
    expect(updates).toHaveLength(0);
    const dependency = await repo.create({ sourceSession: "author@rig", destinationSession: "worker@rig", summary: "Dependency", body: "Dependency", nudge: false });
    repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: dependency.qitemId, transitionNote: "Person's step is complete; waiting on the dependency." });
    expect(repo.getById(item.qitemId)?.blockedOn).toBe(dependency.qitemId);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(messages[0]!.text).not.toContain("Reply in this thread after this question");
    expect(postCount).toBe(1);
  });

  // A row parked on a person and moved to another seat still waiting on that person (a seat move, or a network binding's
  // carry) still asks them the same question, and their answer still resumes it. Red before: the move settled the card as
  // Handled and took its answer hints away while the question was still open.
  it("keeps a person's park open when its row moves to another seat still waiting on that person, and settles it once their answer resumes the row there", async () => {
    const item = await repo.create({ sourceSession: "author@rig", destinationSession: "worker@rig", summary: "Work", body: "Work", nudge: false });
    repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human,
      summary: "May I proceed?", evidenceRef: "https://example.com/proof" });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry });
    const [alert] = await ports.listHumanAlerts({});
    expect(wire.dispatcher.dispatch("post_message", human, alert)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(repo.currentHumanRequiredEpisode(item.qitemId)?.receipt?.messageTs).toBe("1.000001"));
    repo.routeToFallbackKeepingWait(item.qitemId, "worker-two@rig", "moved with its seat", { expectState: "blocked" });
    await new Promise((r) => setTimeout(r, 25));
    expect(updates).toHaveLength(0);
    expect(messages[0]!.text).toContain("Reply in this thread after this question");
    expect(await ports.listHumanAlerts({})).toEqual([]);
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
    expect(await makeHumanReplyResolver(repo, contract)({ qitemId: item.qitemId, actorSession: human, decision: "Go ahead.",
      messageTs: "2.000001", typedReply: true })).toBe("resolved");
    expect(repo.getById(item.qitemId)).toMatchObject({ state: "in-progress", destinationSession: "worker-two@rig" });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(messages[0]!.text).toMatch(/^Answered/);
    expect(postCount).toBe(1);
  });

  // A reroute that leaves the row with a person moved the work on. The reserved human seat counts as a person, as the queue
  // reads one, even when no registered entity has its name. Red before: only a registered entity counted, so the card stayed open.
  it("settles a person's park as Handled when its row is rerouted to the reserved human seat, human@kernel, which no registered entity names", async () => {
    const item = await repo.create({ sourceSession: "author@rig", destinationSession: "worker@rig", summary: "Work", body: "Work", nudge: false });
    repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human,
      summary: "May I proceed?", evidenceRef: "https://example.com/proof" });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry });
    const [alert] = await ports.listHumanAlerts({});
    expect(wire.dispatcher.dispatch("post_message", human, alert)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(repo.currentHumanRequiredEpisode(item.qitemId)?.receipt?.messageTs).toBe("1.000001"));
    expect(registry.entities.some((entity) => entity.entityId === "human")).toBe(false);
    repo.routeToFallbackKeepingWait(item.qitemId, "human@kernel", "moved to the operator", { expectState: "blocked" });
    // A restart revisits every posted ask, so the card is read with the reroute in place.
    wire.stop(); start();
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(messages[0]!.text).toMatch(/^Handled/);
  });

  it("does not let six permanent read failures starve an ordinary primary", async () => {
    const bad = [await postAsk(), await postAsk(), await postAsk(), await postAsk(), await postAsk(), await postAsk()];
    const good = await postAsk();
    await new Promise((r) => setTimeout(r, 25)); // every still-open post's observation has drained
    vi.useFakeTimers();
    const failedReads: string[] = [];
    apiHook = (method, params) => {
      if (method !== "conversations.history" || params.latest === "7.000001") return;
      failedReads.push(String(params.latest));
      return response({ ok: false, error: "missing_scope" });
    };
    for (const item of [...bad, good]) repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    expect(repo.getById(good.qitemId)?.state).toBe("done");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.ts).toBe("7.000001");
    expect(failedReads).toHaveLength(6);
    expect(postCount).toBe(7);
  });

  it("remembers a deleted original across restarts: asked once, not again after a restart", async () => {
    const item = await postAsk();
    apiHook = (method) => method === "conversations.history" ? response({ ok: true, messages: [] }) : undefined;
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("original message unavailable"));
    await new Promise((r) => setTimeout(r, 25));
    const reads = () => methods.filter((m) => m === "conversations.history").length;
    expect(reads()).toBe(1);
    expect(repo.listTransitions(item.qitemId).filter((t) => t.transitionNote?.startsWith("slack-ask-settle-unavailable "))).toHaveLength(1);
    expect(repo.getById(item.qitemId)?.state).toBe("done");

    wire.stop(); start();
    await new Promise((r) => setTimeout(r, 50));
    expect(reads()).toBe(1);
    expect(methods).not.toContain("chat.update");
    expect(repo.listTransitions(item.qitemId).filter((t) => t.transitionNote?.startsWith("slack-ask-settle-unavailable "))).toHaveLength(1);
  });

  it("still edits a later post of the same ask after its first post was recorded as gone", async () => {
    const item = await repo.create({ sourceSession: "author@rig", destinationSession: "worker@rig",
      summary: "Choose the next step", body: "Original work", nudge: false });
    const park = () => repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: human,
      summary: "May I continue?", transitionNote: "Need the person's answer." });
    const send = async (ts: string) => {
      const [alert] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
      expect(wire.dispatcher.dispatch("post_message", human, alert)).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(repo.currentHumanRequiredEpisode(item.qitemId)?.receipt?.messageTs).toBe(ts));
    };
    const reads = (ts: string) => requests.filter((r) => new URL(r.url).searchParams.get("latest") === ts
      || new URL(r.url).searchParams.get("oldest") === ts).length;
    // The first post was deleted in Slack: reading it finds nothing.
    apiHook = (method, params) => method === "conversations.history" && params.latest === "1.000001" ? response({ ok: true, messages: [] }) : undefined;
    park(); await send("1.000001");
    repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "in-progress", transitionNote: "Answered in the pane; continuing." });
    await vi.waitFor(() => expect(repo.listTransitions(item.qitemId).some((t) => t.transitionNote?.startsWith("slack-ask-settle-unavailable ")
      && t.transitionNote.includes("message_ts=1.000001 "))).toBe(true));

    park(); await send("2.000001");
    repo.update({ qitemId: item.qitemId, actorSession: "worker@rig", state: "in-progress", transitionNote: "Second answer received." });

    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]!.ts).toBe("2.000001");
    expect(reads("1.000001")).toBe(1);
    wire.stop(); start();
    await new Promise((r) => setTimeout(r, 50));
    expect(reads("1.000001")).toBe(1);
    expect(updates).toHaveLength(1);
  });

  it("still skips a deleted original until restart when recording it as unavailable fails", async () => {
    const item = await postAsk();
    apiHook = (method) => method === "conversations.history" ? response({ ok: true, messages: [] }) : undefined;
    const update = repo.update.bind(repo);
    const spy = vi.spyOn(repo, "update").mockImplementation((input) => {
      if (input.transitionNote?.startsWith("slack-ask-settle-unavailable ")) throw new Error("disk full");
      return update(input);
    });
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("couldn't record"));
    spy.mockRestore();
    const reads = () => methods.filter((m) => m === "conversations.history").length;
    expect(reads()).toBe(1);
    expect(repo.listTransitions(item.qitemId).some((t) => t.transitionNote?.startsWith("slack-ask-settle-unavailable "))).toBe(false);

    // Another queue change re-enqueues the ask; the in-memory note keeps it from being read again.
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", transitionNote: "Follow-up note." });
    await new Promise((r) => setTimeout(r, 50));
    expect(reads()).toBe(1);

    // Nothing durable was written, so a restart asks Slack once more and records it this time.
    wire.stop(); start();
    await vi.waitFor(() => expect(repo.listTransitions(item.qitemId).filter((t) => t.transitionNote?.startsWith("slack-ask-settle-unavailable "))).toHaveLength(1));
    expect(reads()).toBe(2);
    expect(methods).not.toContain("chat.update");
  });

  it("retries an edit refused as cant_update_message after a restart, once the token can edit it", async () => {
    const item = await postAsk();
    apiHook = (method) => method === "chat.update" ? response({ ok: false, error: "cant_update_message" }) : undefined;
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("cant_update_message"));
    const edits = () => methods.filter((m) => m === "chat.update").length;
    expect(edits()).toBe(1);
    expect(repo.listTransitions(item.qitemId).some((t) => t.transitionNote?.startsWith("slack-ask-settle-unavailable "))).toBe(false);

    // Skipped until restart: another queue change doesn't try the edit again.
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", transitionNote: "Follow-up note." });
    await new Promise((r) => setTimeout(r, 50));
    expect(edits()).toBe(1);

    // The token is corrected and the daemon restarts: the same message is edited.
    wire.stop(); apiHook = undefined; start();
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]!.ts).toBe("1.000001");
    expect(repo.listTransitions(item.qitemId).some((t) => t.transitionNote?.startsWith("slack-ask-settled "))).toBe(true);
  });

  it("keeps retrying after a restart when the failure isn't about the message itself", async () => {
    const item = await postAsk();
    apiHook = (method) => method === "conversations.history" ? response({ ok: false, error: "not_in_channel" }) : undefined;
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on" });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("not_in_channel"));
    expect(repo.listTransitions(item.qitemId).some((t) => t.transitionNote?.startsWith("slack-ask-settle-unavailable "))).toBe(false);
    wire.stop(); apiHook = undefined; start();
    await vi.waitFor(() => expect(updates).toHaveLength(1));
  });

  it("shows a later close's explanation after the same direct ask was reopened", async () => {
    const item = await postAsk();
    wire.stop(); vi.useFakeTimers();
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "no-follow-on", transitionNote: "Initial completion." });
    start(); await vi.advanceTimersByTimeAsync(0);
    expect(updates).toHaveLength(1);
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "pending", reopen: true, transitionNote: "Need another decision." });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages[0]!.text).toMatch(/^Open again/);
    await vi.advanceTimersByTimeAsync(15_000);
    repo.update({ qitemId: item.qitemId, actorSession: "author@rig", state: "done", closureReason: "superseded", transitionNote: "The later work replaced this ask." });
    await vi.advanceTimersByTimeAsync(0);
    expect(updates).toHaveLength(3);
    expect(messages[0]!.text).toMatch(/^Done · \d{4}-/);
    expect(String(messages[0]!.text).split("\n")[0]).not.toContain("superseded");
    expect(repo.getById(item.qitemId)?.closureReason).toBe("superseded");
    expect(messages[0]!.text).toContain("The later work replaced this ask.");
    expect(postCount).toBe(1);
  });

  describe("a cross-host handoff's delivery record on a settled ask", () => {
    async function canceledByAPerson() {
      const item = await postAsk();
      repo.update({ qitemId: item.qitemId, actorSession: human, state: "canceled", transitionNote: "Not needed any more." });
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(messages[0]!.text).toMatch(/^Canceled · .* by person@external · Not needed any more\./);
      return item;
    }
    const addRecord = (qitemId: string) => {
      const source = repo.getById(qitemId)!;
      const record = repo.recordKeptHandoff({ source, fromSession: human, toSession: "_ops-agent@rig-b", successorId: "qitem-remote-1", hostId: "vps-b", receiver: "", boundary: 0 });
      expect(record).not.toBeNull();
      expect(repo.listTransitions(qitemId).at(-1)!.transitionNote).toContain("cross-host-handoff-kept ");
    };

    it("keeps the person who canceled it as the closer, with their note, and doesn't edit the card again", async () => {
      const item = await canceledByAPerson();
      const settled = messages[0]!.text;
      addRecord(item.qitemId);
      await new Promise((r) => setTimeout(r, 50));
      expect(messages[0]!.text).toBe(settled);
      expect(updates).toHaveLength(1);
      expect(String(messages[0]!.text)).not.toContain("cross-host-handoff-kept");
      expect(String(messages[0]!.text)).not.toContain(REPLY_TO_CHOICE_ACTOR);
    });

    it("and so does a card recovered after a restart", async () => {
      const item = await canceledByAPerson();
      const settled = messages[0]!.text;
      wire.stop();
      addRecord(item.qitemId);
      start();
      await new Promise((r) => setTimeout(r, 50));
      expect(messages[0]!.text).toBe(settled);
      expect(updates).toHaveLength(1);
      expect(postCount).toBe(1);
    });

    it("a card that was waiting for its first edit when the record arrived names the person, not the record", async () => {
      const item = await postAsk();
      wire.stop();
      repo.update({ qitemId: item.qitemId, actorSession: human, state: "canceled", transitionNote: "Not needed any more." });
      addRecord(item.qitemId);
      start();
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(messages[0]!.text).toMatch(/^Canceled · .* by person@external · Not needed any more\./);
      expect(String(messages[0]!.text)).not.toContain(REPLY_TO_CHOICE_ACTOR);
      expect(String(messages[0]!.text)).not.toContain("cross-host-handoff-kept");
    });

    it("a note a caller writes in the record's form under the daemon's name is still the closer's note", async () => {
      const item = await postAsk();
      wire.stop();
      repo.update({ qitemId: item.qitemId, actorSession: human, state: "canceled", transitionNote: "Not needed any more." });
      // A note the daemon would write for a record, but with a caller's provenance: only that makes it not a record.
      const note = keptHandoffNote({ toSession: "_ops-agent@rig-b", hostId: "vps-b", successor: "qitem-remote-1", late: false, receiver: "self:host-remote" })!;
      repo.update({ qitemId: item.qitemId, actorSession: REPLY_TO_CHOICE_ACTOR, identityProvenance: "claimed:v1", transitionNote: note });
      start();
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(messages[0]!.text).toContain(`by ${REPLY_TO_CHOICE_ACTOR}`);
      expect(messages[0]!.text).toContain(note);
    });
  });
});
