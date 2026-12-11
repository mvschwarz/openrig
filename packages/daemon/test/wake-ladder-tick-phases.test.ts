// The wake-ladder tick runs every 300 s and, on a busy daemon, lined up with multi-second event-loop freezes that no
// span named. tickPhaseClock names the tick's phases in the slow-operation log, with the recorder's own threshold.

import { afterEach, describe, expect, it } from "vitest";
import { tickPhaseClock } from "../src/domain/queue-wake-ladder.js";
import { configureSyncSiteRecorder } from "../src/domain/sync-site-wrap.js";
import { SLOW_OPERATION_THRESHOLD_MS } from "../src/domain/slow-op-recorder.js";

describe("wake-ladder tick phase spans", () => {
  afterEach(() => configureSyncSiteRecorder(undefined));

  it("records each slow phase as the time since the previous mark, and nothing for a quick one", () => {
    const spans: Array<{ site: string; durationMs: number; outcome: string }> = [];
    configureSyncSiteRecorder({ recordSlowSync: (site, durationMs, outcome) => { spans.push({ site, durationMs, outcome }); } });
    let t = 1_000;
    const mark = tickPhaseClock(() => t);
    t += 40; mark("retire_aggregates");
    t += SLOW_OPERATION_THRESHOLD_MS + 900; mark("prompt_refusals");
    t += 10; mark("sender_notices");
    t += 2_400; mark("ladders");
    expect(spans).toEqual([
      { site: "queue.wake_ladder.tick.prompt_refusals", durationMs: SLOW_OPERATION_THRESHOLD_MS + 900, outcome: "ok" },
      { site: "queue.wake_ladder.tick.ladders", durationMs: 2_400, outcome: "ok" },
    ]);
  });

  it("records nothing and never throws with no recorder configured", () => {
    let t = 0;
    const mark = tickPhaseClock(() => t);
    t += 5_000;
    expect(() => mark("ladders")).not.toThrow();
  });
});
