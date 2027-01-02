import { describe, expect, it } from "vitest";
import { singleFlight } from "../src/refresh.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("single-flight snapshot refresh", () => {
  it("represents a request made between the last pass and promise settlement", async () => {
    let source = "old";
    let committed = "";
    let calls = 0;
    const refresh = singleFlight(async () => { calls++; committed = source; });
    const first = refresh();
    // The task has finished, but an outer promise finalizer has not run yet.
    await Promise.resolve();
    source = "new";
    const next = refresh();
    await Promise.all([first, next]);
    expect(calls).toBe(2);
    expect(committed).toBe("new");
  });

  it("coalesces an overlapping tick into ONE TRAILING pass that commits the newer truth (Wave-O B3, R2 508e383d — the old join-the-flight semantics lost the event)", async () => {
    const firstRead = deferred<string>();
    const commits: string[] = [];
    let hydrateCalls = 0;
    const refresh = singleFlight(async () => {
      hydrateCalls++;
      const snapshot = hydrateCalls === 1 ? await firstRead.promise : "item-6";
      commits.push(snapshot);
    });

    const first = refresh();
    const overlap = refresh();
    expect(overlap).toBe(first); // the caller still shares the flight's settlement…
    expect(hydrateCalls).toBe(1);

    firstRead.resolve("item-7");
    await Promise.all([first, overlap]);
    // …but the overlap is REPRESENTED: exactly one trailing pass commits the newer truth.
    expect(hydrateCalls).toBe(2);
    expect(commits).toEqual(["item-7", "item-6"]);

    await refresh();
    expect(hydrateCalls).toBe(3); // a fresh quiet tick runs exactly once — no residual dirt
  });

  it.each([false, true])("releases the guard after rejection so the next tick retries (synchronous=%s)", async (synchronous) => {
    let attempts = 0;
    const refresh = singleFlight(() => {
      attempts++;
      if (attempts === 1) {
        if (synchronous) throw new Error("hydrate failed");
        return Promise.reject(new Error("hydrate failed"));
      }
      return Promise.resolve();
    });

    await expect(refresh()).rejects.toThrow("hydrate failed");
    await expect(refresh()).resolves.toBeUndefined();
    expect(attempts).toBe(2);
  });
});
