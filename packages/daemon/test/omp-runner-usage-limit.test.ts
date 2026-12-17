import { describe, expect, it } from "vitest";
import { RunnerCore, type RunnerIo } from "../src/adapters/pi-runner.js";

// OMP types a provider's usage limit on the failed assistant message: `errorId` carries its `UsageLimit` class
// (packages/ai/src/error/flags.ts), and the provider's own wait, when it stated one, is OMP's `retry-after-ms=` token.
// These events are OMP 19.3.0's RPC output for an Anthropic Messages endpoint answering a Claude subscription's
// usage-limit 429 (anthropic-ratelimit-unified-status: rejected), recorded from a real `omp --mode rpc` against a local
// stand-in endpoint; only the provider id and times are changed.

const LIMIT_BODY = `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit. Please try again later."}}`;
const COMPLETED_AT = Date.parse("2026-12-17T20:50:42.604Z");

function limitFailure(over: Record<string, unknown> = {}) {
  return { role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic", model: "claude-example",
    stopReason: "error", timestamp: COMPLETED_AT - 3, errorStatus: 429, errorId: 659456,
    errorMessage: `${LIMIT_BODY} retry-after-ms=7200000`, duration: 1.99, completedAt: COMPLETED_AT, ...over };
}

function runner() {
  const activity: Record<string, unknown>[] = [];
  const mirror: string[] = [];
  const io: RunnerIo = {
    sendRpc: () => {}, mirrorLine: line => { mirror.push(line); }, mirrorAppend: () => {},
    postActivity: payload => { activity.push(payload); }, writeSidecar: () => {}, sessionFileExists: () => true,
    now: () => "2026-12-17T20:50:43.000Z",
  };
  const core = new RunnerCore(io, { sessionName: "omp-worker@rig", nodeId: "node-1", generation: "occupant-1" }, { runtime: "omp" });
  core.start();
  const emit = (event: Record<string, unknown>) => core.handlePiLine(JSON.stringify(event));
  const hooks = () => activity.filter(post => post.hookEvent);
  return { core, emit, hooks, mirror };
}

/** A run OMP ends on a usage-limit failure it won't retry, as OMP 19.3.0 sends it. */
function limitedRun(emit: (event: Record<string, unknown>) => void, failure: Record<string, unknown>, finalError: string) {
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: { ...failure, completedAt: undefined } });
  emit({ type: "message_end", message: failure });
  emit({ type: "turn_end", message: { ...failure, completedAt: undefined }, toolResults: [] });
  emit({ type: "auto_retry_end", success: false, attempt: 1, finalError });
  emit({ type: "agent_end", isTerminal: true, messages: [failure] });
}

describe("an OMP seat at its provider's usage limit", () => {
  it("reports the limit, its provider and the provider's stated reset in place of the turn's Stop, raising no error attention", () => {
    const { emit, hooks, mirror } = runner();
    limitedRun(emit, limitFailure(), `Provider requested 7200000ms wait, exceeds retry.maxDelayMs (300000ms). Original error: ${LIMIT_BODY} retry-after-ms=7200000`);
    expect(hooks().at(-1)).toMatchObject({ hookEvent: "at_limit", subtype: "usage_limit", provider: "anthropic",
      resetsAt: new Date(COMPLETED_AT + 7_200_000).toISOString(), runtime: "omp", generation: "occupant-1" });
    expect(hooks().filter(post => post.hookEvent === "Notification" || post.hookEvent === "Stop")).toEqual([]);
    expect(hooks().filter(post => post.hookEvent === "at_limit")).toHaveLength(1);
    // The pane still shows what the provider said.
    expect(mirror.some(line => line.startsWith("[omp-runner] ERROR 429"))).toBe(true);
  });

  it("reports no reset when the provider stated none: OMP's own backoff isn't the provider's", () => {
    const { emit, hooks } = runner();
    limitedRun(emit, limitFailure({ errorMessage: LIMIT_BODY }),
      `Retry requires 1800000ms wait, exceeds retry.maxDelayMs (300000ms). Original error: ${LIMIT_BODY}`);
    const limit = hooks().at(-1)!;
    expect(limit).toMatchObject({ hookEvent: "at_limit", subtype: "usage_limit", provider: "anthropic" });
    expect(limit).not.toHaveProperty("resetsAt");
  });

  it("keeps ordinary model errors distinct: an auth failure, an overload or an untyped failure is not a usage limit", () => {
    for (const failure of [
      limitFailure({ errorStatus: 401, errorId: 16781312, errorMessage: "401 authentication_error: invalid x-api-key" }),
      limitFailure({ errorStatus: 529, errorId: 135168, errorMessage: "529 overloaded_error: Overloaded" }),
      limitFailure({ errorId: undefined }),
      limitFailure({ errorId: 524288 }), // the bit without OMP's classified-id mark
    ]) {
      const { emit, hooks } = runner();
      limitedRun(emit, failure, String(failure.errorMessage));
      expect(hooks().some(post => post.hookEvent === "at_limit")).toBe(false);
      expect(hooks().at(-1)).toMatchObject({ hookEvent: "Notification", subtype: "runtime_error" });
    }
  });

  it("reports nothing for a limit OMP retries past within the turn", () => {
    const { emit, hooks } = runner();
    const short = limitFailure({ errorMessage: `${LIMIT_BODY} retry-after-ms=20000` });
    emit({ type: "agent_start" });
    emit({ type: "message_end", message: short });
    emit({ type: "turn_end", message: short });
    emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 10, delayMs: 20000, errorMessage: short.errorMessage, errorId: 659456 });
    emit({ type: "agent_end", isTerminal: false });
    emit({ type: "agent_start" });
    const answer = { role: "assistant", provider: "anthropic", stopReason: "stop", content: [{ type: "text", text: "done" }] };
    emit({ type: "message_end", message: answer });
    emit({ type: "turn_end", message: answer });
    emit({ type: "agent_end", isTerminal: true });
    expect(hooks().some(post => post.hookEvent === "at_limit" || post.subtype === "runtime_error")).toBe(false);
    expect(hooks().at(-1)).toMatchObject({ hookEvent: "Stop", subtype: "agent_end" });
  });

  it("reports the next turn working, which is what ends the limit", () => {
    const { emit, hooks } = runner();
    limitedRun(emit, limitFailure(), "Provider requested 7200000ms wait");
    emit({ type: "agent_start" });
    expect(hooks().at(-1)).toMatchObject({ hookEvent: "active", subtype: "agent_start" });
    const answer = { role: "assistant", provider: "anthropic", stopReason: "stop", content: [] };
    emit({ type: "message_end", message: answer });
    emit({ type: "agent_end", isTerminal: true });
    expect(hooks().at(-1)).toMatchObject({ hookEvent: "Stop", subtype: "agent_end" });
    expect(hooks().filter(post => post.hookEvent === "at_limit")).toHaveLength(1);
  });
});
