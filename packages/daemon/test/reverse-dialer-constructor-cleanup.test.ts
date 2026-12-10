import { it, expect, vi } from "vitest";
import { runReverseChannelDialer } from "../src/domain/hosts/reverse-channel.js";

it("retires per-channel timers when constructing the channel fails", async () => {
  vi.useFakeTimers();
  const ac = new AbortController();
  vi.stubGlobal("WebSocket", class { constructor() { throw new Error("TEST socket construction failure"); } });
  try {
    await runReverseChannelDialer({
      homeUrl: "http://home.invalid", hostId: "mini", token: "test-operator",
      localUrl: "http://127.0.0.1:1", signal: ac.signal,
      fetchImpl: async () => new Response(null, { status: 401 }),
      onEvent: () => ac.abort(),
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
  }
});
