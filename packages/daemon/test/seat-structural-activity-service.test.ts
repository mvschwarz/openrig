// 5b82324b — the STRUCTURAL activity cache. Proves structural classification (catching a "Drizzling"
// gerund a verb allowlist misses), plus the two guard-required safety axes:
//   MF1 — a stale positive verdict never survives a capture outage: a null/throw capture INVALIDATES
//         the prior row, and a read REFUSES an observation past the freshness window.
//   MF2 — sweeps are SINGLE-FLIGHT and held until settle: in-flight captures never exceed one sweep
//         (N seats) across many ticks with held captures, then resume on release.

import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function mkTmux(content: string | null, counter?: { captures: number }) {
  return {
    capturePaneContent: async () => {
      if (counter) counter.captures++;
      return content;
    },
  } as never;
}

describe("SeatStructuralActivityService — classification", () => {
  it("reads a ruled idle Codex box above its shortcuts", async () => {
    const rule = "─".repeat(80);
    const pane = `${rule}\n› Ask Codex to do anything\n${rule}\n  GPT-6.3-Astra default · C:\\work\n  ? for shortcuts`;
    const svc = new SeatStructuralActivityService(mkTmux(pane));
    expect(await svc.pollSeat("dev@rig", null, "codex")).toMatchObject({ state: "agent_idle", reason: "idle_prompt" });
  });

  it("reads an idle Codex 0.171.0 box above its wrapped status line", async () => {
    const pane = readFileSync(new URL("./fixtures/input-box/codex-0.171.0/idle.J.txt", import.meta.url), "utf8");
    const svc = new SeatStructuralActivityService(mkTmux(pane));
    expect(await svc.pollSeat("dev@rig", null, "codex")).toMatchObject({ state: "agent_idle", reason: "idle_prompt" });
  });

  // The plain read takes "Working" in a finished reply for work; Codex's read of the box doesn't. Red when only an unknown
  // plain read gets the box read.
  it("reads a ruled idle Codex box under a finished reply that mentions Working", async () => {
    const rule = "─".repeat(80);
    const pane = `• Working tree is clean.\n${rule}\n› Ask Codex to do anything\n${rule}\n  GPT-6.3-Astra default · C:\\work\n  ? for shortcuts`;
    const svc = new SeatStructuralActivityService(mkTmux(pane));
    expect(await svc.pollSeat("dev@rig", null, "codex")).toMatchObject({ state: "agent_idle", reason: "idle_prompt" });
  });

  // Codex's read doesn't count a numbered menu above the box as a question; the plain read does. Red when the box read
  // replaces a question.
  it("keeps a numbered menu above a ruled Codex box a question", async () => {
    const rule = "─".repeat(80);
    const pane = `❯ 1. First option\n  2. Second option\n${rule}\n› Ask Codex to do anything\n${rule}\n  GPT-6.3-Astra default · C:\\work\n  ? for shortcuts`;
    const svc = new SeatStructuralActivityService(mkTmux(pane));
    expect(await svc.pollSeat("dev@rig", null, "codex")).toMatchObject({ state: "attention", reason: "selection_prompt" });
  });

  it("classifies a mid-work spinner pane (incl. a 'Drizzling' gerund) as agent_active + caches it", async () => {
    const svc = new SeatStructuralActivityService(mkTmux("some output\n⠋ Drizzling… (esc to interrupt)"));
    expect((await svc.pollSeat("dev@rig"))?.state).toBe("agent_active"); // structural markers, NOT a verb allowlist
    expect(svc.getStructuralActivity("dev@rig")?.state).toBe("agent_active");
    expect(svc.getStructuralActivity("dev@rig")?.observedAt).toBeTruthy();
  });

  it("classifies an empty idle prompt as agent_idle", async () => {
    const svc = new SeatStructuralActivityService(mkTmux("output above\n❯ "));
    expect((await svc.pollSeat("dev@rig"))?.state).toBe("agent_idle");
  });

  it("getStructuralActivity is capture-FREE (reads the cache, never re-captures)", async () => {
    const counter = { captures: 0 };
    const svc = new SeatStructuralActivityService(mkTmux("⠹ Working… esc to interrupt", counter));
    await svc.pollSeat("dev@rig");
    svc.getStructuralActivity("dev@rig");
    svc.getStructuralActivity("dev@rig");
    expect(counter.captures).toBe(1); // reads do not capture — no per-request storm
  });
});

describe("SeatStructuralActivityService — MF1: a stale positive never survives a capture outage", () => {
  it("null capture after a positive verdict INVALIDATES the row (no false-live)", async () => {
    let content: string | null = "⠋ Working… esc to interrupt";
    const svc = new SeatStructuralActivityService({ capturePaneContent: async () => content } as never);
    await svc.pollSeat("s@rig");
    expect(svc.getStructuralActivity("s@rig")?.state).toBe("agent_active");
    content = null; // capture goes unavailable
    await svc.pollSeat("s@rig");
    expect(svc.getStructuralActivity("s@rig")).toBeNull(); // invalidated, not a stale positive
  });

  it("THROWING capture after a positive verdict invalidates the row", async () => {
    let mode = "ok";
    const svc = new SeatStructuralActivityService({
      capturePaneContent: async () => {
        if (mode === "throw") throw new Error("tmux gone");
        return "⠋ Working… esc to interrupt";
      },
    } as never);
    await svc.pollSeat("s@rig");
    expect(svc.getStructuralActivity("s@rig")?.state).toBe("agent_active");
    mode = "throw";
    await svc.pollSeat("s@rig");
    expect(svc.getStructuralActivity("s@rig")).toBeNull();
  });

  it("a read REFUSES + evicts an observation past the freshness window (poller made no progress)", async () => {
    let t = Date.parse("2026-08-10T20:00:00.000Z");
    const svc = new SeatStructuralActivityService(
      { capturePaneContent: async () => "⠋ Working… esc to interrupt" } as never,
      () => new Date(t),
      20,
      5000, // staleAfterMs
    );
    await svc.pollSeat("s@rig");
    expect(svc.getStructuralActivity("s@rig")?.state).toBe("agent_active"); // fresh
    t += 5000; // advance past the window; no fresh capture happened
    expect(svc.getStructuralActivity("s@rig")).toBeNull(); // refused + evicted
  });
});

describe("SeatStructuralActivityService — MF2: single-flight, held until settle", () => {
  function dbWith2RunningSeats() {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const reg = new SessionRegistry(db);
    const rig = rigRepo.createRig("r");
    for (const m of ["a", "b"]) {
      const node = rigRepo.addNode(rig.id, `dev.${m}`, { runtime: "claude-code" });
      const sess = reg.registerSession(node.id, `${m}@r`);
      reg.updateStatus(sess.id, "running");
      reg.updateBinding(node.id, { tmuxSession: `${m}@r`, attachmentType: "tmux" });
    }
    return db;
  }

  it("in-flight captures never exceed one sweep (N) across many ticks with held captures; resumes on release", async () => {
    const db = dbWith2RunningSeats();
    const releasers: Array<() => void> = [];
    let started = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const tmux = {
      capturePaneContent: async () => {
        started++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((res) => releasers.push(res));
        inFlight--;
        return "❯ ";
      },
    } as never;
    const svc = new SeatStructuralActivityService(tmux);

    // Fire three sweeps while the 2 captures are held. Only the first starts captures; the next two
    // hit the single-flight guard and no-op.
    const s1 = svc.pollAllRunningTmuxSeats(db);
    await new Promise((r) => setTimeout(r, 2)); // let the first sweep's captures start
    const s2 = svc.pollAllRunningTmuxSeats(db);
    const s3 = svc.pollAllRunningTmuxSeats(db);
    await new Promise((r) => setTimeout(r, 2));
    expect(started).toBe(2); // ONE sweep's worth
    expect(maxInFlight).toBe(2); // never 4 or 6 — no overlapping whole-fleet sweeps

    // Release the held captures → the first sweep settles; the skipped sweeps were already resolved.
    releasers.splice(0).forEach((fn) => fn());
    await Promise.all([s1, s2, s3]);

    // A later tick now resumes (single-flight released after settle).
    const s4 = svc.pollAllRunningTmuxSeats(db);
    await new Promise((r) => setTimeout(r, 2));
    expect(started).toBe(4); // resumed: another 2 captures
    expect(maxInFlight).toBe(2); // still bounded to one sweep
    releasers.splice(0).forEach((fn) => fn());
    await s4;
    db.close();
  });
});

describe("SeatStructuralActivityService: a pane with no output since its last capture is not captured again", () => {
  function dbWithSeats(n: number) {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const reg = new SessionRegistry(db);
    const rig = rigRepo.createRig("r");
    for (let i = 0; i < n; i++) {
      const node = rigRepo.addNode(rig.id, `dev.s${i}`, { runtime: "claude-code" });
      const sess = reg.registerSession(node.id, `s${i}@r`);
      reg.updateStatus(sess.id, "running");
      reg.updateBinding(node.id, { tmuxSession: `s${i}@r`, attachmentType: "tmux" });
    }
    return db;
  }
  function batchTmux(activity: Map<string, number>, text: Map<string, string>) {
    const captured: string[][] = [];
    return {
      captured,
      tmux: {
        capturePaneContent: async () => { throw new Error("per-target read not expected"); },
        capturePanesContent: async (targets: string[], _lines: number, now: () => Date) => {
          captured.push([...targets]);
          return new Map(targets.map((t) => [t, { text: text.get(t) ?? null, capturedAt: now() }]));
        },
        readAllSessionWindowActivity: async () => new Map(activity),
        readAllSessionWindows: async () => new Map([...activity].map(([s, a]) => [s, { activity: a, size: "80x24" }])),
      } as never,
    };
  }

  it("captures only seats whose window_activity moved, and keeps the others' verdicts fresh", async () => {
    let t = Date.parse("2026-10-13T00:00:00.500Z");
    const sec = () => Math.floor(t / 1000);
    const activity = new Map([["s0@r", sec() - 600], ["s1@r", sec() - 600]]);
    const text = new Map([["s0@r", "❯ "], ["s1@r", "✻ Drizzling… (3s · esc to interrupt)\n"]]);
    const { tmux, captured } = batchTmux(activity, text);
    const db = dbWithSeats(2);
    const svc = new SeatStructuralActivityService(tmux, () => new Date(t), 20, 5000);
    await svc.pollAllRunningTmuxSeats(db);
    expect(captured).toEqual([["s0@r", "s1@r"]]);
    const firstObservedAt = svc.getStructuralActivity("s0@r")!.observedAt;
    for (let i = 0; i < 8; i++) { t += 1000; await svc.pollAllRunningTmuxSeats(db); }
    expect(captured).toEqual([["s0@r", "s1@r"]]); // nothing written since: no capture
    expect(svc.getStructuralActivity("s0@r")?.state).toBe("agent_idle"); // still served, still fresh
    expect(svc.getStructuralActivity("s1@r")?.state).toBe("agent_active");
    // observedAt stays the capture; checkedAt is the sweep that found the pane unchanged.
    expect(svc.getStructuralActivity("s0@r")).toMatchObject({ observedAt: firstObservedAt, checkedAt: new Date(t).toISOString() });
    text.set("s0@r", "✻ Working… (1s · esc to interrupt)\n");
    activity.set("s0@r", sec());
    t += 1000; await svc.pollAllRunningTmuxSeats(db);
    expect(captured.at(-1)).toEqual(["s0@r"]);
    expect(svc.getStructuralActivity("s0@r")?.state).toBe("agent_active");
    db.close();
  });

  it("output in the same second as the last capture start is captured again", async () => {
    let t = Date.parse("2026-10-13T00:00:00.500Z");
    const activity = new Map([["s0@r", Math.floor(t / 1000)]]);
    const { tmux, captured } = batchTmux(activity, new Map([["s0@r", "❯ "]]));
    const db = dbWithSeats(1);
    const svc = new SeatStructuralActivityService(tmux, () => new Date(t), 20, 5000);
    await svc.pollAllRunningTmuxSeats(db);
    t += 1000; await svc.pollAllRunningTmuxSeats(db);
    expect(captured).toHaveLength(2);
    db.close();
  });

  it("no activity listing: every seat is captured every sweep", async () => {
    let t = Date.parse("2026-10-13T00:00:00.500Z");
    const { tmux, captured } = batchTmux(new Map(), new Map([["s0@r", "❯ "]]));
    (tmux as { readAllSessionWindowActivity: () => Promise<null> }).readAllSessionWindowActivity = async () => null;
    const db = dbWithSeats(1);
    const svc = new SeatStructuralActivityService(tmux, () => new Date(t), 20, 5000);
    for (let i = 0; i < 3; i++) { await svc.pollAllRunningTmuxSeats(db); t += 1000; }
    expect(captured).toHaveLength(3);
    db.close();
  });
});

describe("SeatStructuralActivityService: the skip yields the same states as capturing every sweep", () => {
  function dbWithSeat() {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const reg = new SessionRegistry(db);
    const rig = rigRepo.createRig("r");
    const node = rigRepo.addNode(rig.id, "dev.s0", { runtime: "claude-code" });
    const sess = reg.registerSession(node.id, "s0@r");
    reg.updateStatus(sess.id, "running");
    reg.updateBinding(node.id, { tmuxSession: "s0@r", attachmentType: "tmux" });
    return db;
  }
  // A pane as tmux reports it: the text, and window_activity bumped (to the current second) on every write.
  const IDLE = "• Done.\n\n❯ \n";
  const WORKING = "✻ Drizzling… (12s · esc to interrupt)\n";
  const ASK = "Do you want to proceed?\n❯ 1. Yes\n  2. No\n";
  // [second, screen or null for no write]: idle stretches, a write right after a skipped sweep, same-second writes.
  const script: Array<string | null> = [IDLE, null, null, null, WORKING, null, null, WORKING, ASK, null, null, IDLE, null,
    null, null, null, WORKING, IDLE, null, null];

  it("every sweep's verdict matches a service that captures every seat every sweep", async () => {
    const db = dbWithSeat();
    let t = Date.parse("2026-10-13T00:00:00.400Z");
    let text = "";
    let activity = 0;
    const captured = { skip: 0, full: 0 };
    const tmux = (who: "skip" | "full", hints: boolean) => ({
      capturePaneContent: async () => { throw new Error("per-target read not expected"); },
      capturePanesContent: async (targets: string[], _l: number, now: () => Date) => {
        captured[who] += targets.length;
        return new Map(targets.map((s) => [s, { text, capturedAt: now() }]));
      },
      ...(hints ? { readAllSessionWindows: async () => new Map([["s0@r", { activity, size: "80x24" }]]) } : {}),
    }) as never;
    const skip = new SeatStructuralActivityService(tmux("skip", true), () => new Date(t), 20, 5000);
    const full = new SeatStructuralActivityService(tmux("full", false), () => new Date(t), 20, 5000);
    for (const screen of script) {
      // A write lands at a random moment inside the second, before or after the sweep reads.
      if (screen !== null) { text = screen; activity = Math.floor(t / 1000); }
      await skip.pollAllRunningTmuxSeats(db);
      await full.pollAllRunningTmuxSeats(db);
      expect(skip.getStructuralActivity("s0@r")?.state, `t=${t}`).toBe(full.getStructuralActivity("s0@r")?.state);
      t += 1000;
    }
    expect(captured.full).toBe(script.length);
    expect(captured.skip).toBeLessThan(captured.full);
    db.close();
  });
});

describe("SeatStructuralActivityService: what the skip must not hide", () => {
  function dbWith(runtime: string) {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const reg = new SessionRegistry(db);
    const rig = rigRepo.createRig("r");
    const node = rigRepo.addNode(rig.id, "dev.s0", { runtime });
    const sess = reg.registerSession(node.id, "s0@r");
    reg.updateStatus(sess.id, "running");
    reg.updateBinding(node.id, { tmuxSession: "s0@r", attachmentType: "tmux" });
    return db;
  }
  const quiet = (window: () => Promise<Map<string, { activity: number; size: string }> | null>, text: () => string) => {
    const captured = { n: 0 };
    return {
      captured,
      tmux: {
        capturePaneContent: async () => { throw new Error("per-target read not expected"); },
        capturePanesContent: async (targets: string[], _l: number, now: () => Date) => {
          captured.n += targets.length;
          return new Map(targets.map((s) => [s, { text: text(), capturedAt: now() }]));
        },
        readAllSessionWindows: window,
      } as never,
    };
  };

  it("a pane switch to a dialog changes the pane key, so the next sweep reads it", async () => {
    let t = Date.parse("2026-10-13T00:00:00.400Z");
    const activity = Math.floor(t / 1000) - 600;
    let key = "80x24:%0:100:80x24:50";
    let text = "• Done.\n\n❯ \n";
    const { tmux } = quiet(async () => new Map([["s0@r", { activity, size: key }]]), () => text);
    const db = dbWith("claude-code");
    const svc = new SeatStructuralActivityService(tmux, () => new Date(t), 20, 5000);
    for (let i = 0; i < 4; i++) { await svc.pollAllRunningTmuxSeats(db); t += 1000; }
    expect(svc.getStructuralActivity("s0@r")?.state).toBe("agent_idle");
    // select-pane: no output, so window_activity stays; the active pane id changes and its screen is a dialog.
    key = "80x24:%1:101:80x24:0"; text = "Do you want to proceed?\n❯ 1. Yes\n  2. No\n";
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getStructuralActivity("s0@r")?.state).toBe("attention");
    db.close();
  });

  it("a window listing that hangs 8 s leaves the verdict present: the sweep captures every seat after 1 s", async () => {
    let t = Date.parse("2026-10-13T00:00:00.400Z");
    const hang = () => new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000));
    const { tmux, captured } = quiet(hang, () => "• Done.\n\n❯ \n");
    const db = dbWith("claude-code");
    const svc = new SeatStructuralActivityService(tmux, () => new Date(t), 20, 5000);
    const began = Date.now();
    for (let i = 0; i < 6; i++) {
      await svc.pollAllRunningTmuxSeats(db);
      t += 1000;
      expect(svc.getStructuralActivity("s0@r")?.state).toBe("agent_idle");
    }
    expect(captured.n).toBe(6);
    expect(Date.now() - began).toBeLessThan(6 * 1000 + 1500);
    db.close();
  }, 20_000);

  it("a listing that hangs 8 s stays the only one: no sweep starts another while it is pending", async () => {
    let t = Date.parse("2026-10-13T00:00:00.400Z");
    let live = 0, max = 0, started = 0;
    const hang = () => { started += 1; live += 1; max = Math.max(max, live);
      return new Promise<null>((resolve) => setTimeout(() => { live -= 1; resolve(null); }, 8000)); };
    const { tmux, captured } = quiet(hang, () => "• Done.\n\n❯ \n");
    const db = dbWith("claude-code");
    const svc = new SeatStructuralActivityService(tmux, () => new Date(t), 20, 5000);
    for (let i = 0; i < 6; i++) {
      await svc.pollAllRunningTmuxSeats(db);
      t += 1000;
      expect(svc.getStructuralActivity("s0@r")?.state).toBe("agent_idle");
    }
    expect(max).toBe(1);
    expect(started).toBe(1);
    expect(captured.n).toBe(6); // fallback captures carry on
    db.close();
  }, 20_000);

  it("an unchanged seat is read in full every 10 s, so a failing capture drops its verdict within 10 s", async () => {
    let t = Date.parse("2026-10-13T00:00:00.400Z");
    const activity = Math.floor(t / 1000) - 600;
    let fail = false;
    const captured = { n: 0 };
    const tmux = {
      capturePaneContent: async () => null,
      capturePanesContent: async (targets: string[], _l: number, now: () => Date) => {
        captured.n += targets.length;
        return new Map(targets.map((s) => [s, { text: fail ? null : "• Done.\n\n❯ \n", capturedAt: now() }]));
      },
      readAllSessionWindows: async () => new Map([["s0@r", { activity, size: "k" }]]),
    } as never;
    const db = dbWith("claude-code");
    const svc = new SeatStructuralActivityService(tmux, () => new Date(t), 20, 5000);
    await svc.pollAllRunningTmuxSeats(db);
    fail = true;
    let droppedAfter: number | null = null;
    for (let i = 1; i <= 12 && droppedAfter === null; i++) {
      t += 1000; await svc.pollAllRunningTmuxSeats(db);
      if (svc.getStructuralActivity("s0@r") === null) droppedAfter = i;
    }
    expect(droppedAfter).toBe(10);
    expect(captured.n).toBe(2);
    db.close();
  });

  it("a Codex seat keeps being read while the limit-banner emitter is attached: its at_limit row is refreshed by the read", async () => {
    let t = Date.parse("2026-10-13T00:00:00.400Z");
    const activity = Math.floor(t / 1000) - 600;
    const banner = "■ You've hit your usage limit. Upgrade to Pro (...), visit\nhttps://chatgpt.com/codex/settings/usage to purchase more credits or try again at 4:14 AM.\n";
    const { tmux, captured } = quiet(async () => new Map([["s0@r", { activity, size: "80x24:%0:100:80x24:0" }]]), () => banner);
    const db = dbWith("codex");
    const svc = new SeatStructuralActivityService(tmux, () => new Date(t), 20, 5000);
    const seen: Date[] = [];
    svc.attachCodexLimitBanner((_s, b, at) => { if (b) seen.push(at); });
    for (let i = 0; i < 10; i++) { await svc.pollAllRunningTmuxSeats(db); t += 1000; }
    expect(captured.n).toBe(10);
    expect(seen).toHaveLength(10);
    db.close();
  });

  it("a Codex seat without the emitter, and any other runtime, is still skipped when unchanged", async () => {
    for (const runtime of ["codex", "claude-code"]) {
      let t = Date.parse("2026-10-13T00:00:00.400Z");
      const activity = Math.floor(t / 1000) - 600;
      const { tmux, captured } = quiet(async () => new Map([["s0@r", { activity, size: "k" }]]), () => "❯ \n");
      const db = dbWith(runtime);
      const svc = new SeatStructuralActivityService(tmux, () => new Date(t), 20, 5000);
      for (let i = 0; i < 10; i++) { await svc.pollAllRunningTmuxSeats(db); t += 1000; }
      expect(captured.n, runtime).toBe(1);
      db.close();
    }
  });
});

describe("SeatStructuralActivityService: the Codex text cache follows the seat", () => {
  it("releases a stale seat's captured text, so a later sweep leaves both caches empty", async () => {
    let t = Date.parse("2026-12-04T07:50:00.400Z");
    const db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const reg = new SessionRegistry(db);
    const rig = rigRepo.createRig("r");
    const node = rigRepo.addNode(rig.id, "dev.s0", { runtime: "codex" });
    const sess = reg.registerSession(node.id, "s0@r");
    reg.updateStatus(sess.id, "running");
    reg.updateBinding(node.id, { tmuxSession: "s0@r", attachmentType: "tmux" });
    const svc = new SeatStructuralActivityService(mkTmux("› Ask Codex to do anything\n"), () => new Date(t), 20, 5000);
    const caches = svc as unknown as { latestBySession: Map<string, unknown>; lastCapturedText: Map<string, unknown> };

    await svc.pollAllRunningTmuxSeats(db);
    expect(caches.latestBySession.has("s0@r")).toBe(true);
    expect(caches.lastCapturedText.has("s0@r")).toBe(true);

    // The seat ages past the stale window: the read evicts it.
    t += 5001;
    expect(svc.getStructuralActivity("s0@r")).toBeNull();

    // The seat stops, and the next sweep finds nothing live.
    reg.updateStatus(sess.id, "stopped");
    await svc.pollAllRunningTmuxSeats(db);
    expect(caches.latestBySession.size).toBe(0);
    expect(caches.lastCapturedText.size).toBe(0);
    db.close();
  });

  it("sweeps captured text by its own keys when the observation was already evicted", async () => {
    let t = Date.parse("2026-12-04T07:50:00.400Z");
    const db = createFullTestDb();
    const svc = new SeatStructuralActivityService(mkTmux("› Ask Codex to do anything\n"), () => new Date(t), 20, 5000);
    const caches = svc as unknown as { latestBySession: Map<string, unknown>; lastCapturedText: Map<string, unknown> };
    await svc.pollSeat("gone@r", undefined, "codex");
    caches.latestBySession.delete("gone@r"); // evicted elsewhere, text left behind
    expect(caches.lastCapturedText.has("gone@r")).toBe(true);
    t += 1000;
    await svc.pollAllRunningTmuxSeats(db);
    expect(caches.lastCapturedText.size).toBe(0);
    db.close();
  });
});

describe("SeatStructuralActivityService: a failed scheduled sweep", () => {
  it("is reported, leaves no unhandled rejection, and the next tick captures", async () => {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const reg = new SessionRegistry(db);
    const rig = rigRepo.createRig("r");
    const node = rigRepo.addNode(rig.id, "dev.a", { runtime: "claude-code" });
    const sess = reg.registerSession(node.id, "a@r");
    reg.updateStatus(sess.id, "running");
    reg.updateBinding(node.id, { tmuxSession: "a@r", attachmentType: "tmux" });
    // The sweep's first read, before its per-seat and listener catches, fails once as a locked database would.
    const prepare = db.prepare.bind(db);
    let failures = 0;
    const read = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (failures === 0 && sql.includes("WHERE s.status = 'running'")) {
        failures++;
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      }
      return prepare(sql);
    }) as typeof db.prepare);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const svc = new SeatStructuralActivityService(mkTmux("⠋ Working… esc to interrupt"));
    try {
      svc.start(db, 100);
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((resolve) => setImmediate(resolve));
      expect(failures).toBe(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("[seat-structural-activity]"), expect.objectContaining({ code: "SQLITE_BUSY" }));
      expect(unhandled).toEqual([]);
      expect(svc.getStructuralActivity("a@r")).toBeNull();

      await vi.advanceTimersByTimeAsync(100);
      expect(svc.getStructuralActivity("a@r")?.state).toBe("agent_active");
      expect(log.mock.calls.filter(([message]) => String(message).includes("[seat-structural-activity]"))).toHaveLength(1);
    } finally {
      svc.stop();
      log.mockRestore();
      read.mockRestore();
      vi.useRealTimers();
      process.off("unhandledRejection", onUnhandled);
      db.close();
    }
  });
});

// Claude's held-message question is Claude's own: a seat the poller knows runs Codex, Pi or OMP can show the same text (a
// quoted reply, a pasted screen) without being asked anything, so only a Claude seat (or one whose runtime isn't known)
// reads it as a held message. The real capture from Claude Code 2.1.358 at 80 columns.
describe("SeatStructuralActivityService — Claude's held-message question, by the seat's runtime", () => {
  const realHeld = readFileSync(join(import.meta.dirname, "fixtures/held-message/claude-2.1.358-80col.txt"), "utf8");
  it.each(["claude-code", undefined] as const)("a %s seat at the real held-message question reads it as attention", async (runtime) => {
    const svc = new SeatStructuralActivityService(mkTmux(realHeld));
    expect(await svc.pollSeat("dev@rig", undefined, runtime)).toMatchObject({ state: "attention", reason: "permission_prompt" });
  });
  it.each(["codex", "pi", "omp", "omp-tui"] as const)("a %s seat showing the same screen isn't read as Claude's held message", async (runtime) => {
    const svc = new SeatStructuralActivityService(mkTmux(realHeld));
    expect((await svc.pollSeat("dev@rig", undefined, runtime))?.reason).not.toBe("permission_prompt");
  });
});
