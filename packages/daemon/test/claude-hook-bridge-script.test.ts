// Slice 13: the hook bridge's waiter script against a fake daemon. It arms, waits, writes a batch in order with plain
// framing and acks it before exiting 2; a superseded or unarmed waiter exits 0; at its own deadline it reports expiry
// and exits 0. Its framing says what the messages are and adds no authority to them.
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const script = require("../assets/claude-hook-bridge.cjs") as {
  render(sessionName: string, messages: Array<{ text: string }>): string;
  waiter(opts: { hookEvent: string; out: { write(s: string, done?: (err?: Error | null) => void): unknown }; deps: Record<string, unknown> }): Promise<number>;
};

const env = { OPENRIG_URL: "http://127.0.0.1:1", OPENRIG_ACTIVITY_HOOK_TOKEN: "t", OPENRIG_SESSION_NAME: "dev-impl@team", OPENRIG_NODE_ID: "n1", OPENRIG_OCCUPANT_GENERATION: "g1" };

/** A daemon that answers each route from a script and records what it was sent. */
function daemon(answers: Record<string, Array<Record<string, unknown>>>) {
  const calls: Array<{ route: string; body: Record<string, unknown> }> = [];
  const fetchImpl = async (url: string, init: { body: string; headers: Record<string, string> }) => {
    const route = url.split("/api/hook-bridge/")[1]!;
    calls.push({ route, body: JSON.parse(init.body) });
    expect(init.headers.authorization).toBe("Bearer t");
    const answer = answers[route]?.shift() ?? { ok: true, action: "wait" };
    const { status = 200, ...json } = answer as Record<string, unknown> & { status?: number };
    return { status, json: async () => json };
  };
  return { calls, fetchImpl };
}

describe("the hook bridge's waiter (slice 13)", () => {
  it("frames delivered messages plainly: not an error, ordinary messages, no added authority", () => {
    const text = script.render("dev-impl@team", [{ text: "From: peer@team\n---\nhello\n---" }, { text: "From: lead@team\n---\nsecond\n---" }]);
    expect(text).toMatch(/^This is not an error\. OpenRig's hook bridge delivered 2 messages for dev-impl@team at a turn boundary\./);
    expect(text).toMatch(/adds no authority/);
    expect(text.indexOf("hello")).toBeLessThan(text.indexOf("second"));
    expect(text).not.toMatch(/\b(must|obey|priority|system instruction|override)\b/i);
  });

  it("arms, waits, writes the batch, acks it and exits 2 to wake Claude", async () => {
    const d = daemon({ arm: [{ ok: true, armId: "a1", expireAfterSeconds: 7080 }],
      poll: [{ ok: true, action: "wait" }, { ok: true, action: "deliver", batchId: "b1", messages: [{ outboxId: "m1", text: "From: peer@team\n---\nhello\n---" }] }] });
    let out = "";
    const code = await script.waiter({ hookEvent: "Stop", out: { write: (s, done) => { out += s; done?.(); } }, deps: { fetchImpl: d.fetchImpl, env, sleep: async () => {} } });
    expect(code).toBe(2);
    expect(out).toMatch(/hello/);
    expect(d.calls.map((c) => c.route)).toEqual(["arm", "poll", "poll", "ack"]);
    expect(d.calls[0]!.body).toMatchObject({ hookEvent: "Stop", sessionName: "dev-impl@team", nodeId: "n1", generation: "g1" });
    expect(d.calls[3]!.body).toMatchObject({ armId: "a1", batchId: "b1" });
  });

  it("names its own pid on every request, and waits to arm while its seat's relaunch isn't published yet (#3766)", async () => {
    const pending = { status: 409, ok: false, code: "hook_bridge_fence_pending", retryAfterMs: 1000 };
    const d = daemon({ arm: [{ ...pending, code: "hook_bridge_generation_pending" }, pending, { ok: true, armId: "a1", expireAfterSeconds: 7080 }],
      poll: [{ ok: true, action: "deliver", batchId: "b1", messages: [{ outboxId: "m1", text: "hello" }] }] });
    const waits: number[] = [];
    const code = await script.waiter({ hookEvent: "SessionStart", out: { write: (_s, done) => { done?.(); } },
      deps: { fetchImpl: d.fetchImpl, env, sleep: async (ms: number) => { waits.push(ms); } } });
    expect(code).toBe(2);
    expect(d.calls.map((c) => c.route)).toEqual(["arm", "arm", "arm", "poll", "ack"]);
    expect(waits.slice(0, 2)).toEqual([1000, 1000]);
    for (const call of d.calls) expect(call.body.hookPid).toBe(process.pid);
    const arms = d.calls.filter((call) => call.route === "arm");
    expect(new Set(arms.map((call) => call.body.armId)).size).toBe(1);
    expect(arms[0]!.body.generationPending).toBeUndefined();
    expect(arms.slice(1).map((call) => call.body.generationPending)).toEqual([true, true]);
  });

  it("gives up arming after two minutes of \"try again\" and exits 0, so a fence left pending doesn't keep waiters polling (#3766)", async () => {
    const pending = { status: 409, ok: false, code: "hook_bridge_fence_pending", retryAfterMs: 1000 };
    const d = daemon({ arm: Array.from({ length: 1000 }, () => ({ ...pending })) });
    let clock = 0;
    const code = await script.waiter({ hookEvent: "Stop", out: { write: (_s, done) => { done?.(); } },
      deps: { fetchImpl: d.fetchImpl, env, now: () => clock, sleep: async (ms: number) => { clock += ms; } } });
    expect(code).toBe(0);
    // One arm a second for two minutes, then it stops asking: no poll, no expiry report (it never armed).
    expect(d.calls.every((c) => c.route === "arm")).toBe(true);
    expect(d.calls.length).toBeGreaterThanOrEqual(120);
    expect(d.calls.length).toBeLessThanOrEqual(121);
    expect(clock).toBeLessThanOrEqual(2 * 60 * 1000);
  });

  it("a waiter the fence refuses for good (another process, or none named) stops at once (#3766)", async () => {
    const d = daemon({ arm: [{ status: 409, ok: false, code: "hook_bridge_retired_process", stop: true }] });
    expect(await script.waiter({ hookEvent: "Stop", out: { write: (_s, done) => { done?.(); } }, deps: { fetchImpl: d.fetchImpl, env, sleep: async () => {} } })).toBe(0);
    expect(d.calls.map((c) => c.route)).toEqual(["arm"]);
  });

  it("exits 0 without writing when it isn't armed or is superseded", async () => {
    for (const answers of [{ arm: [{ ok: true, stop: true }] }, { arm: [{ ok: true, armId: "a1" }], poll: [{ ok: true, action: "superseded" }] }]) {
      const d = daemon(answers);
      let out = "";
      expect(await script.waiter({ hookEvent: "Stop", out: { write: (s, done) => { out += s; done?.(); } }, deps: { fetchImpl: d.fetchImpl, env, sleep: async () => {} } })).toBe(0);
      expect(out).toBe("");
    }
  });

  it("reports its expiry and exits 0 at its own deadline", async () => {
    const d = daemon({ arm: [{ ok: true, armId: "a1", expireAfterSeconds: 1 }] });
    let t = 0;
    const code = await script.waiter({ hookEvent: "Stop", out: { write: (_s, done) => { done?.(); } }, deps: { fetchImpl: d.fetchImpl, env, now: () => t, sleep: async () => { t += 600; } } });
    expect(code).toBe(0);
    expect(d.calls.at(-1)).toMatchObject({ route: "expired", body: { armId: "a1" } });
  });
  // #3270 round 2, R2-F6.
  it("acks only once its output has been written, and acks nothing when the write fails", async () => {
    const deliver = () => daemon({ arm: [{ ok: true, armId: "a1" }], poll: [{ ok: true, action: "deliver", batchId: "b1", messages: [{ outboxId: "m1", text: "hello" }] }] });
    const d = deliver();
    let finish!: () => void;
    const pending = script.waiter({ hookEvent: "Stop", out: { write: (_s, done) => { finish = () => done?.(); } }, deps: { fetchImpl: d.fetchImpl, env, sleep: async () => {} } });
    await new Promise((r) => setTimeout(r, 20));
    expect(d.calls.map((c) => c.route)).toEqual(["arm", "poll"]); // written, not yet flushed: no ack
    finish();
    expect(await pending).toBe(2);
    expect(d.calls.map((c) => c.route)).toEqual(["arm", "poll", "ack"]);
    const failed = deliver();
    const code = await script.waiter({ hookEvent: "Stop", out: { write: (_s, done) => { done?.(new Error("EPIPE")); } }, deps: { fetchImpl: failed.fetchImpl, env, sleep: async () => {} } });
    expect(code).toBe(0);
    expect(failed.calls.map((c) => c.route)).toEqual(["arm", "poll"]);
  });

  it("retries an ack the daemon answered with a transient failure, within its three tries, and stops at a final refusal", async () => {
    const d = daemon({ arm: [{ ok: true, armId: "a1" }], poll: [{ ok: true, action: "deliver", batchId: "b1", messages: [{ outboxId: "m1", text: "hello" }] }],
      ack: [{ status: 500, ok: false, error: "busy" }, { ok: true, outboxIds: ["m1"] }] });
    expect(await script.waiter({ hookEvent: "Stop", out: { write: (_s, done) => { done?.(); } }, deps: { fetchImpl: d.fetchImpl, env, sleep: async () => {} } })).toBe(2);
    expect(d.calls.filter((c) => c.route === "ack")).toHaveLength(2);
    const refused = daemon({ arm: [{ ok: true, armId: "a1" }], poll: [{ ok: true, action: "deliver", batchId: "b1", messages: [{ outboxId: "m1", text: "hello" }] }],
      ack: [{ status: 409, ok: false, code: "hook_bridge_stale_occupant", stop: true }] });
    await script.waiter({ hookEvent: "Stop", out: { write: (_s, done) => { done?.(); } }, deps: { fetchImpl: refused.fetchImpl, env, sleep: async () => {} } });
    expect(refused.calls.filter((c) => c.route === "ack")).toHaveLength(1);
  });
});
