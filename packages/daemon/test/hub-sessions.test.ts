import { describe, expect, it } from "vitest";
import { HubError, type HubConnect, type HubSession } from "../src/domain/network/hub-client.js";
import { HubSessionPool, sessionSpent } from "../src/domain/network/hub-sessions.js";

// One hub session per binding, kept across its looks and passes: made once, reused, and made again only when it can't serve.
function fakeHub() {
  const made: Array<{ hubUrl: string; token: string; keep: boolean; ended: number; calls: string[] }> = [];
  const connect: HubConnect = async (hubUrl, token, _signal, opts = {}) => {
    const rec = { hubUrl, token, keep: !!opts.keep, ended: 0, calls: [] as string[] };
    made.push(rec);
    const view = (scope: string): HubSession => ({
      listOwned: async () => { rec.calls.push(`list:${scope}`); return []; },
      end: async () => { if (scope === "session") rec.ended++; },
    } as unknown as HubSession);
    return { ...view("session"), ...(opts.keep ? { scoped: () => view("scoped") } : {}) } as HubSession;
  };
  return { made, connect };
}

describe("hub sessions kept per binding", () => {
  it("a following pass does not inherit an opening connection whose look was canceled", async () => {
    const { connect: ready } = fakeHub();
    let attempts = 0, releaseOld!: () => void;
    const connect: HubConnect = (...args) => {
      if (++attempts === 1) return new Promise((_resolve, reject) => {
        releaseOld = () => reject(new HubError("unavailable", "Opening look was canceled"));
      });
      return ready(...args);
    };
    const pool = new HubSessionPool(connect), look = new AbortController();
    try {
      const old = pool.acquire("b1", "https://hub/mcp", "key-1", 1, look.signal).catch(error => error);
      look.abort();
      const next = pool.acquire("b1", "https://hub/mcp", "key-1", 1, new AbortController().signal).catch(() => null);
      releaseOld();
      expect(await old).toBeInstanceOf(HubError);
      expect(await next).toMatchObject({ kept: true });
      expect(attempts).toBe(2);
      expect(pool.size).toBe(1);
    } finally { releaseOld(); pool.endAll(); }
  });

  it("a binding's looks and passes share one session; another binding has its own", async () => {
    const { made, connect } = fakeHub();
    const pool = new HubSessionPool(connect);
    const a1 = await pool.acquire("b1", "https://hub/mcp", "key-1", 1);
    const a2 = await pool.acquire("b1", "https://hub/mcp", "key-1", 1);
    const b = await pool.acquire("b2", "https://hub/mcp", "key-2", 1);
    expect([a1.kept, a2.kept, b.kept]).toEqual([true, true, true]);
    await a1.hub.listOwned("pending", 5);
    await a2.hub.end();
    expect(made.map((m) => [m.token, m.keep])).toEqual([["key-1", true], ["key-2", true]]);
    expect(made[0]!.ended).toBe(0);
    expect(pool.size).toBe(2);
  });

  it("a new key, revision or hub makes a new session and closes the old one", async () => {
    const { made, connect } = fakeHub();
    const pool = new HubSessionPool(connect);
    await pool.acquire("b1", "https://hub/mcp", "key-1", 1);
    await pool.acquire("b1", "https://hub/mcp", "key-1", 2);
    await pool.acquire("b1", "https://hub/mcp", "key-2", 2);
    await pool.acquire("b1", "https://other/mcp", "key-2", 2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(made).toHaveLength(4);
    expect(made.slice(0, 3).map((m) => m.ended)).toEqual([1, 1, 1]);
  });

  it("a spent session is dropped and the next acquire makes one; a failed connect keeps nothing", async () => {
    const { made, connect } = fakeHub();
    let fail = true;
    const flaky: HubConnect = async (...args) => { if (fail) { fail = false; throw new HubError("unavailable", "unreachable"); } return connect(...args); };
    const pool = new HubSessionPool(flaky);
    await expect(pool.acquire("b1", "https://hub/mcp", "k", 1)).rejects.toMatchObject({ kind: "unavailable" });
    expect(pool.size).toBe(0);
    await pool.acquire("b1", "https://hub/mcp", "k", 1);
    pool.drop("b1");
    await pool.acquire("b1", "https://hub/mcp", "k", 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(made).toHaveLength(2);
    expect(made[0]!.ended).toBe(1);
  });

  it("only the active bindings keep sessions; stop closes all", async () => {
    const { made, connect } = fakeHub();
    const pool = new HubSessionPool(connect);
    for (const id of ["b1", "b2", "b3"]) await pool.acquire(id, "https://hub/mcp", id, 1);
    pool.keepOnly(["b2"]);
    expect(pool.size).toBe(1);
    pool.endAll();
    await new Promise((resolve) => setImmediate(resolve));
    expect(pool.size).toBe(0);
    expect(made.map((m) => m.ended)).toEqual([1, 1, 1]);
  });

  it("a hub client that keeps no session is handed over unkept, a new one each time, as before", async () => {
    let n = 0;
    const plain: HubConnect = async () => { n++; return { end: async () => {} } as unknown as HubSession; };
    const pool = new HubSessionPool(plain);
    expect((await pool.acquire("b1", "https://hub/mcp", "k", 1)).kept).toBe(false);
    expect((await pool.acquire("b1", "https://hub/mcp", "k", 1)).kept).toBe(false);
    expect([n, pool.size]).toEqual([2, 0]);
  });

  it("what spends a session: a refused key, a session the hub forgot (404), a failed transport; a refused call doesn't", () => {
    expect(sessionSpent(new HubError("revoked", "key gone"))).toBe(true);
    expect(sessionSpent(new HubError("unavailable", "unreachable"))).toBe(true);
    expect(sessionSpent(new HubError("refused", "not found", undefined, undefined, { status: 404 }))).toBe(true);
    expect(sessionSpent(new HubError("refused", "bad argument", undefined, undefined, { status: 400 }))).toBe(false);
    expect(sessionSpent(new Error("socket hang up"))).toBe(true);
  });
});
