import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackOutboundDriver } from "../src/domain/gateway/slack/outbound-driver.js";
import { SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { DispatchBuffer } from "../src/domain/gateway/dispatch-buffer.js";
import type { QueueItem } from "../src/domain/gateway/slack/queue-access.js";

// A person's answer used to wait for the driver's next 30 s sweep before it was posted. Now a committed queue change asks
// for a sweep soon, through the same sweep (seen, in-flight and buffer rules unchanged), and the interval stays as the
// backstop. A burst of changes is one sweep, sweeps that changes ask for are spaced out, and a change made while a sweep
// runs is swept once it ends. A decision pending in the durable buffer holds its own key, never its whole row.

describe("the Slack outbound driver sweeps soon after a queue change", () => {
  let home: string;
  let alerts: QueueItem[];
  let onChange: (() => void) | undefined;
  let unsubscribed = 0;
  const alert = (id: string): QueueItem => ({ qitemId: id, notificationKey: `${id}:1`, destinationSession: "ana@external" } as unknown as QueueItem);
  const driverWith = (dispatch: ReturnType<typeof vi.fn>, listHumanAlerts?: () => Promise<QueueItem[]>) => new SlackOutboundDriver({
    home, seen: new SeenStore(join(home, "seen")), filter: {}, dispatch, intervalMs: 30_000,
    queue: { listHumanAlerts: listHumanAlerts ?? (async () => alerts) } as never,
    changes: (cb) => { onChange = cb; return () => { unsubscribed++; onChange = undefined; }; },
  });

  beforeEach(() => {
    vi.useFakeTimers();
    home = mkdtempSync(join(tmpdir(), "outbound-change-"));
    alerts = []; onChange = undefined; unsubscribed = 0;
  });
  afterEach(() => { vi.useRealTimers(); rmSync(home, { recursive: true, force: true }); });

  it("posts a new answer within a second of its row, not at the next 30 s sweep", async () => {
    const dispatch = vi.fn(() => ({ ok: true as const }));
    const driver = driverWith(dispatch);
    driver.start();
    try {
      alerts = [alert("answer")];
      onChange!();
      await vi.advanceTimersByTimeAsync(300);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0]?.[2]).toMatchObject({ qitemId: "answer" });
      // The interval's sweep finds it in flight: no second post.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally { driver.stop(); }
  });

  it("a burst of changes is one sweep, and sweeps that changes ask for are at least a second apart", async () => {
    const list = vi.fn(async () => alerts);
    const driver = driverWith(vi.fn(() => ({ ok: true as const })), list);
    driver.start();
    try {
      for (let i = 0; i < 20; i++) onChange!();
      await vi.advanceTimersByTimeAsync(300);
      expect(list).toHaveBeenCalledTimes(1);
      onChange!();
      await vi.advanceTimersByTimeAsync(300);
      expect(list).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(800);
      expect(list).toHaveBeenCalledTimes(2);
    } finally { driver.stop(); }
  });

  it("a change made while a sweep runs is swept once that sweep ends", async () => {
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const dispatch = vi.fn(() => ({ ok: true as const }));
    // The first sweep read its list before the change, so only a sweep after it can find the new row.
    const driver = driverWith(dispatch, async () => { calls++; const before = alerts; if (calls === 1) await slow; return before; });
    driver.start();
    try {
      onChange!();
      await vi.advanceTimersByTimeAsync(300); // the first sweep starts and waits
      alerts = [alert("late")];
      void driver.sweepOnce(); // the interval's sweep, say, meets the running one
      release();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(dispatch.mock.calls.map((call) => (call[2] as { qitemId: string }).qitemId)).toEqual(["late"]);
    } finally { driver.stop(); }
  });

  it("a post another path has decided (pending in the durable buffer) isn't decided again by a sweep soon after a change", async () => {
    const dispatch = vi.fn(() => ({ ok: true as const }));
    const driver = driverWith(dispatch);
    driver.start();
    try {
      alerts = [alert("deferred"), alert("new")];
      // A quiet release, say, decided "deferred" after start; its post is still out.
      new DispatchBuffer(home).enqueue({ kind: "outbound_decision", decisionId: "quiet-release:deferred:1", op: "post_message",
        entityBindingRef: "ana@external", payload: { qitemId: "deferred", notificationKey: "deferred:1" } });
      onChange!();
      await vi.advanceTimersByTimeAsync(300);
      expect(dispatch.mock.calls.map((call) => (call[2] as { qitemId: string }).qitemId)).toEqual(["new"]);
    } finally { driver.stop(); }
  });

  it("a row whose earlier post failed (pending until the next start replays it) still posts its newer notice; the failed key waits", async () => {
    const dispatch = vi.fn(() => ({ ok: true as const }));
    const driver = driverWith(dispatch);
    driver.start();
    try {
      // The ask's post failed after start: the wire keeps its decision pending for replay, and replay runs only at start.
      const buffer = new DispatchBuffer(home);
      buffer.enqueue({ kind: "outbound_decision", decisionId: "failed-ask", op: "post_message",
        entityBindingRef: "ana@external", payload: { qitemId: "ask", notificationKey: "ask:3" } });
      // The row has moved on (a reply resolved it: a newer transition, a notice with its own key).
      alerts = [{ ...alert("ask"), notificationKey: "ask:7" } as QueueItem];
      onChange!();
      await vi.advanceTimersByTimeAsync(300);
      expect(dispatch.mock.calls.map((call) => (call[2] as { notificationKey: string }).notificationKey)).toEqual(["ask:7"]);
      // The failed post's own key is still replay's: a sweep that lists it again makes no second decision for it.
      alerts = [{ ...alert("ask"), notificationKey: "ask:3" } as QueueItem];
      await vi.advanceTimersByTimeAsync(30_000);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(buffer.pending().map((d) => d.decisionId)).toEqual(["failed-ask"]);
    } finally { driver.stop(); }
  });

  it("stop ends the subscription and a pending change sweep", async () => {
    const list = vi.fn(async () => alerts);
    const driver = driverWith(vi.fn(() => ({ ok: true as const })), list);
    driver.start();
    onChange!();
    driver.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(list).not.toHaveBeenCalled();
    expect(unsubscribed).toBe(1);
  });

  it("without a change subscription, the interval alone, as before", async () => {
    const list = vi.fn(async () => alerts);
    const driver = new SlackOutboundDriver({ home, seen: new SeenStore(join(home, "seen")), filter: {}, dispatch: vi.fn(() => ({ ok: true as const })),
      intervalMs: 30_000, queue: { listHumanAlerts: list } as never });
    driver.start();
    try {
      await vi.advanceTimersByTimeAsync(29_000);
      expect(list).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(list).toHaveBeenCalledTimes(1);
    } finally { driver.stop(); }
  });
});
