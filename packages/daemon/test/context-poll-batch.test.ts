// The context poll's Codex home checks: physical process listings, latency and accepted results, through the real
// ContextMonitor, ContextUsageStore, ObservationPass and codexObservationHomeForSession, wired as startup.ts wires them.
// Only the OS is simulated, on a fake clock: pane lookups, the table read (a snapshot taken when the read BEGINS) and the
// running-home read. Runs against old and new source alike; FIXTURE_OUT collects the measured numbers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import BetterSqlite3 from "better-sqlite3";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { ObservationPass } from "../src/domain/process-observation-pass.js";
import { ProcessCensus } from "../src/domain/process-census.js";
import { observeCodexPaneProcess, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { resolveLiveCodexThreadId } from "../src/domain/model-divergence/current-generation-record.js";
import { codexObservationHomeForSession, type CodexObservationHome } from "../src/domain/seat-runtime-home.js";

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const label = process.env.FIXTURE_LABEL ?? "run";
const outDir = process.env.FIXTURE_OUT;
const record = (name: string, data: unknown) => { if (outDir) writeFileSync(join(outDir, `${label}-${name.replace(/[^a-z0-9]+/gi, "_")}.json`), JSON.stringify(data, null, 1)); };

let db: Database.Database;
let stateDir: string;
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] }); vi.setSystemTime(Date.UTC(2026, 11, 27, 12)); db = createFullTestDb(); stateDir = mkdtempSync(join(tmpdir(), "context-poll-batch-")); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); db.close(); rmSync(stateDir, { recursive: true, force: true }); });

const started = "Sat Dec 26 00:00:00 2026";
type Os = {
  listMs: number; paneMs: (seat: number) => number; homeMs: (seat: number, pid: number) => number;
  /** Seat -> its Codex process pid now; a different pid is a replacement. */
  codexPid: Map<number, number>;
  /** Seat -> its pane's shell pid now. */
  shellPid: Map<number, number>;
  failListing?: (n: number) => boolean;
  emptyListing?: (n: number) => boolean;
  /** Seat -> runtime (default codex); non-Codex seats have no thread and are read the way the monitor reads them. */
  runtime?: (seat: number) => "codex" | "claude-code" | "pi";
  /** When set, a resolved home is this directory's `<pid>` (a real Codex home the test wrote), not a label. */
  homesRoot?: string;
};

function world(n: number, os: Partial<Os> = {}) {
  const repo = new RigRepository(db), registry = new SessionRegistry(db);
  const rig = repo.createRig("fixture");
  const seats = Array.from({ length: n }, (_, k) => {
    const i = k + 1, runtime = os.runtime?.(i) ?? "codex", node = repo.addNode(rig.id, `reader${i}`, { runtime });
    const name = `reader${i}@fixture`, session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: `%${i}` });
    if (runtime === "codex") db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run(`thread-${i}`, session.id);
    return { i, nodeId: node.id, name, pane: `%${i}`, runtime };
  });
  const sim: Os = { listMs: 1600, paneMs: () => 15, homeMs: () => 50, codexPid: new Map(seats.map(s => [s.i, 5000 + s.i])),
    shellPid: new Map(seats.map(s => [s.i, 1000 + s.i])), ...os };
  const counts = { physical: 0, physicalFailed: 0, maxConcurrent: 0, paneLookups: 0, homeReads: 0 };
  // When things happened (fake clock), so a control can show which window it hit.
  const trace: Array<{ t: number; ev: "list-begin" | "post-ask" | "post-got" | "home-start" | "home-end"; who: string; began?: number }> = [];
  // Which listing a table came from: the pass hands back the very array the read returned.
  const beganOf = new WeakMap<NativeProcessRow[], number>();
  const hooks: { onPostAsk?: (session: string) => void; onHomeEnd?: (seat: number) => void } = {};
  let concurrent = 0;
  const table = (): NativeProcessRow[] => seats.flatMap(s => {
    const shell = sim.shellPid.get(s.i)!, codex = sim.codexPid.get(s.i)!;
    return [
      { pid: shell, ppid: 1, pgid: shell, tpgid: codex, executableName: "zsh", startedAt: started, command: "-zsh" },
      { pid: codex, ppid: shell, pgid: codex, tpgid: codex, executableName: "codex", startedAt: started, command: `codex resume thread-${s.i}` },
    ];
  });
  // The OS read: its rows are the table as it stood when the read BEGAN.
  const base = async (): Promise<NativeProcessRow[]> => {
    const n = ++counts.physical, rows = sim.emptyListing?.(n) ? [] : table();
    trace.push({ t: Date.now(), ev: "list-begin", who: String(n) });
    concurrent++; counts.maxConcurrent = Math.max(counts.maxConcurrent, concurrent);
    try {
      const began = Date.now();
      await sleep(sim.listMs);
      if (sim.failListing?.(n)) { counts.physicalFailed++; throw new Error("fixture: listing failed"); }
      beganOf.set(rows, began);
      return rows;
    } finally { concurrent--; }
  };
  const tmux = { getPanePid: async (target: string) => {
    counts.paneLookups++;
    const seat = seats.find(s => s.pane === target || s.name === target);
    if (!seat) return null;
    const answer = sim.shellPid.get(seat.i)!; // read when asked; answered after the lookup's latency
    await sleep(sim.paneMs(seat.i));
    return answer;
  } };
  const cache = new Map<string, { identity: string; home: string }>();
  const resolved: Array<{ session: string; at: number; result: string }> = [];
  // startup.ts resolveCodexObservationHome, apart from the simulated base, pane and home reads.
  const modelCensus = new ProcessCensus({ list: () => base() });
  const resolveHome = async (sessionName: string, pass?: ObservationPass): Promise<CodexObservationHome> => {
    const listProcesses = pass?.lister(base);
    const result = await codexObservationHomeForSession(db, sessionName, { cache,
      observe: async (target, fresh) => {
        const observed = await observeCodexPaneProcess({ target, tmux,
          listProcesses: () => {
            // The post-read check's lister call, made after this seat's second pane lookup.
            if (fresh) { trace.push({ t: Date.now(), ev: "post-ask", who: sessionName }); hooks.onPostAsk?.(sessionName); }
            const rows = listProcesses ? (listProcesses as (o?: { begunAfterCall?: boolean }) => Promise<NativeProcessRow[]>)({ begunAfterCall: fresh === true })
              : fresh ? modelCensus.listFresh() : modelCensus.list();
            return fresh ? rows.then(r => { trace.push({ t: Date.now(), ev: "post-got", who: sessionName, began: beganOf.get(r) }); return r; }) : rows;
          } });
        return observed ? { pid: observed.process.pid, fingerprint: observed.fingerprint } : null;
      },
      readHome: async pid => {
        counts.homeReads++;
        const seat = [...sim.codexPid].find(([, p]) => p === pid)?.[0] ?? 0;
        trace.push({ t: Date.now(), ev: "home-start", who: String(seat) });
        await sleep(sim.homeMs(seat, pid));
        trace.push({ t: Date.now(), ev: "home-end", who: String(seat) });
        hooks.onHomeEnd?.(seat);
        return sim.homesRoot ? join(sim.homesRoot, String(pid)) : `/homes/${pid}`;
      } });
    resolved.push({ session: sessionName, at: Date.now(), result: result.kind === "home" ? result.home : result.kind });
    return result;
  };
  const store = new ContextUsageStore(db, { stateDir, resolveCodexObservationHome: (name, pass) => resolveHome(name, pass) });
  const monitor = new ContextMonitor(db, store);
  const poll = async () => {
    const t0 = Date.now(), before = counts.physical;
    let end = 0;
    const done = monitor.pollOnce().then(() => { end = Date.now(); });
    await vi.advanceTimersByTimeAsync(600_000);
    await done;
    return { ms: end - t0, physical: counts.physical - before };
  };
  // One /nodes model read of every seat (CurrentModelReader.prepare's Codex path), for overlap scenarios.
  const nodesRequest = async () => {
    const t0 = Date.now(), cycle = modelCensus.cycleLister();
    await Promise.all(seats.map(async s => {
      const live = await resolveLiveCodexThreadId(s.pane, { getPanePid: tmux.getPanePid, listProcesses: cycle,
        readThreadIdByPid: async (pid: number, identity?: string) => { await sleep(80 + 170 * (s.i % 5)); return identity ? `thread-${pid}` : undefined; } });
      if (live.ok) await resolveHome(s.name);
    }));
    return Date.now() - t0;
  };
  const usage = () => seats.map(s => ({ seat: s.i, ...(store.getForNode(s.nodeId, s.name) as { availability?: string; reason?: string }) }))
    .map(u => `${u.seat}:${u.availability}:${u.reason ?? ""}`);
  return { seats, sim, counts, resolved, poll, nodesRequest, monitor, store, usage, registry, trace, hooks };
}

const lastHomes = (w: ReturnType<typeof world>, from = 0) => {
  const by = new Map<string, string>();
  for (const r of w.resolved.slice(from)) by.set(r.session, r.result);
  return w.seats.map(s => `${s.name}=${by.get(s.name) ?? "none"}`);
};

describe("cost and latency (measured; also run against the old source)", () => {
  it.each([
    ["15 seats, listing 1.6 s", 15, 1600],
    ["15 seats, listing 2.5 s", 15, 2500],
    ["4 seats, listing 1.6 s", 4, 1600],
    ["1 seat, listing 1.6 s", 1, 1600],
  ] as const)("cold then warm poll: %s", async (name, n, listMs) => {
    const w = world(n, { listMs });
    const cold = await w.poll();
    const coldHomes = lastHomes(w);
    const mark = w.resolved.length;
    const warm = await w.poll();
    const warmHomes = lastHomes(w, mark);
    record(`cost ${name}`, { cold, warm, homeReads: w.counts.homeReads, paneLookups: w.counts.paneLookups,
      maxConcurrentListings: w.counts.maxConcurrent, coldHomes, warmHomes, usage: w.usage(), heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1e6) });
    // Accepted results: every seat's verified home, cold and warm; the home is read once per process (cold only).
    expect(coldHomes).toEqual(w.seats.map(s => `${s.name}=/homes/${5000 + s.i}`));
    expect(warmHomes).toEqual(coldHomes);
    expect(w.counts.homeReads).toBe(n);
  });

  it("poll overlapping /nodes requests, listing 2.5 s", async () => {
    const w = world(15, { listMs: 2500 });
    const t0 = Date.now();
    let pollEnd = 0;
    const poll = w.monitor.pollOnce().then(() => { pollEnd = Date.now(); });
    const requests = [0, 300, 700].map(at => sleep(at).then(() => w.nodesRequest()));
    await vi.advanceTimersByTimeAsync(600_000);
    await poll;
    const latencies = await Promise.all(requests);
    record("overlap poll + 3 nodes requests 2.5s", { physical: w.counts.physical, pollMs: pollEnd - t0, nodesLatencyMs: latencies, maxConcurrentListings: w.counts.maxConcurrent, usage: w.usage() });
    expect(new Set(w.resolved.map(r => r.result.startsWith("/homes/") ? "home" : r.result))).toEqual(new Set(["home"]));
  });

  it("actual timer: start(30 s) for 3 minutes, listing 2.5 s, 15 seats", async () => {
    const w = world(15, { listMs: 2500 });
    const polls: number[] = [];
    const original = (w.monitor as unknown as { runPoll: () => Promise<void> }).runPoll.bind(w.monitor);
    (w.monitor as unknown as { runPoll: () => Promise<void> }).runPoll = () => { polls.push(Date.now()); return original(); };
    const t0 = Date.now();
    w.monitor.start(30_000);
    await vi.advanceTimersByTimeAsync(180_000);
    w.monitor.stop?.();
    record("timer 30s x 180s 2.5s 15 seats", { pollsStartedAtS: polls.map(p => (p - t0) / 1000), physical: w.counts.physical });
    expect(polls.length).toBeGreaterThan(0);
  });
});

describe("proof ordering and failure controls", () => {
  const settle = async <T>(p: Promise<T>) => { await vi.advanceTimersByTimeAsync(600_000); return p; };
  const homeOf = (w: ReturnType<typeof world>, name: string) => w.resolved.filter(r => r.session === name).at(-1)?.result;

  // Discriminator 1 (the gap batching would open): another seat's listing begins while A reads its home; A's process is
  // replaced after that listing began. A's post-read check must not take that listing.
  it("a post-read check never takes a listing begun during its own home read", async () => {
    const w = world(2, { homeMs: seat => seat === 1 ? 1000 : 50 });
    const pass = new ObservationPass();
    // Drive the startup resolver for both seats in one pass, concurrently, as a batch or a readiness check would.
    const run = (name: string) => (w.store as unknown as { resolveCodexObservationHome: (n: string, p: ObservationPass) => Promise<CodexObservationHome> })
      .resolveCodexObservationHome(name, pass);
    setTimeout(() => w.sim.codexPid.set(1, 6001), 2000); // after seat 2's post-read listing began (~1.7 s), before A's ends
    const results = await settle(Promise.all([run("reader1@fixture"), run("reader2@fixture")]));
    expect(results[1]).toEqual({ kind: "home", home: "/homes/5002" });
    expect(results[0]).toEqual({ kind: "unknown" });
  });

  // Discriminator 2: the barrier is after the seat's second pane lookup too. A's process is replaced after another
  // seat's listing began but before A's post-read pane lookup answers.
  it("a post-read check never takes a listing begun before its own second pane lookup", async () => {
    const w = world(2, { homeMs: () => 50, paneMs: seat => seat === 1 ? 400 : 15 });
    const pass = new ObservationPass();
    const run = (name: string) => (w.store as unknown as { resolveCodexObservationHome: (n: string, p: ObservationPass) => Promise<CodexObservationHome> })
      .resolveCodexObservationHome(name, pass);
    // Seat 2's post-read listing begins ~1.68 s; seat 1's post-read pane lookup runs ~2.05-2.45 s.
    setTimeout(() => w.sim.codexPid.set(1, 6001), 1800);
    const results = await settle(Promise.all([run("reader1@fixture"), run("reader2@fixture")]));
    expect(results).toEqual([{ kind: "unknown" }, { kind: "home", home: "/homes/5002" }]);
  });

  it.each([
    ["before the first observation", 0, { kind: "home", home: "/homes/6001" }],
    ["during the home read", 1700, { kind: "unknown" }],
  ] as const)("a gathered poll: seat 1's process replaced %s", async (_when, at, expected) => {
    const w = world(4, { homeMs: seat => seat === 1 ? 200 : 50 });
    if (at === 0) w.sim.codexPid.set(1, 6001); else setTimeout(() => w.sim.codexPid.set(1, 6001), at);
    await w.poll();
    expect(homeOf(w, "reader1@fixture") === "unknown" ? { kind: "unknown" } : { kind: "home", home: homeOf(w, "reader1@fixture") }).toEqual(expected);
    for (const i of [2, 3, 4]) expect(homeOf(w, `reader${i}@fixture`)).toBe(`/homes/${5000 + i}`);
  });

  // Replaced after the home read ended and before the post-read check asked (during its second pane lookup), so this
  // case cannot be passed by the home-read window. The trace shows which window it hit.
  it("a gathered poll: seat 1's process replaced between the home read and the post-read check", async () => {
    const w = world(4, { homeMs: seat => seat === 1 ? 200 : 50 });
    let replacedAt = -1;
    w.hooks.onHomeEnd = seat => { if (seat === 1 && replacedAt < 0) setTimeout(() => { replacedAt = Date.now(); w.sim.codexPid.set(1, 6001); }, 5); };
    await w.poll();
    const homeEnd = w.trace.find(e => e.ev === "home-end" && e.who === "1")!.t;
    const ask = w.trace.find(e => e.ev === "post-ask" && e.who === "reader1@fixture")!.t;
    expect(homeEnd < replacedAt && replacedAt < ask).toBe(true);
    expect(homeOf(w, "reader1@fixture")).toBe("unknown");
    for (const i of [2, 3, 4]) expect(homeOf(w, `reader${i}@fixture`)).toBe(`/homes/${5000 + i}`);
    record("replaced between home read and post check", { homeEnd, replacedAt, ask, trace: w.trace });
  });

  // Seat 1 asks first and waits at the gate for the slower seats; its process is replaced while it waits. The shared
  // listing begins after the replacement, so seat 1 reads unknown and the others keep their homes.
  it("a gathered poll: seat 1 waiting at the gate, its process replaced during the wait", async () => {
    const w = world(4, { homeMs: seat => seat === 1 ? 50 : 200 });
    let replacedAt = -1;
    w.hooks.onPostAsk = name => { if (name === "reader1@fixture" && replacedAt < 0) setTimeout(() => { replacedAt = Date.now(); w.sim.codexPid.set(1, 6001); }, 20); };
    await w.poll();
    const ask = w.trace.find(e => e.ev === "post-ask" && e.who === "reader1@fixture")!.t;
    const lastAsk = Math.max(...w.trace.filter(e => e.ev === "post-ask").map(e => e.t));
    const sharedBegin = w.trace.find(e => e.ev === "list-begin" && e.t >= lastAsk)?.t;
    // The window exists only with a gate: seat 1's next listing begins after the replacement (on the old serial poll it
    // began at seat 1's own ask, before the replacement, so this setup assertion is new-source only).
    const seat1Listing = w.trace.find(e => e.ev === "list-begin" && e.t >= ask)!.t;
    expect(ask < replacedAt && replacedAt < seat1Listing && seat1Listing === sharedBegin).toBe(true);
    expect(homeOf(w, "reader1@fixture")).toBe("unknown");
    for (const i of [2, 3, 4]) expect(homeOf(w, `reader${i}@fixture`)).toBe(`/homes/${5000 + i}`);
    record("replaced while waiting at the gate", { ask, replacedAt, lastAsk, sharedBegin, physical: w.counts.physical, trace: w.trace });
  });

  // A read-ahead sample is judged when the loop uses it: seat 2's read finishes while the loop still waits on seat 1,
  // then seat 2's binding changes; the poll persists nothing for seat 2 and the others are stored as usual.
  it("a seat changed after its read-ahead finished and before the loop used it persists nothing that poll", async () => {
    const w = world(4, { homeMs: seat => seat === 1 ? 3000 : 50 });
    const persisted: string[] = [];
    const persist = w.store.persist.bind(w.store);
    vi.spyOn(w.store, "persist").mockImplementation((nodeId, usage) => { persisted.push(nodeId); return persist(nodeId, usage); });
    const read = w.store.readObservedCodexAndNormalize.bind(w.store);
    let changedWhile: string[] | null = null;
    vi.spyOn(w.store, "readObservedCodexAndNormalize").mockImplementation(async (input, pass) => {
      const sample = await read(input, pass);
      if (input.sessionName === "reader2@fixture" && changedWhile === null) {
        changedWhile = [...persisted];
        w.registry.updateBinding(w.seats[1]!.nodeId, { tmuxPane: "%9" });
      }
      return sample;
    });
    await w.poll();
    // Setup (new-source only: the old poll had no read-ahead): the loop had used no sample yet, it was waiting on seat 1.
    expect(changedWhile).toEqual([]);
    expect(persisted).toEqual([w.seats[0]!.nodeId, w.seats[2]!.nodeId, w.seats[3]!.nodeId]);
  });

  it("a seat changed while its read-ahead still runs: the poll waits for that read before the next batch and before it ends", async () => {
    const w = world(9, { homeMs: seat => seat === 1 ? 3000 : seat === 2 ? 20_000 : 50 });
    const read = w.store.readObservedCodexAndNormalize.bind(w.store);
    let inFlight = 0, maxInFlight = 0, seat2SettledAt = 0;
    vi.spyOn(w.store, "readObservedCodexAndNormalize").mockImplementation(async (input, pass) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      try { return await read(input, pass); }
      finally { inFlight--; if (input.sessionName === "reader2@fixture") seat2SettledAt = Date.now(); }
    });
    // While the loop waits on seat 1, seat 2 changes; its read, begun in the first batch, is still running.
    setTimeout(() => w.registry.updateBinding(w.seats[1]!.nodeId, { tmuxPane: "%9" }), 1000);
    const t0 = Date.now();
    const { ms } = await w.poll();
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(seat2SettledAt).toBeGreaterThan(0);
    expect(t0 + ms).toBeGreaterThanOrEqual(seat2SettledAt);
  });

  it.each(["binding", "session"])("a gathered poll: seat 1's %s replaced during its home read reads unknown, others unaffected", async change => {
    const w = world(4, { homeMs: seat => seat === 1 ? 500 : 50 });
    setTimeout(() => {
      if (change === "binding") w.registry.updateBinding(w.seats[0]!.nodeId, { tmuxPane: "%9" });
      else w.registry.registerSession(w.seats[0]!.nodeId, "reader1@fixture");
    }, 1800);
    await w.poll();
    expect(homeOf(w, "reader1@fixture")).toBe("unknown");
    for (const i of [2, 3, 4]) expect(homeOf(w, `reader${i}@fixture`)).toBe(`/homes/${5000 + i}`);
  });

  it("an empty post-read listing reads unknown for every seat that shared it", async () => {
    const w = world(4, { emptyListing: n => n === 2 });
    await w.poll();
    expect(w.seats.map(s => homeOf(w, s.name))).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  });

  it("a failed shared post-read listing: its seats share ONE fallback, begun after the failure and after each call", async () => {
    const w = world(4, { failListing: n => n === 2 });
    await w.poll();
    expect(w.seats.map(s => homeOf(w, s.name))).toEqual(w.seats.map(s => `/homes/${5000 + s.i}`));
    record("failed shared post listing", { physical: w.counts.physical, failed: w.counts.physicalFailed, maxConcurrentListings: w.counts.maxConcurrent, trace: w.trace });
    const begins = w.trace.filter(e => e.ev === "list-begin");
    // First tables, the failed shared post table, then exactly one fallback, begun after the failure.
    expect(begins.length).toBe(3);
    expect(begins[2]!.t).toBeGreaterThanOrEqual(begins[1]!.t + w.sim.listMs);
    for (const s of w.seats) {
      const ask = w.trace.find(e => e.ev === "post-ask" && e.who === s.name)!.t;
      expect(w.trace.find(e => e.ev === "post-got" && e.who === s.name)!.began).toBe(begins[2]!.t);
      expect(ask).toBeLessThanOrEqual(begins[2]!.t);
    }
    expect(w.counts.maxConcurrent).toBe(1);
  });

  it("a failed shared post-read listing whose fallback fails too: unknown for every seat, still one fallback", async () => {
    const w = world(4, { failListing: n => n >= 2 });
    await w.poll();
    expect(w.seats.map(s => homeOf(w, s.name))).toEqual(["unknown", "unknown", "unknown", "unknown"]);
    expect(w.counts.physical).toBe(3);
  });

  // Seats reach the gate about 300 ms apart (wider than the 250 ms gather limit). Each post check's listing begins
  // after its own call, and the poll runs at most one gathered listing at a time.
  it("spread arrivals: peak concurrent listings, and every post check's listing begun after its own call", async () => {
    const w = world(4, { homeMs: seat => 50 + 300 * (seat - 1) });
    const cold = await w.poll();
    expect(w.seats.map(s => homeOf(w, s.name))).toEqual(w.seats.map(s => `/homes/${5000 + s.i}`));
    const posts = w.seats.map(s => ({ seat: s.i,
      ask: w.trace.find(e => e.ev === "post-ask" && e.who === s.name)!.t,
      began: w.trace.find(e => e.ev === "post-got" && e.who === s.name)!.began! }));
    for (const p of posts) expect(p.ask).toBeLessThanOrEqual(p.began);
    record("spread arrivals 300ms", { cold, maxConcurrentListings: w.counts.maxConcurrent, listingBegins: w.trace.filter(e => e.ev === "list-begin").map(e => e.t), posts });
    expect(w.counts.maxConcurrent).toBe(1);
  });

  it("a failed listing and failed fallbacks read unknown, never a cached success", async () => {
    const w = world(4, { failListing: n => n >= 2 });
    await w.poll();
    expect(w.seats.map(s => homeOf(w, s.name))).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  });

  it("a slow cold home read holds the others no longer than the gather limit, and still gets its own later table", async () => {
    const w = world(4, { homeMs: seat => seat === 1 ? 3000 : 50 });
    const cold = await w.poll();
    expect(w.seats.map(s => homeOf(w, s.name))).toEqual(["/homes/5001", "/homes/5002", "/homes/5003", "/homes/5004"]);
    record("slow cold home read", { cold, physical: w.counts.physical });
  });

  it("one seat's failing read is isolated: it reads parse_error, the batch's other seats publish", async () => {
    const w = world(4);
    const original = (w.store as unknown as { resolveCodexObservationHome: (n: string, p?: ObservationPass) => Promise<CodexObservationHome> }).resolveCodexObservationHome;
    (w.store as unknown as { resolveCodexObservationHome: unknown }).resolveCodexObservationHome = (n: string, p?: ObservationPass) =>
      n === "reader2@fixture" ? Promise.reject(new Error("fixture: home read threw")) : original(n, p);
    await w.poll();
    const usage = w.usage();
    expect(usage[1]).toBe("2:unknown:parse_error");
    expect([usage[0], usage[2], usage[3]].every(u => u.endsWith(":no_data"))).toBe(true);
  });

  // Known readings, mixed runtimes: real Codex homes (state DB + rollout per running process), a Claude sidecar and Pi
  // usage entries, with Claude and Pi seats between the Codex seats. Every seat must store its own reading.
  it("known readings with Claude and Pi seats between Codex seats: each seat stores its own sample", async () => {
    db.close();
    db = createAllMigrationsTestDb();
    const kinds = ["codex", "claude-code", "codex", "pi", "codex", "claude-code", "codex", "codex"] as const;
    const homesRoot = join(stateDir, "homes");
    const w = world(kinds.length, { runtime: seat => kinds[seat - 1]!, homesRoot });
    const now = new Date().toISOString();
    for (const s of w.seats) {
      const tokens = 1000 * s.i;
      if (s.runtime === "codex") {
        const home = join(homesRoot, String(5000 + s.i)), rollout = join(home, "sessions", `thread-${s.i}.jsonl`);
        mkdirSync(join(home, "sessions"), { recursive: true });
        writeFileSync(rollout, JSON.stringify({ timestamp: now, type: "event_msg", payload: { type: "token_count",
          info: { last_token_usage: { input_tokens: tokens, output_tokens: s.i, total_tokens: tokens + s.i }, model_context_window: 100_000 } } }) + "\n");
        const state = new BetterSqlite3(join(home, "state_5.sqlite"));
        state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
        state.prepare("INSERT INTO threads VALUES (?, ?)").run(`thread-${s.i}`, rollout);
        state.close();
      } else if (s.runtime === "claude-code") {
        mkdirSync(join(stateDir, "state", "context-usage"), { recursive: true });
        writeFileSync(w.store.getSidecarPath(s.name), JSON.stringify({
          occupant_generation: w.registry.currentOccupantTenure(s.nodeId)?.generationUuid,
          context_window: { context_window_size: 200_000, used_percentage: s.i, remaining_percentage: 100 - s.i,
            total_input_tokens: tokens, total_output_tokens: s.i, current_usage: `${s.i}% used` },
          session_id: `claude-${s.i}`, session_name: s.name, transcript_path: `/t/${s.i}`, sampled_at: now }));
      } else {
        const created = (db.prepare("SELECT created_at FROM sessions WHERE session_name = ?").get(s.name) as { created_at: string }).created_at;
        db.prepare(`INSERT INTO pi_usage_entries (pi_session_id, entry_id, parent_entry_id, entry_timestamp, kind, usage_category,
          provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_total, stop_reason, origin,
          seat_session, node_id, occupant_generation, recorded_at)
          VALUES ('pi-${s.i}', 'e${s.i}', NULL, ?, 'assistant', NULL, 'p', 'm', ?, ?, 0, 0, NULL, 'stop', 'own', ?, ?, NULL, ?)`)
          .run(new Date(Date.parse(created.replace(" ", "T") + (created.endsWith("Z") ? "" : "Z")) + 60_000).toISOString(), tokens, s.i, s.name, s.nodeId, now);
      }
    }
    await w.poll();
    const stored = w.seats.map(s => {
      const u = w.store.getForNode(s.nodeId, s.name) as { availability?: string; totalInputTokens?: number | null; transcriptPath?: string | null; source?: string };
      return { seat: s.i, runtime: s.runtime, availability: u.availability, input: u.totalInputTokens, source: u.source,
        transcript: u.transcriptPath?.replace(stateDir, "<state>") ?? null };
    });
    record("known readings mixed runtimes", { stored, physical: w.counts.physical, maxConcurrentListings: w.counts.maxConcurrent });
    for (const u of stored) {
      expect(u.availability).toBe("known");
      expect(u.input).toBe(1000 * u.seat);
      expect(u.source).toBe({ codex: "codex_token_count_jsonl", "claude-code": "claude_statusline_json", pi: "pi_usage_entries" }[u.runtime]);
      if (u.runtime === "codex") expect(u.transcript).toBe(join("<state>", "homes", String(5000 + u.seat), "sessions", `thread-${u.seat}.jsonl`));
    }
  });
});
