import { describe, it, expect } from "vitest";
import { InboundRouter, REFUSED_MESSAGE_REPLIES, type SlackEvent, type InboundSenderResolution } from "../src/domain/gateway/slack/inbound.js";
import { SeenStore, DeadLetterStore, type StateFsOps } from "../src/domain/gateway/slack/state-store.js";

// A person OpenRig doesn't know writes in a channel it reads. Their message goes to no agent, and before this they heard
// nothing: silence read as if an agent were working on it. Now they get one short reply in their message's thread saying it
// went to no one, why, and how to be let in. Once per message, at most once an hour per person, never for history a recovery
// replays, and never as acceptance.

function memFs(): StateFsOps {
  const files = new Map<string, string>();
  return {
    readFileSync: (p) => { if (!files.has(p)) throw new Error("ENOENT"); return files.get(p)!; },
    appendFileSync: (p, d) => files.set(p, (files.get(p) ?? "") + d),
    writeFileSync: (p, d) => files.set(p, d),
    rename: (a, b) => { files.set(b, files.get(a) ?? ""); files.delete(a); },
    mkdirp: () => {},
  };
}
const clock = () => new Date("2026-12-22T18:00:00Z");
const ev = (o: Partial<SlackEvent> = {}): SlackEvent => ({ type: "message", user: "USTRANGER", text: "can someone look at the build?", ts: "300.1", channel: "C1", ...o });

// `post`: what the n-th reply's post does (1-based), for a post that's slow, fails or throws.
function makeRouter(resolveSender: () => InboundSenderResolution, opts: { posted?: boolean; post?: (n: number) => Promise<boolean> } = {}) {
  const fs = memFs();
  let now = Date.parse("2026-12-22T18:00:00Z");
  const creates: unknown[] = [];
  const replies: Array<{ channel?: string; threadTs: string; text: string }> = [];
  const queue = { createQitem: async (input: unknown) => { creates.push(input); return "qitem-in-1"; } };
  const router = new InboundRouter({
    queue, seen: new SeenStore("/s.jsonl", fs, clock), deadLetter: new DeadLetterStore<SlackEvent>("/d.jsonl", fs, clock),
    destination: "operator-agent@kernel", resolveSender, now: () => now,
    acknowledgeAnswer: async (input) => { replies.push(input); return opts.post ? opts.post(replies.length) : opts.posted ?? true; },
  });
  return { router, creates, replies, advance: (ms: number) => { now += ms; } };
}
const unregistered = (): InboundSenderResolution => ({ admitted: false, refused: "unregistered", teaching: "'USTRANGER' is not a registered human" });

describe("a refused Slack message gets a truthful reply, not silence", () => {
  it("tells the sender in their message's thread that it went to no one, and how to be let in; nothing is created", async () => {
    const { router, creates, replies } = makeRouter(unregistered);
    const r = await router.route(ev());
    expect(r.disposition).toBe("refused");
    expect(creates).toHaveLength(0);
    expect(replies).toEqual([{ channel: "C1", threadTs: "300.1", text: REFUSED_MESSAGE_REPLIES.unregistered }]);
    expect(replies[0]!.text).toMatch(/wasn't passed on to anyone/);
    expect(replies[0]!.text).toMatch(/rig gateway human add/);
    expect(replies[0]!.text).toMatch(/rig gateway channel add/);
  });

  it("a refused reply in a thread answers in that thread, under its root", async () => {
    const { router, replies } = makeRouter(unregistered);
    await router.route(ev({ ts: "300.2", thread_ts: "290.0" }));
    expect(replies).toEqual([expect.objectContaining({ threadTs: "290.0" })]);
  });

  it("a mention arrives as two events for one message, and Slack can redeliver: one reply", async () => {
    const { router, replies } = makeRouter(unregistered);
    await router.route(ev());
    await router.route(ev({ type: "app_mention" }));
    await router.route(ev());
    expect(replies).toHaveLength(1);
  });

  it("at most one reply an hour per person; the next hour's message is told again", async () => {
    const { router, replies, advance } = makeRouter(unregistered);
    await router.route(ev({ ts: "300.1" }));
    advance(10 * 60 * 1000);
    await router.route(ev({ ts: "301.1" }));
    expect(replies).toHaveLength(1);
    advance(51 * 60 * 1000);
    await router.route(ev({ ts: "302.1" }));
    expect(replies.map((r) => r.threadTs)).toEqual(["300.1", "302.1"]);
  });

  it("two messages from one person while the first reply is still posting: one reply; another person is told on their own", async () => {
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    // People often send two lines as two messages, and Slack's events arrive without waiting for each other's handling.
    const { router, replies } = makeRouter(unregistered, { post: async (n) => { if (n === 1) await slow; return true; } });
    const first = router.route(ev({ ts: "300.1" }));
    const second = router.route(ev({ ts: "300.2" }));
    const other = router.route(ev({ user: "UOTHER", ts: "300.3" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    expect((await Promise.all([first, second, other])).map((r) => r.disposition)).toEqual(["refused", "refused", "refused"]);
    expect(replies.map((r) => r.threadTs).sort()).toEqual(["300.1", "300.3"]);
  });

  it("a reply that didn't land gives the person's hour back: their next message is told, and the one after waits the hour", async () => {
    const { router, replies } = makeRouter(unregistered, { post: async (n) => { if (n === 1) throw new Error("slack unavailable"); return true; } });
    await router.route(ev({ ts: "300.1" }));
    await router.route(ev({ ts: "301.1" }));
    await router.route(ev({ ts: "302.1" }));
    expect(replies.map((r) => r.threadTs)).toEqual(["300.1", "301.1"]);
  });

  it("a registry OpenRig couldn't read says so, not that the sender is unknown", async () => {
    const { router, replies } = makeRouter(() => ({ admitted: false, refused: "registry-unavailable", teaching: "human registry unavailable" }));
    await router.route(ev());
    expect(replies.map((r) => r.text)).toEqual([REFUSED_MESSAGE_REPLIES["registry-unavailable"]]);
  });

  it("history a recovery replays gets no reply", async () => {
    const { router, replies } = makeRouter(unregistered);
    const r = await router.route(ev({ recoveredAfterGap: true }));
    expect(r.disposition).toBe("refused");
    expect(replies).toHaveLength(0);
  });

  it("a reply that didn't post isn't recorded, so a redelivery can still tell the person", async () => {
    const harness = makeRouter(unregistered, { posted: false });
    await harness.router.route(ev());
    await harness.router.route(ev());
    expect(harness.replies).toHaveLength(2);
  });

  it("an admitted message gets no refusal reply", async () => {
    const { router, replies, creates } = makeRouter(() => ({ admitted: true, source: "mike@external" }));
    const r = await router.route(ev());
    expect(r.landed).toBe(true);
    expect(creates).toHaveLength(1);
    expect(replies).toHaveLength(0);
  });
});
