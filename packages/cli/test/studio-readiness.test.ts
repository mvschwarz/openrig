import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForStudioReady } from "../src/daemon-lifecycle.js";

afterEach(() => vi.useRealTimers());
const health = (studio?: object) => ({ ok: true, json: async () => ({ status: "ok", ...(studio ? { studio } : {}) }) });

describe("normal start waits for Studio independently of Core health", () => {
  it("does not finish while Core is healthy and Studio is starting", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(health({ state: "starting" }))
      .mockResolvedValue(health({ state: "ready", url: "http://127.0.0.1:9440/" }));
    let finished = false;
    const result = waitForStudioReady("http://127.0.0.1:7433", { fetch }, 1_000, 100)
      .then(value => { finished = true; return value; });
    await vi.advanceTimersByTimeAsync(50);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toEqual({ state: "ready", url: "http://127.0.0.1:9440/" });
  });

  it("returns the actual failed helper outcome without stopping Core", async () => {
    const fetch = vi.fn().mockResolvedValue(health({ state: "failed" }));
    expect(await waitForStudioReady("http://127.0.0.1:7433", { fetch })).toEqual({ state: "failed" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("carries a failed Studio's reason and command, and a ready Studio's notice", async () => {
    const failed = vi.fn().mockResolvedValue(health({ state: "failed", reason: "Studio here was upgraded by a newer Core.", command: "node /t rollback", notice: 3 }));
    expect(await waitForStudioReady("http://127.0.0.1:7433", { fetch: failed }))
      .toStrictEqual({ state: "failed", reason: "Studio here was upgraded by a newer Core.", command: "node /t rollback" });
    const ready = vi.fn().mockResolvedValue(health({ state: "ready", url: "http://127.0.0.1:9440/", notice: "Rolled Studio back from B to A." }));
    expect(await waitForStudioReady("http://127.0.0.1:7433", { fetch: ready }))
      .toStrictEqual({ state: "ready", url: "http://127.0.0.1:9440/", notice: "Rolled Studio back from B to A." });
  });

  it("keeps disabled and legacy daemons on their existing startup path", async () => {
    const fetch = vi.fn().mockResolvedValue(health());
    expect(await waitForStudioReady("http://127.0.0.1:7433", { fetch })).toEqual({ state: "not-configured" });
  });

  it("reports still-starting at the deadline instead of inventing readiness", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValue(health({ state: "starting" }));
    const result = waitForStudioReady("http://127.0.0.1:7433", { fetch }, 100, 25);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toEqual({ state: "starting" });
  });

  it("still starting at the deadline after a rollback, carries what Core already changed", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValue(health({ state: "starting", notice: "Rolled Studio back from B to A, the kept release this Core ships." }));
    const result = waitForStudioReady("http://127.0.0.1:7433", { fetch }, 100, 25);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toStrictEqual({ state: "starting", notice: "Rolled Studio back from B to A, the kept release this Core ships." });
  });

  it("keeps an unreadable health projection unknown", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockRejectedValue(new Error("connection interrupted"));
    const result = waitForStudioReady("http://127.0.0.1:7433", { fetch }, 100, 25);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toEqual({ state: "unknown" });
  });

  it("does not accept a ready label with no usable entry URL", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValue(health({ state: "ready" }));
    const result = waitForStudioReady("http://127.0.0.1:7433", { fetch }, 100, 25);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toEqual({ state: "unknown" });
  });
});
