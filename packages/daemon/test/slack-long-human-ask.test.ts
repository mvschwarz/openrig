// #897 — a human ask longer than one Slack message is delivered as numbered replies in the
// primary's thread instead of being refused, and an ask that still can't be posted tells the
// seat that asked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { runStuckSweep } from "../src/domain/queue-stuck-sweep.js";
import { SLACK_SECTION_CAP, SLACK_TEXT_CAP, splitForSlack, escapeSlackText } from "../src/domain/gateway/slack/message.js";
import { MAX_HUMAN_MESSAGE_PARTS, subsystemSlackDeliver } from "../src/domain/gateway/slack/slack-delivery.js";
import { SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { buildSlackGatewayWire } from "../src/domain/gateway/slack/slack-subsystem.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/domain/gateway/slack/config.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import type { OutboundDecision } from "../src/domain/gateway/protocol.js";
import type { FetchImpl } from "../src/domain/gateway/slack/slack-api.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const registry = { ok: true as const, entities: [{ entityId: "human-founder", class: "human" as const, displayName: "Founder", address: "human-founder@external", connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UFOUNDER" }], prefs: { deliveryClass: "A" as const } }] };
const request = { humanAlert: true, sourceSession: "author@rig", destinationSession: "human-founder@external", summary: "Approve the rollout plan?", evidenceRef: "/private/retained-proof.md", nudge: false };
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const unescape = (s: string) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const NOTE = "\n\nThe rest of this brief follows in this thread.";

// Paragraphs, Slack control characters and astral characters, over four messages long.
const paragraph = (n: number) => `Paragraph ${n}: the plan touches <service> & its users 😀 and needs a yes. `.repeat(12);
const longBody = `${Array.from({ length: 12 }, (_, i) => paragraph(i + 1)).join("\n\n")}\nAction: approve or hold.`;

type Post = { text: string; blocks: Array<{ type: string; text?: { text: string } }>; thread_ts?: string };

describe("long human asks (#897)", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "long-human-ask-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  const stores = (name: string) => ({
    delivered: new SeenStore(join(home, `${name}-delivered`)),
    attempted: new SeenStore(join(home, `${name}-attempted`)),
    outboundSeen: new SeenStore(join(home, `${name}-seen`)),
  });
  const decision = (id: string, payload: Record<string, unknown>): OutboundDecision =>
    ({ kind: "outbound_decision", decisionId: id, op: "post_message", entityBindingRef: request.destinationSession, payload: { ...request, qitemId: `q-${id}`, ...payload } });
  const recorder = (posts: Post[]): FetchImpl => async (_url, init) => {
    posts.push(JSON.parse(String(init?.body)));
    return reply({ ok: true, ts: `${posts.length}.1` });
  };

  it("posts a brief over one message's limit as numbered thread replies, losing nothing", async () => {
    const posts: Post[] = [];
    const onPosted = vi.fn();
    const questions = [{ id: "go", question: "Roll out?", options: [{ id: "yes", label: "Yes" }, { id: "hold", label: "Hold" }] }];
    const deliver = subsystemSlackDeliver({ ...stores("long"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts), onPosted });
    expect(await deliver(decision("long", { body: longBody, humanQuestions: questions }))).toEqual({ ok: true });

    expect(posts.length).toBeGreaterThan(3);
    expect(posts[0]!.thread_ts).toBeUndefined();
    for (const p of posts.slice(1)) expect(p.thread_ts).toBe("1.1");
    for (const p of posts) {
      expect(p.text.length).toBeLessThanOrEqual(SLACK_TEXT_CAP);
      for (const b of p.blocks) if (b.text) expect(b.text.text.length).toBeLessThanOrEqual(SLACK_SECTION_CAP);
      expect(p.text).not.toContain("�");
    }
    // The options stay on the primary; each reply is numbered.
    expect(posts[0]!.blocks.some((b) => b.type === "actions")).toBe(true);
    expect(posts.slice(1).some((p) => p.blocks.some((b) => b.type === "actions"))).toBe(false);
    posts.slice(1).forEach((p, i) => expect(p.text).toContain(`Continued (${i + 2} of ${posts.length})`));
    // Joined back, the parts are the whole brief.
    const bodies = posts.map((p) => unescape(p.blocks[2]!.text!.text));
    expect(bodies[0]!.endsWith(NOTE)).toBe(true);
    expect([bodies[0]!.slice(0, -NOTE.length), ...bodies.slice(1)].join("")).toBe(longBody);
    expect(onPosted).toHaveBeenCalledOnce();
  });

  it("delivers four full questions whose thens would overflow the primary, labels only, with a long brief in the thread", async () => {
    const posts: Post[] = [];
    const questions = ["q1", "q2", "q3", "q4"].map((id) => ({ id, question: `${id} `.padEnd(100, "x"),
      options: ["a", "b", "c", "d"].map((o) => ({ id: o, label: `${id}${o} `.padEnd(75, "l"), then: `${id}${o} `.padEnd(160, "t") })) }));
    const deliver = subsystemSlackDeliver({ ...stores("then"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts) });
    expect(await deliver(decision("then", { body: longBody, humanQuestions: questions }))).toEqual({ ok: true });
    for (const p of posts) {
      expect(p.text.length).toBeLessThanOrEqual(SLACK_TEXT_CAP);
      for (const b of p.blocks) if (b.text) expect(b.text.text.length).toBeLessThanOrEqual(SLACK_SECTION_CAP);
    }
    expect(posts[0]!.blocks.filter((b) => b.type === "actions")).toHaveLength(4);
    expect(posts[0]!.text).toContain(`• ${"q4d ".padEnd(75, "l")}`);
  });

  it("leaves a brief that fits exactly as before: one message, no thread", async () => {
    const posts: Post[] = [];
    const deliver = subsystemSlackDeliver({ ...stores("short"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts) });
    expect(await deliver(decision("short", { body: "Why: restores status. Approve or hold?" }))).toEqual({ ok: true });
    expect(posts).toHaveLength(1);
    expect(posts[0]!.thread_ts).toBeUndefined();
    expect(posts[0]!.text).not.toContain("follows in this thread");
  });

  it("splits a long supplemental detail the same way after the brief", async () => {
    const posts: Post[] = [];
    const deliver = subsystemSlackDeliver({ ...stores("detail"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts) });
    const detail = "Background line with <context> & numbers.\n".repeat(150);
    expect(await deliver(decision("detail", { body: "Approve or hold?", humanDetail: detail }))).toEqual({ ok: true });
    expect(posts.length).toBeGreaterThan(2);
    // The brief fits, so the primary keeps the usual note.
    expect(unescape(posts[0]!.blocks[2]!.text!.text)).toBe("Approve or hold?\n\nSupplemental detail follows in this thread.");
    expect(posts[1]!.text).toContain(`Supplemental detail (1 of ${posts.length - 1})`);
    const pieces = posts.slice(1).map((p) => unescape(p.blocks[2]!.text!.text)).join("");
    expect(pieces).toBe(detail.trimEnd());
  });

  it("resumes an interrupted delivery without posting any part twice", async () => {
    const posted: Post[] = [];
    let calls = 0;
    const fetchImpl: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posted });
      calls++;
      if (calls === 3) throw new Error("synthetic timeout");
      const msg = { ...JSON.parse(String(init?.body)), ts: `${calls}.1` };
      posted.push(msg);
      return reply({ ok: true, ts: msg.ts });
    };
    const opts = { ...stores("resume"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl };
    expect((await subsystemSlackDeliver(opts)(decision("resume", { body: longBody }))).ok).toBe(false);
    expect(await subsystemSlackDeliver(opts)(decision("resume", { body: longBody }))).toEqual({ ok: true });
    const markers = posted.map((p) => p.text.match(/\(or-mark:[^)]+\)/)![0]);
    expect(new Set(markers).size).toBe(markers.length);
    expect(posted.length).toBe(calls - 1);
  });

  it("keeps the same cuts when the mention changes between an interrupted attempt and its retry", async () => {
    const posted: Post[] = [];
    let calls = 0;
    const fetchImpl: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posted });
      calls++;
      if (calls === 3) throw new Error("synthetic 429");
      const msg = { ...JSON.parse(String(init?.body)), ts: `${calls}.1` };
      posted.push(msg);
      return reply({ ok: true, ts: msg.ts });
    };
    // A long subject makes the complete-fallback budget, not the section cap, set the primary's room.
    let mention: string | undefined;
    const opts = { ...stores("mention"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl, resolveMentionUserId: () => mention };
    const ask = decision("mention", { body: longBody, summary: "Approve the plan? ".repeat(62) });
    expect((await subsystemSlackDeliver(opts)(ask)).ok).toBe(false);
    mention = "U0123456789";
    expect(await subsystemSlackDeliver(opts)(ask)).toEqual({ ok: true });
    // Joined back in posting order, the parts are the whole brief: nothing lost, nothing repeated.
    const bodies = posted.map((p) => unescape(p.blocks[2]!.text!.text));
    expect(bodies[0]!.endsWith(NOTE)).toBe(true);
    expect([bodies[0]!.slice(0, -NOTE.length), ...bodies.slice(1)].join("")).toBe(longBody);
  });

  // A long subject makes the complete-fallback budget decide whether a brief fits in one message.
  const nearLimitSummary = "Approve the plan? ".repeat(62);
  /** The shortest brief that fits in one message without a mention but not beside one. Probes use
   *  the delivery's own decision id: its reconcile marker is part of the message text. */
  const briefPastMention = async (id: string) => {
    const fitsBesideMention = async (length: number) => {
      const posts: Post[] = [];
      await subsystemSlackDeliver({ ...stores(`probe-${length}`), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts), resolveMentionUserId: () => "U0123456789" })(decision(id, { body: "a".repeat(length), summary: nearLimitSummary }));
      return posts.length === 1;
    };
    let fits = 0, splits = 6000;
    while (splits - fits > 1) { const mid = (fits + splits) >> 1; if (await fitsBesideMention(mid)) fits = mid; else splits = mid; }
    return "a".repeat(splits);
  };

  it.each([
    ["none, then one", undefined, "U0123456789"],
    ["one, then none", "U0123456789", undefined],
  ])("keeps one message or a split when the mention changes between an interrupted attempt and its retry (mention %s)", async (_label, before, after) => {
    const summary = nearLimitSummary;
    const body = await briefPastMention("shape");

    const posted: Post[] = [];
    const fetchImpl: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posted });
      const msg = { ...JSON.parse(String(init?.body)), ts: `${posted.length + 1}.1` };
      posted.push(msg);
      return reply({ ok: true, ts: msg.ts });
    };
    // The first attempt posts, then its receipt write fails, so the decision is retained for a retry.
    let receiptFails = true;
    const onPosted = () => { if (receiptFails) { receiptFails = false; throw new Error("synthetic receipt failure"); } };
    let mention = before;
    const opts = { ...stores("shape"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl, onPosted, resolveMentionUserId: () => mention };
    const ask = decision("shape", { body, summary });
    expect((await subsystemSlackDeliver(opts)(ask)).ok).toBe(false);
    mention = after;
    expect(await subsystemSlackDeliver(opts)(ask)).toEqual({ ok: true });
    // Joined back in posting order, what posted is the whole brief once, as one message or as a split.
    const bodies = posted.map((p) => unescape(p.blocks[2]!.text!.text));
    const first = bodies[0]!.endsWith(NOTE) ? bodies[0]!.slice(0, -NOTE.length) : bodies[0]!;
    expect([first, ...bodies.slice(1)].join("")).toBe(body);
  });

  it("posts a retry in the shape, and with the mention, its first attempt planned", async () => {
    const body = await briefPastMention("planned");
    const posted: Post[] = [];
    let calls = 0;
    const fetchImpl: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posted });
      if (++calls === 1) throw new Error("synthetic timeout before the post landed");
      const msg = { ...JSON.parse(String(init?.body)), ts: `${calls}.1` };
      posted.push(msg);
      return reply({ ok: true, ts: msg.ts });
    };
    let mention: string | undefined;
    const opts = { ...stores("planned"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl, resolveMentionUserId: () => mention };
    const ask = decision("planned", { body, summary: nearLimitSummary });
    // Without a mention the brief fits in one message, and the first attempt never lands.
    expect((await subsystemSlackDeliver(opts)(ask)).ok).toBe(false);
    // A mention that would push it past one message is resolved before the retry.
    mention = "U0123456789";
    expect(await subsystemSlackDeliver(opts)(ask)).toEqual({ ok: true });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.text).not.toContain("<@U0123456789>");
    expect(unescape(posted[0]!.blocks[2]!.text!.text)).toBe(body);
  });

  /** An ask from no seat, which is signed with the configured sender label, at the longest brief that fits
   *  in one message with the label "fixture". With a longer label it no longer fits as one message. */
  const askAtLabelLimit = async (id: string) => {
    const ask = (body: string) => decision(id, { sourceSession: undefined, body, summary: nearLimitSummary });
    const fitsWithLabel = async (length: number) => {
      const posts: Post[] = [];
      await subsystemSlackDeliver({ ...stores(`label-probe-${length}`), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts) })(ask("a".repeat(length)));
      return posts.length === 1;
    };
    let fits = 0, splits = 6000;
    while (splits - fits > 1) { const mid = (fits + splits) >> 1; if (await fitsWithLabel(mid)) fits = mid; else splits = mid; }
    return { ask, body: "a".repeat(fits) };
  };

  it("plans again, rather than refusing, when a retry can't render its recorded plan", async () => {
    const { ask, body } = await askAtLabelLimit("replan");

    const posted: Post[] = [];
    let calls = 0;
    const fetchImpl: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posted });
      if (++calls === 1) throw new Error("synthetic timeout before the post landed");
      const msg = { ...JSON.parse(String(init?.body)), ts: `${calls}.1` };
      posted.push(msg);
      return reply({ ok: true, ts: msg.ts });
    };
    const base = { ...stores("replan"), botToken: "synthetic", channel: "C", fetchImpl };
    // The first attempt plans one message, and it never lands.
    expect((await subsystemSlackDeliver({ ...base, sourceLabel: "fixture" })(ask(body))).ok).toBe(false);
    // The label grows by more than ten characters before the retry.
    expect(await subsystemSlackDeliver({ ...base, sourceLabel: "fixture-0123456789" })(ask(body))).toEqual({ ok: true });
    const bodies = posted.map((p) => unescape(p.blocks[2]!.text!.text));
    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies[0]!.endsWith(NOTE)).toBe(true);
    expect([bodies[0]!.slice(0, -NOTE.length), ...bodies.slice(1)].join("")).toBe(body);
  });

  it("acknowledges a one-message ask already in Slack, rather than refusing or repeating it", async () => {
    const { ask, body } = await askAtLabelLimit("landed");
    const posted: Post[] = [];
    let calls = 0;
    const fetchImpl: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posted });
      const msg = { ...JSON.parse(String(init?.body)), ts: `${++calls}.1` };
      posted.push(msg);
      if (calls === 1) throw new Error("synthetic timeout after the post landed");
      return reply({ ok: true, ts: msg.ts });
    };
    const failed = vi.fn();
    const onPosted = vi.fn();
    const base = { ...stores("landed"), botToken: "synthetic", channel: "C", fetchImpl, onTransportFailed: failed, onPosted };
    // The first attempt's one message lands, but its response is lost.
    expect((await subsystemSlackDeliver({ ...base, sourceLabel: "fixture" })(ask(body))).ok).toBe(false);
    // A longer label before the retry: the recorded one message no longer renders, but it is the whole
    // ask and it is in Slack, so the retry records it as delivered, with its real ts for thread replies.
    expect(await subsystemSlackDeliver({ ...base, sourceLabel: "fixture-0123456789" })(ask(body))).toEqual({ ok: true });
    expect(posted).toHaveLength(1);
    expect(onPosted).toHaveBeenCalledWith(expect.anything(), "1.1", undefined);
    expect(failed.mock.calls.map((call) => call[1])).not.toContain("human-message-unrenderable");
  });

  // #192 channel map: a long ask can post to a mapped channel, so the check for its first message
  // looks there, and each part is reported with the channel it went to.
  const channelAware = (posted: Array<Post & { channel: string; ts: string }>, scanned: string[], onPost: (n: number) => void = () => {}): FetchImpl => async (url, init) => {
    const raw = String(init?.body ?? "");
    const fields = raw.startsWith("{") ? JSON.parse(raw) as Record<string, string> : Object.fromEntries(new URLSearchParams(raw));
    if (!url.endsWith("chat.postMessage")) {
      const channel = new URL(url).searchParams.get("channel") ?? fields.channel ?? "";
      scanned.push(channel);
      return reply({ ok: true, messages: posted.filter((m) => m.channel === channel) });
    }
    const msg = { ...JSON.parse(raw), ts: `${posted.length + 1}.1` };
    posted.push(msg);
    onPost(posted.length);
    return reply({ ok: true, ts: msg.ts });
  };

  it("with a channel map, a retry finds a one-message ask already in its mapped channel and does not post it again", async () => {
    const { ask, body } = await askAtLabelLimit("mapped-landed");
    const posted: Array<Post & { channel: string; ts: string }> = [];
    const scanned: string[] = [];
    const lost = channelAware(posted, scanned, (n) => { if (n === 1) throw new Error("synthetic timeout after the post landed"); });
    const onPosted = vi.fn();
    const base = { ...stores("mapped-landed"), botToken: "synthetic", channel: "C0DEFAULT", resolveChannel: () => "C0EXAMPLE2", pinChannel: true, fetchImpl: lost, onPosted };
    // The first attempt's one message lands in the mapped channel, but its response is lost.
    expect((await subsystemSlackDeliver({ ...base, sourceLabel: "fixture" })(ask(body))).ok).toBe(false);
    expect(posted.map((p) => p.channel)).toEqual(["C0EXAMPLE2"]);
    // A longer label: the recorded one message no longer renders; the check must look in the mapped channel.
    expect(await subsystemSlackDeliver({ ...base, sourceLabel: "fixture-0123456789" })(ask(body))).toEqual({ ok: true });
    expect(posted).toHaveLength(1); // no second post anywhere
    expect(scanned.length).toBeGreaterThan(0);
    expect(new Set(scanned)).toEqual(new Set(["C0EXAMPLE2"]));
    expect(onPosted).toHaveBeenCalledWith(expect.anything(), "1.1", undefined);
  });

  it("with a channel map, every part of a long ask goes to the mapped channel and is reported with it", async () => {
    const posted: Array<Post & { channel: string; ts: string }> = [];
    const onPostedPart = vi.fn();
    const deliver = subsystemSlackDeliver({ ...stores("mapped-long"), botToken: "synthetic", channel: "C0DEFAULT", resolveChannel: () => "C0EXAMPLE2", pinChannel: true, sourceLabel: "fixture", fetchImpl: channelAware(posted, []), onPostedPart });
    expect(await deliver(decision("mapped-long", { body: longBody }))).toEqual({ ok: true });
    expect(posted.length).toBeGreaterThan(2);
    expect(new Set(posted.map((p) => p.channel))).toEqual(new Set(["C0EXAMPLE2"]));
    expect(onPostedPart).toHaveBeenCalledTimes(posted.length - 1);
    for (const call of onPostedPart.mock.calls) expect(call.slice(2)).toEqual(["1.1", "C0EXAMPLE2"]);
  });

  it("without a map, the first-message check still looks in the default channel only", async () => {
    const { ask, body } = await askAtLabelLimit("unmapped-landed");
    const posted: Array<Post & { channel: string; ts: string }> = [];
    const scanned: string[] = [];
    const lost = channelAware(posted, scanned, (n) => { if (n === 1) throw new Error("synthetic timeout after the post landed"); });
    const base = { ...stores("unmapped-landed"), botToken: "synthetic", channel: "C0DEFAULT", fetchImpl: lost };
    expect((await subsystemSlackDeliver({ ...base, sourceLabel: "fixture" })(ask(body))).ok).toBe(false);
    expect(await subsystemSlackDeliver({ ...base, sourceLabel: "fixture-0123456789" })(ask(body))).toEqual({ ok: true });
    expect(posted).toHaveLength(1);
    expect(new Set(scanned)).toEqual(new Set(["C0DEFAULT"]));
  });

  it("still refuses a one-message ask whose history scan is incomplete, rather than marking it delivered", async () => {
    const { ask, body } = await askAtLabelLimit("unverified");
    const posted: Post[] = [];
    let calls = 0;
    const fetchImpl: FetchImpl = async (url, init) => {
      // One readable page that says there is more, with no cursor: the scan can't rule the message in or out.
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: [], has_more: true });
      if (++calls === 1) throw new Error("synthetic timeout; the post may or may not have landed");
      const msg = { ...JSON.parse(String(init?.body)), ts: `${calls}.1` };
      posted.push(msg);
      return reply({ ok: true, ts: msg.ts });
    };
    const failed = vi.fn();
    const onPosted = vi.fn();
    const base = { ...stores("unverified"), botToken: "synthetic", channel: "C", fetchImpl, onTransportFailed: failed, onPosted };
    expect((await subsystemSlackDeliver({ ...base, sourceLabel: "fixture" })(ask(body))).ok).toBe(false);
    const retry = await subsystemSlackDeliver({ ...base, sourceLabel: "fixture-0123456789" })(ask(body));
    expect(retry).toMatchObject({ ok: false, class: "human-message-unrenderable" });
    expect(posted).toHaveLength(0);
    expect(onPosted).not.toHaveBeenCalled();
    expect(failed).toHaveBeenLastCalledWith(expect.anything(), "human-message-unrenderable", expect.any(String), true);
  });

  it("refuses the rest, loudly, when a split's first part is in Slack and the rest no longer renders", async () => {
    const ask = decision("partial", { sourceSession: undefined, body: "a".repeat(4000), summary: nearLimitSummary });
    const posted: Post[] = [];
    let calls = 0;
    const fetchImpl: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posted });
      if (++calls === 2) throw new Error("synthetic timeout before the reply landed");
      const msg = { ...JSON.parse(String(init?.body)), ts: `${calls}.1` };
      posted.push(msg);
      return reply({ ok: true, ts: msg.ts });
    };
    const failed = vi.fn();
    const base = { ...stores("partial"), botToken: "synthetic", channel: "C", fetchImpl, onTransportFailed: failed };
    expect((await subsystemSlackDeliver({ ...base, sourceLabel: "fixture" })(ask)).ok).toBe(false);
    expect(posted).toHaveLength(1);
    // A sender label past its 2,000-unit limit renders no part at all, and the first part is already posted.
    const retry = await subsystemSlackDeliver({ ...base, sourceLabel: "x".repeat(2001) })(ask);
    expect(retry).toMatchObject({ ok: false, class: "human-message-unrenderable" });
    expect(posted).toHaveLength(1);
    expect(failed).toHaveBeenLastCalledWith(expect.anything(), "human-message-unrenderable", expect.any(String), true);
  });

  it("reports each reply part with its ask's root, so a reaction on it can find the ask (#899)", async () => {
    const posts: Post[] = [];
    const onPostedPart = vi.fn();
    const deliver = subsystemSlackDeliver({ ...stores("parts"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts), onPostedPart });
    expect(await deliver(decision("parts", { body: longBody }))).toEqual({ ok: true });
    expect(posts.length).toBeGreaterThan(2);
    expect(onPostedPart.mock.calls.map((call) => [call[1], call[2]])).toEqual(posts.slice(1).map((_, i) => [`${i + 2}.1`, "1.1"]));
  });

  it("reports every message of an ask posted into an existing thread, first message included (#899)", async () => {
    // A later notification in the ask's own thread, or an ask posted into another thread: its first message is a reply.
    const shortPosts: Post[] = [];
    const shortParts = vi.fn();
    const onPostedRoot = vi.fn();
    const short = subsystemSlackDeliver({ ...stores("threaded"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(shortPosts), resolveThreadTs: () => "9.9", onPostedPart: shortParts, onPostedRoot });
    expect(await short(decision("threaded", { body: "Why: restores status. Approve or hold?" }))).toEqual({ ok: true });
    expect(shortPosts.map((p) => p.thread_ts)).toEqual(["9.9"]);
    expect(onPostedRoot).not.toHaveBeenCalled();
    expect(shortParts.mock.calls.map((call) => [call[0].qitemId, call[1], call[2]])).toEqual([["q-threaded", "1.1", "9.9"]]);

    const longPosts: Post[] = [];
    const longParts = vi.fn();
    const long = subsystemSlackDeliver({ ...stores("threaded-long"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(longPosts), resolveThreadTs: () => "9.9", onPostedPart: longParts });
    expect(await long(decision("threaded-long", { body: longBody }))).toEqual({ ok: true });
    expect(longPosts.length).toBeGreaterThan(2);
    expect(longParts.mock.calls.map((call) => [call[0].qitemId, call[1], call[2]])).toEqual(longPosts.map((_, i) => ["q-threaded-long", `${i + 1}.1`, "9.9"]));

    // The first message landed in the thread but its response was lost: the retry finds it there and reports it.
    const landed: Post[] = [];
    let calls = 0;
    const lostResponse: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: landed });
      const msg = { ...JSON.parse(String(init?.body)), ts: `${++calls}.1` };
      landed.push(msg);
      if (calls === 1) throw new Error("synthetic timeout after the post landed");
      return reply({ ok: true, ts: msg.ts });
    };
    const reconciledParts = vi.fn();
    const base = { ...stores("threaded-landed"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: lostResponse, resolveThreadTs: () => "9.9", onPostedPart: reconciledParts, onPostedRoot };
    const ask = decision("threaded-landed", { body: "Why: restores status. Approve or hold?" });
    expect((await subsystemSlackDeliver(base)(ask)).ok).toBe(false);
    expect(reconciledParts).not.toHaveBeenCalled();
    expect(await subsystemSlackDeliver(base)(ask)).toEqual({ ok: true });
    expect(landed).toHaveLength(1);
    expect(onPostedRoot).not.toHaveBeenCalled();
    expect(reconciledParts.mock.calls.map((call) => [call[0].qitemId, call[1], call[2]])).toEqual([["q-threaded-landed", "1.1", "9.9"]]);
  });

  it("keeps the recorded cuts when only parts already delivered would no longer fit", async () => {
    // The primary is cut to the limit; the reply after it is shorter, so it still fits beside a longer label.
    const brief = "a".repeat(4000);
    const ask = decision("rest", { sourceSession: undefined, body: brief, summary: nearLimitSummary });
    const posted: Post[] = [];
    let calls = 0;
    const fetchImpl: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posted });
      if (++calls === 2) throw new Error("synthetic timeout before the reply landed");
      const msg = { ...JSON.parse(String(init?.body)), ts: `${calls}.1` };
      posted.push(msg);
      return reply({ ok: true, ts: msg.ts });
    };
    const base = { ...stores("rest"), botToken: "synthetic", channel: "C", fetchImpl };
    expect((await subsystemSlackDeliver({ ...base, sourceLabel: "fixture" })(ask)).ok).toBe(false);
    expect(posted).toHaveLength(1);
    expect(await subsystemSlackDeliver({ ...base, sourceLabel: "fixture-0123456789" })(ask)).toEqual({ ok: true });
    // Joined back in posting order, the parts are the whole brief: nothing lost, nothing repeated.
    const bodies = posted.map((p) => unescape(p.blocks[2]!.text!.text));
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.endsWith(NOTE)).toBe(true);
    expect([bodies[0]!.slice(0, -NOTE.length), ...bodies.slice(1)].join("")).toBe(brief);
  });

  it("redacts secrets before cutting, so no part carries a piece of one", async () => {
    const posts: Post[] = [];
    const deliver = subsystemSlackDeliver({ ...stores("secret"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts) });
    // Assembled at run time so the fixture isn't flagged as a real token.
    const token = ["xoxb", "1234567890", "ABCDEFGHIJKLMNOP"].join("-");
    const body = Array.from({ length: 40 }, (_, i) => `${"a".repeat(140 + i)} ${token}`).join(" ");
    expect(await deliver(decision("secret", { body }))).toEqual({ ok: true });
    expect(posts.length).toBeGreaterThan(1);
    const all = JSON.stringify(posts);
    expect(all).not.toContain("xoxb-");
    expect(all).not.toContain("ABCDEFGHIJ");
    expect(all).toContain("[redacted-secret]");
  });

  it("a brief that fits in 20 messages labels-only but needs 21 with its thens is delivered labels-only, and a retry replays that plan", async () => {
    const questions = ["q1", "q2"].map((id) => ({ id, question: `${id}?`,
      options: ["a", "b", "c", "d"].map((o) => ({ id: o, label: `${id}${o}`, then: `${id}${o} `.padEnd(160, "t") })) }));
    const bare = questions.map((q) => ({ ...q, options: q.options.map(({ then: _then, ...o }) => o) }));
    const brief = (words: number) => `${"word ".repeat(words)}end.`;
    let n = 0;
    const postsFor = async (words: number, qs: unknown) => {
      const posts: Post[] = [];
      const deliver = subsystemSlackDeliver({ ...stores(`probe-${n++}`), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts) });
      // The delivery's own decision id: its reconcile marker is part of the message text.
      const out = await deliver(decision("bare-plan", { body: brief(words), humanQuestions: qs }));
      return out.ok ? posts.length : Infinity;
    };
    // The longest brief that labels-only fits in 20 messages.
    let lo = 1000, hi = (SLACK_SECTION_CAP * MAX_HUMAN_MESSAGE_PARTS) / 5;
    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (await postsFor(mid, bare) <= MAX_HUMAN_MESSAGE_PARTS) lo = mid; else hi = mid - 1; }
    expect(await postsFor(lo, bare)).toBe(MAX_HUMAN_MESSAGE_PARTS);

    expect(await postsFor(lo, questions)).toBe(MAX_HUMAN_MESSAGE_PARTS);
    // Interrupted after two posts, then retried: the retry replays the labels-only plan, so the parts join up exactly.
    const posts: Post[] = [];
    let calls = 0;
    const fetchImpl: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posts });
      calls++;
      if (calls === 3) throw new Error("synthetic 429");
      const msg = { ...JSON.parse(String(init?.body)), ts: `${calls}.1` };
      posts.push(msg);
      return reply({ ok: true, ts: msg.ts });
    };
    const opts = { ...stores("bare-plan"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl };
    const ask = decision("bare-plan", { body: brief(lo), humanQuestions: questions });
    expect((await subsystemSlackDeliver(opts)(ask)).ok).toBe(false);
    expect(await subsystemSlackDeliver(opts)(ask)).toEqual({ ok: true });
    expect(posts).toHaveLength(MAX_HUMAN_MESSAGE_PARTS);
    const bodies = posts.map((p) => unescape(p.blocks[2]!.text!.text));
    expect([bodies[0]!.slice(0, -NOTE.length), ...bodies.slice(1)].join("")).toBe(brief(lo));
    expect(posts[0]!.blocks.filter((b) => b.type === "actions")).toHaveLength(2);
    expect(posts.map((p) => p.text).join("\n")).not.toContain("tttt");
  });

  it("a brief whose first message has no room for any body with its thens is delivered labels-only, and a retry replays that plan", async () => {
    // One long question with four long thens: with them, the first message's frame leaves no room for the body at all.
    const questions = [{ id: "q", question: "q".repeat(450), options: ["A", "B", "C", "D"].map((label) => ({ id: label.toLowerCase(), label, then: "&".repeat(160) })) }];
    const body = "x".repeat(4000);
    const posts: Post[] = [];
    let calls = 0;
    const fetchImpl: FetchImpl = async (url, init) => {
      if (!url.endsWith("chat.postMessage")) return reply({ ok: true, messages: posts });
      calls++;
      if (calls === 2) throw new Error("synthetic 429");
      const msg = { ...JSON.parse(String(init?.body)), ts: `${calls}.1` };
      posts.push(msg);
      return reply({ ok: true, ts: msg.ts });
    };
    const opts = { ...stores("no-room"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl };
    const ask = decision("no-room", { summary: "Pick", body, humanQuestions: questions });
    expect((await subsystemSlackDeliver(opts)(ask)).ok).toBe(false);
    expect(await subsystemSlackDeliver(opts)(ask)).toEqual({ ok: true });
    expect(posts.length).toBeGreaterThan(1);
    const bodies = posts.map((p) => unescape(p.blocks[2]!.text!.text));
    expect([bodies[0]!.slice(0, -NOTE.length), ...bodies.slice(1)].join("")).toBe(body);
    expect(posts[0]!.blocks.filter((b) => b.type === "actions")).toHaveLength(1);
    expect(posts.map((p) => p.text).join("\n")).not.toContain("&&&&");
  });

  it("on a brief that spans several messages, the thens never take brief text out of the message with the buttons", async () => {
    const questions = ["q1", "q2"].map((id) => ({ id, question: `${id}?`,
      options: ["a", "b"].map((o) => ({ id: o, label: `${id}${o}`, then: `${id}${o} `.padEnd(200, "t") })) }));
    const bare = questions.map((q) => ({ ...q, options: q.options.map(({ then: _then, ...o }) => o) }));
    const body = paragraph(1).repeat(8);
    const postsOf = async (name: string, qs: unknown) => {
      const posts: Post[] = [];
      expect(await subsystemSlackDeliver({ ...stores(name), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts) })(
        decision("moved", { body, humanQuestions: qs }))).toEqual({ ok: true });
      return posts;
    };
    const labelsOnly = await postsOf("moved-bare", bare);
    expect(labelsOnly.length).toBeGreaterThan(1);
    const withThens = await postsOf("moved-then", questions);
    // The message with the buttons carries as much of the brief as it would without any thens, so the thens give way.
    expect(withThens[0]!.blocks[2]!.text!.text).toBe(labelsOnly[0]!.blocks[2]!.text!.text);
    expect(withThens.map((p) => p.text).join("\n")).not.toContain("tttt");
    // A brief that fits in one message keeps its thens.
    const one: Post[] = [];
    const short = await subsystemSlackDeliver({ ...stores("moved-short"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(one) })(
      decision("moved", { body: "Short brief.", humanQuestions: questions }));
    expect(short).toEqual({ ok: true });
    expect(one).toHaveLength(1);
    expect(one[0]!.text).toContain("tttt");
  });

  it("still refuses what can't fit, with no post and a visible reason", async () => {
    const fetchImpl = vi.fn();
    const failed = vi.fn();
    const deliver = subsystemSlackDeliver({ ...stores("huge"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl, onTransportFailed: failed });
    const huge = "word ".repeat((SLACK_SECTION_CAP * MAX_HUMAN_MESSAGE_PARTS) / 5 + 1000);
    expect(await deliver(decision("huge", { body: huge }))).toMatchObject({ ok: false, class: "human-message-unrenderable" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect(failed.mock.calls[0]![2]).toMatch(/Slack messages \(maximum 20\)/);
  });

  it("cuts on a boundary and never inside a surrogate pair or an escape", () => {
    const text = `${"😀".repeat(700)}\n${"<&>".repeat(400)}`;
    const pieces = splitForSlack(text, () => 1000);
    expect(pieces.join("")).toBe(text);
    for (const piece of pieces) {
      expect(escapeSlackText(piece).length).toBeLessThanOrEqual(1000);
      expect(/[\uD800-\uDBFF]$/.test(piece)).toBe(false);
    }
    // No boundary within the first room: a hard cut between pairs. Then the line end wins.
    expect(pieces[0]).toBe("😀".repeat(500));
    expect(pieces[1]).toBe(`${"😀".repeat(200)}\n`);
  });

  it("tells the asking seat once when an ask can't be posted", async () => {
    const db = createAllMigrationsTestDb();
    const repo = new QueueRepository(db, new EventBus(db), { loadHumanRegistry: () => registry });
    const huge = "word ".repeat((SLACK_SECTION_CAP * MAX_HUMAN_MESSAGE_PARTS) / 5 + 1000);
    const item = await repo.create({ ...request, body: huge });
    const secrets = join(home, "fake.env"); writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n");
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEST", secretsEnvFile: secrets }, home);
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => reply({ ok: true, ts: "1.1" }));
    const wire = buildSlackGatewayWire({ home, queueRepo: repo, registry: { loadHumanRegistry: () => registry, resolveSlackHandle }, fetchImpl });
    try {
      wire.startServices?.();
      const [alert] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listHumanAlerts({});
      wire.dispatcher.dispatch("post_message", request.destinationSession, alert);
      await vi.waitFor(() => expect(repo.getById(`${item.qitemId}-undeliverable`)).toBeTruthy());
      wire.dispatcher.dispatch("post_message", request.destinationSession, alert);
      await new Promise((r) => setTimeout(r, 50));
      const notice = repo.getById(`${item.qitemId}-undeliverable`)!;
      expect(notice).toMatchObject({ sourceSession: "author@rig", destinationSession: "author@rig", state: "pending" });
      expect(notice.body).toContain(item.qitemId);
      expect(notice.body).toMatch(/maximum 20/);
      expect(repo.list({ destinationSession: "author@rig" }).filter((q) => q.qitemId.endsWith("-undeliverable"))).toHaveLength(1);
      expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("chat.postMessage"))).toHaveLength(0);
      const swept = await runStuckSweep({ db, queueRepo: repo, resolveOrchestrator: () => null,
        unclaimedAgeMinutes: 60, isRegisteredHost: () => false });
      expect(swept.outcome).not.toBe("failed");
      expect(swept.findings).toContainEqual(expect.objectContaining({ qitemId: item.qitemId,
        findingQitemId: notice.qitemId, action: "refreshed" }));
      expect(repo.list({ destinationSession: request.sourceSession }).filter((q) => q.tags.includes("stuck-sweep-finding"))).toHaveLength(0);
    } finally {
      wire.stop();
      db.close();
    }
  });

  it("#1013 — a parked workflow gate's supplemental detail posts in full; only the agent packet is replaced", async () => {
    const posts: Post[] = [];
    const deliver = subsystemSlackDeliver({ ...stores("gate-detail"), botToken: "synthetic", channel: "C", sourceLabel: "fixture", fetchImpl: recorder(posts) });
    expect(await deliver(decision("gate-detail", {
      summary: "Approve the plan at https://example.invalid/plan.md",
      body: "### Workflow gate: mission@1 step plan_signoff\n\nWorkflow instance: 01M4EXAMPLE\nContinuation: rig workflow project --instance 01M4EXAMPLE",
      state: "blocked",
      tags: ["workflow", "gate"],
      humanDetail: "Please sign off by Friday; the signed plan is retained at /srv/rig/plan.md.",
    }))).toEqual({ ok: true });
    const primary = posts[0]!;
    const detail = posts.find((p) => p.text.includes("Supplemental detail"))!;
    // The primary renders the gate's question (plus its local-path Evidence line), never the packet.
    expect(primary.text).toContain("*Approve the plan at https://example.invalid/plan.md*");
    expect(JSON.stringify(primary.blocks)).not.toContain("Workflow instance:");
    // The supplemental thread reply keeps its full body — the gate check must not eat it.
    expect(detail.thread_ts).toBeTruthy();
    expect(unescape(detail.blocks[2]!.text!.text)).toContain("Please sign off by Friday");
  });
});
