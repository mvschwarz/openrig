// Live's daemon load: daemon CPU and event-loop lag with Live closed, open in one tab and in five, on a 200-agent fixture; the budget is no
// measurable rise with it closed. Run on demand, not in the suite:
//   LIVE_LOAD=1 npx vitest run test/live-load.bench.test.ts
// The fixture: 200 agents' queue activity on the real app and bus (created, claimed, updated), at an average team's rate and a burst.
// The page load is what Studio does today: each open tab polls Work (every 15 s) and Needs you (every 10 s). With Live, the Studio host
// holds ONE /api/events?types= stream for every tab (server/live.mjs); the pages KEEP their polls as the floor (their reads hold other
// machines' asks and roster rows the stream never carries), and each tab that opens Live makes its opening reads (the
// open snapshot, the night's pages, the usual read, which the host caches). So a Live tab costs what a tab costs today plus those reads,
// and the daemon holds one stream however many tabs: the budget below says so.
// Time is compressed 10x (polls every 1.5 s / 1 s, events 10x faster) so each phase is a few seconds; the ratios are what matter.
// The opening reads happen once per tab, not at a rate, so they're measured on their own (CPU time per opening). Inside a compressed
// phase they would count as if five tabs reopened every few seconds.
import { describe, it, expect } from "vitest";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import { createMigratedTestDb } from "./helpers/test-db-template.js";
import { createTestApp, migrationsForFullTestDb } from "./helpers/test-app.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";

const RUN = process.env.LIVE_LOAD === "1";
const AGENTS = 200, PHASE_MS = Number(process.env.LIVE_LOAD_MS ?? 8_000), SPEEDUP = 10, SEED = Number(process.env.LIVE_LOAD_SEED ?? 2_000);
const TYPES = "queue.,qitem.,chat.message,agent.activity,wake.";
const OPEN_CPU_MS = 1_000, WAITING_HOLD_MS = 2_000;

async function phase(name: string, run: (stop: { done: boolean }) => Promise<void>) {
  const h = monitorEventLoopDelay({ resolution: 10 }); h.enable();
  const cpu0 = process.cpuUsage(), t0 = performance.now(), stop = { done: false };
  const runner = run(stop);
  await new Promise((r) => setTimeout(r, PHASE_MS));
  stop.done = true; await runner;
  const cpu = process.cpuUsage(cpu0), wall = performance.now() - t0; h.disable();
  return { name, cpuPct: +(((cpu.user + cpu.system) / 1000 / wall) * 100).toFixed(1), lagMeanMs: +(h.mean / 1e6).toFixed(2), lagP99Ms: +(h.percentile(99) / 1e6).toFixed(2) };
}

describe.skipIf(!RUN)("Live's daemon load on a 200-agent fixture", () => {
  it("closed vs 1 tab vs 5 tabs (and 5 naive streams, for scale)", async () => {
    // The shared fixture plus the queue's target_repo column, which a compact list reads (as a real daemon's database has it).
    const db = createMigratedTestDb([...migrationsForFullTestDb, queueTargetRepoSchema]);
    // The app's queue routes read the repo it's given (createTestApp wires none by default): one bus for the repo, the routes and the stream.
    const eventBus = new EventBus(db), seedRepo = new QueueRepository(db, eventBus);
    const { app } = createTestApp(db, { appDeps: { queueRepo: seedRepo, eventBus } as never });
    // Today's poll must be a real read: an error answer is cheap and would make polling look free.
    for (const path of ["/api/queue/list?limit=50", "/api/queue/list?state=pending&limit=50", "/api/queue/list?state=in-progress&compact=1&limit=50"]) {
      const res = await app.request(path); expect(res.status, path).toBe(200); await res.arrayBuffer();
    }
    // A team's standing queue, so today's polls read what they would: SEED pending items across the agents.
    db.transaction(() => {
      for (let i = 0; i < SEED; i++) seedRepo.createWithinTransaction({ sourceSession: `lead@team`, destinationSession: `agent${i % AGENTS}@team`, body: `seeded work ${i}`, priority: "routine", tags: ["project:demo", `mission:m${i % 7}`] });
    })();
    // 200 agents' activity: about one queue event per agent every 2 minutes on average (an active team), compressed 10x.
    const perSec = (AGENTS / 120) * SPEEDUP;
    let seq = 0;
    const activity = async (stop: { done: boolean }) => {
      while (!stop.done) {
        const n = ++seq, agent = `agent${n % AGENTS}@team`;
        const kind = ["queue.created", "queue.claimed", "queue.updated"][n % 3];
        eventBus.emit(kind === "queue.created" ? { type: "queue.created", qitemId: `q${n}`, sourceSession: "lead@team", destinationSession: agent, priority: "routine", tier: null, summary: `work ${n}` }
          : kind === "queue.claimed" ? { type: "queue.claimed", qitemId: `q${n - 1}`, destinationSession: agent, claimedAt: new Date().toISOString(), closureRequiredAt: null, summary: `work ${n - 1}` }
          : { type: "queue.updated", qitemId: `q${n - 2}`, fromState: "in-progress", toState: "done", closureReason: "no-follow-on", closureTarget: null, actorSession: agent, summary: `work ${n - 2}` } as never);
        await new Promise((r) => setTimeout(r, 1000 / perSec));
      }
    };
    // Today's pages: each tab polls Work and Needs you.
    const polls = (tabs: number) => async (stop: { done: boolean }) => {
      const loops = [];
      for (let t = 0; t < tabs; t++) {
        loops.push((async () => { while (!stop.done) { await (await app.request("/api/queue/list?limit=50")).arrayBuffer(); await new Promise((r) => setTimeout(r, 15_000 / SPEEDUP)); } })());
        loops.push((async () => { while (!stop.done) { await (await app.request("/api/queue/list?state=pending&limit=50")).arrayBuffer(); await new Promise((r) => setTimeout(r, 10_000 / SPEEDUP)); } })());
      }
      await Promise.all(loops);
    };
    // A tab opening Live: the open snapshot, a page of the night, and (once per host, cached) the usual read.
    const openTab = async (first: boolean) => {
      const since = encodeURIComponent(new Date(Date.now() - 12 * 3_600_000).toISOString());
      await (await app.request("/api/queue/list?state=pending&limit=500")).arrayBuffer();
      await (await app.request(`/api/events/page?since=${since}&types=${encodeURIComponent(TYPES)}&limit=500`)).arrayBuffer();
      if (first) await (await app.request("/api/queue/usual")).arrayBuffer();
    };
    // Live's stuck words: the host's one shared read, for any number of tabs. Inside the phases, the claimed rows compact (with Core's
    // pickup) every 60 s. The waiting rows in full (for the backstop) are read only every 5 min, so that read is measured on its own below
    // and counted at its own interval, as the openings are: inside a time-compressed phase it would count as if it ran every few seconds.
    const read = async (q: string) => {
      const res = await app.request(`/api/queue/list?${q}&limit=10000`);
      if (res.status !== 200) throw new Error(`the stuck read's ${q} answered ${res.status}: an error is cheap and would make it look free`);
      await res.arrayBuffer();
    };
    const stuckReads = async (stop: { done: boolean }) => {
      while (!stop.done) { await read("state=in-progress&compact=1"); await new Promise((r) => setTimeout(r, 60_000 / SPEEDUP)); }
    };
    // Live: streams read whole, as the host's upstream does (one, for any number of tabs).
    const streams = (n: number) => async (stop: { done: boolean }) => {
      const readers = [];
      for (let i = 0; i < n; i++) {
        const res = await app.request(`/api/events?types=${encodeURIComponent(TYPES)}&replay=0`);
        const reader = res.body!.getReader();
        readers.push((async () => { while (!stop.done) { const { done } = await Promise.race([reader.read(), new Promise<{ done: boolean }>((r) => setTimeout(() => r({ done: false }), 200))]); if (done) break; } reader.cancel().catch(() => {}); })());
      }
      await Promise.all(readers);
    };
    const results = [];
    results.push(await phase("idle (no activity, nothing open)", async () => {}));
    results.push(await phase("activity, nothing open", async (s) => { await activity(s); }));
    results.push(await phase("Live closed, 1 tab polling (today)", async (s) => { await Promise.all([activity(s), polls(1)(s)]); }));
    results.push(await phase("Live closed, 5 tabs polling (today)", async (s) => { await Promise.all([activity(s), polls(5)(s)]); }));
    results.push(await phase("Live open, 1 tab (one stream, its polls, the shared stuck read)", async (s) => { await Promise.all([activity(s), streams(1)(s), polls(1)(s), stuckReads(s)]); }));
    results.push(await phase("Live open, 5 tabs (one stream and one stuck read at the daemon, five tabs' polls)", async (s) => { await Promise.all([activity(s), streams(1)(s), polls(5)(s), stuckReads(s)]); }));
    results.push(await phase("for scale: 5 naive streams (no host fan-out)", async (s) => { await Promise.all([activity(s), streams(5)(s)]); }));
    // Five tabs opening Live one after another while the team works: the daemon's CPU time for each opening (the first also reads the usual).
    const openings = [];
    for (let t = 0; t < 5; t++) {
      const stop = { done: false }, busy = activity(stop);
      const cpu0 = process.cpuUsage(), t0 = performance.now();
      await openTab(t === 0);
      const cpu = process.cpuUsage(cpu0), wallMs = performance.now() - t0;
      stop.done = true; await busy;
      openings.push({ tab: t + 1, cpuMs: +((cpu.user + cpu.system) / 1000).toFixed(1), wallMs: +wallMs.toFixed(1) });
    }
    // The waiting rows' full read, three times while the team works: its CPU time, and the longest the event loop waited meanwhile (a
    // probe every 10 ms, since one long synchronous stretch leaves a delay histogram nothing to sample).
    const waitingReads = [];
    for (let i = 0; i < 3; i++) {
      const stop = { done: false }, busy = activity(stop);
      let worst = 0, last = performance.now();
      const probe = setInterval(() => { const t = performance.now(); worst = Math.max(worst, t - last - 10); last = t; }, 10);
      const cpu0 = process.cpuUsage(), t0 = performance.now();
      await read("state=pending");
      const cpu = process.cpuUsage(cpu0), wallMs = performance.now() - t0; clearInterval(probe); worst = Math.max(worst, performance.now() - last - 10);
      stop.done = true; await busy;
      waitingReads.push({ cpuMs: +((cpu.user + cpu.system) / 1000).toFixed(1), wallMs: +wallMs.toFixed(1), loopHeldMs: +Math.max(0, worst).toFixed(1) });
    }
    const out = JSON.stringify({ agents: AGENTS, seededItems: SEED, eventsPerSecCompressed: +perSec.toFixed(1), phaseMs: PHASE_MS, results, openings, waitingReads }, null, 2);
    if (process.env.LIVE_LOAD_OUT) writeFileSync(process.env.LIVE_LOAD_OUT, out); else console.log(out);
    expect(results.length).toBe(7);
    // The budget: with five tabs open, Live (one stream and one stuck read, plus the same polls) costs the daemon at most a fifth more CPU, and its event loop at
    // most 50 ms more at the 99th percentile, than the same five tabs polling today.
    const today = results[3]!, live5 = results[5]!;
    expect(live5.cpuPct, `Live 5 tabs ${live5.cpuPct}% vs today ${today.cpuPct}%`).toBeLessThanOrEqual(today.cpuPct * 1.2 + 2);
    expect(live5.lagP99Ms, `Live 5 tabs p99 ${live5.lagP99Ms} ms vs today ${today.lagP99Ms} ms`).toBeLessThanOrEqual(today.lagP99Ms + 50);
    // Opening a tab, with SEED waiting items and the team at work: at most OPEN_CPU_MS of the daemon's CPU (CPU time includes the activity
    // running meanwhile, so it overstates the opening).
    for (const o of openings) expect(o.cpuMs, `opening tab ${o.tab}: ${o.cpuMs} ms CPU`).toBeLessThanOrEqual(OPEN_CPU_MS);
    // The waiting rows' full read, every 5 min for the whole host: at most 2% of a core on average over its interval, and the event loop
    // never held longer than WAITING_HOLD_MS while it runs.
    for (const w of waitingReads) {
      expect(w.cpuMs / 300_000, `the waiting rows' full read: ${w.cpuMs} ms CPU every 5 min`).toBeLessThanOrEqual(0.02);
      expect(w.loopHeldMs, `the waiting rows' full read held the event loop ${w.loopHeldMs} ms`).toBeLessThanOrEqual(WAITING_HOLD_MS);
    }
    db.close();
  }, 7 * PHASE_MS + 240_000);
});
