// The opt-in wake loop in the openrig-user skill, run exactly as shipped: extracted from the skill, executed by sh,
// calling the built `rig` CLI against the daemon's real queue routes over HTTP. It must wake on new owned work,
// survive failed polls, and end at its deadline.
import { afterAll, describe, it, type TestContext } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import type Database from "better-sqlite3";
import { createTestApp } from "../../daemon/test/helpers/test-app.js";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";

const SKILL = new URL("../../daemon/assets/plugins/openrig-core/skills/openrig-user/SKILL.md", import.meta.url);
const CLI = new URL("../dist/bin-wrapper.js", import.meta.url);
const DESK = "desk@team";

/** The first `sh` block after the "Wake on new work" heading: the text agents are told to run. */
function shippedLoop(): string {
  const skill = fs.readFileSync(SKILL, "utf8");
  const section = skill.slice(skill.indexOf("#### Wake on new work"));
  const match = /```sh\n([\s\S]*?)```/.exec(section);
  if (!match) throw new Error("no sh block under 'Wake on new work' in the openrig-user skill");
  return match[1]!;
}

/** The shared test setup's exit and signal cleanup leaves a folder registered here or carrying the marker. */
function retain(root: string, why: string) {
  const registry = process as unknown as Record<symbol, Set<string> | undefined>;
  (registry[Symbol.for("openrig.test.retained-roots")] ??= new Set()).add(root);
  try { fs.writeFileSync(path.join(root, ".openrig-retained"), `${why}\n`); }
  catch (error) { console.warn(`Retention marker not written in ${root}: ${(error as Error).message}`); }
}

// Each loop leads its own process group, so `sh`, the `rig` it is polling with and `sleep` end together. A terminal's
// Ctrl-C and a signal to this worker don't reach that group, so they are passed on here, before the shared setup
// removes the worker's temp folder.
const loops = new Map<ChildProcess, { root: string; closed: Promise<unknown> }>();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
function killLoops() {
  for (const [child, { root }] of loops) {
    // The shared setup's signal and exit cleanup runs immediately after this handler and cannot await a close.
    // Keep the folder before signalling: a delivered SIGKILL is not a reaped group, and the worker is ending.
    const why = `wake loop ${child.pid} retained: signal/exit cleanup cannot confirm its group closed`;
    retain(root, why);
    try { console.warn(why); } catch { /* the worker is ending */ }
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* retained above; the marker is the recovery path */ }
  }
}
function onSignal(signal: NodeJS.Signals) {
  killLoops();
  // With no other listener left, nothing else re-raises it.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}
process.prependOnceListener("exit", killLoops);
for (const signal of SIGNALS) process.prependOnceListener(signal, onSignal);
afterAll(() => {
  if (loops.size) return; // one that wouldn't stop: keep trying as the worker ends
  process.removeListener("exit", killLoops);
  for (const signal of SIGNALS) process.removeListener(signal, onSignal);
});

async function fixture(onTestFinished: TestContext["onTestFinished"], pollClock = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wake-loop-"));
  let db: Database.Database | undefined;
  let server: ServerType | undefined;
  onTestFinished(async () => {
    // Loops first. One that isn't confirmed stopped fails the test here and keeps the server, database and root.
    for (const [child, loop] of loops) {
      if (loop.root !== root) continue;
      let killError = "";
      try { process.kill(-child.pid!, "SIGKILL"); } catch (error) { killError = ` (kill: ${(error as Error).message})`; }
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<"late">((resolve) => { timer = setTimeout(resolve, 5_000, "late"); });
      const outcome = await Promise.race([loop.closed, late]);
      clearTimeout(timer);
      if (outcome === "late") {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        const why = `wake loop ${child.pid} is not confirmed stopped${killError}`;
        retain(root, why);
        throw new Error(`${why}; ${root} is kept`);
      }
    }
    try {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    } finally {
      try { db?.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  });
  fs.mkdirSync(path.join(root, "bin"));
  // The agent's `rig`: this checkout's built CLI.
  fs.writeFileSync(path.join(root, "bin", "rig"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fileURLToPath(CLI))} "$@"\n`, { mode: 0o755 });
  // For poll-sequence assertions, advance the loop's clock with HTTP polls, not CLI startup time.
  // Other cases still exercise the shipped loop against the real clock and its deadline.
  const clock = path.join(root, "clock");
  if (pollClock) {
    fs.writeFileSync(clock, "0\n");
    fs.writeFileSync(path.join(root, "bin", "date"), `#!/bin/sh
if [ "$*" = "+%s" ]; then cat ${JSON.stringify(clock)}; else exec /bin/date "$@"; fi
`, { mode: 0o755 });
  }
  db = createDb(":memory:");
  migrate(db, ALL_MIGRATIONS);
  const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
  const inert = async () => ({ ok: false, error: "inert fixture" });
  const { app } = createTestApp(db, {
    appDeps: {
      sessionTransport: { resolveSessions: async () => ({ ok: false, code: "not_found", error: "inert fixture" }), send: inert, capture: inert, broadcast: inert } as never,
      queueRepo: queue,
    },
  });
  const state = { failLists: 0, failListsAfter: Infinity, listCalls: 0 };
  server = await new Promise<ServerType>((resolve) => {
    const s = serve({
      fetch: (request: Request) => {
        if (new URL(request.url).pathname === "/api/queue/list") {
          state.listCalls++;
          if (pollClock) fs.writeFileSync(clock, `${state.listCalls}\n`);
          if (state.failLists > 0 || state.listCalls > state.failListsAfter) {
            if (state.failLists > 0) state.failLists--;
            return new Response(JSON.stringify({ error: "fixture: daemon busy" }), { status: 503 });
          }
        }
        return app.fetch(request);
      },
      port: 0, hostname: "127.0.0.1",
    }, () => resolve(s));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** Run the shipped loop as a background command would: its own process, this seat's identity, short timings. */
  function runLoop(max: number, seat: string | null = DESK) {
    const env: Record<string, string> = {
      PATH: `${path.join(root, "bin")}:/usr/bin:/bin`, HOME: root, OPENRIG_HOME: path.join(root, "openrig"),
      OPENRIG_URL: url, MAX: String(max), EVERY: "1",
    };
    if (seat) env.OPENRIG_SESSION_NAME = seat;
    const started = Date.now();
    const child = spawn("sh", ["-c", shippedLoop()], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let spawned = false;
    child.once("spawn", () => { spawned = true; });
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
    let resolveResult!: (value: { code: number | null; stdout: string; seconds: number }) => void;
    let rejectResult!: (reason: unknown) => void;
    const result = new Promise<{ code: number | null; stdout: string; seconds: number }>((resolve, reject) => {
      resolveResult = resolve; rejectResult = reject;
    });
    let stdout = "";
    child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
    // Node emits "close" after "error" too. A failed spawn has no pid and no process to own; a later error (for example
    // a refused signal delivery) leaves a live group, so keep the entry and let cleanup kill and wait for the real close.
    child.on("error", (error) => {
      rejectResult(error);
      if (!spawned && child.pid === undefined) loops.delete(child);
    });
    child.on("close", (code) => {
      loops.delete(child);
      resolveClosed();
      resolveResult({ code, stdout, seconds: (Date.now() - started) / 1000 });
    });
    loops.set(child, { root, closed });
    return result;
  }

  const assign = (destination: string) => queue.create({
    sourceSession: "lead@team", destinationSession: destination, body: "Summarise the failing test.", nudge: false,
  } as never);
  return { runLoop, assign, queue, state };
}

// Each short deadline includes real CLI startup; independent cases must not compete for that budget.
describe.skipIf(process.platform === "win32")("the skill's opt-in wake loop", () => {
  it("has a built CLI to run the loop with", ({ expect }) => {
    // Not a silent skip: the loop runs against this checkout's built `rig`.
    expect(fs.existsSync(CLI), `build the CLI first (npm run build): ${fileURLToPath(CLI)} is missing`).toBe(true);
  });

  it("wakes with the new owned item once it is assigned", async ({ expect, onTestFinished }) => {
    const { runLoop, assign } = await fixture(onTestFinished);
    const waiting = runLoop(30);
    const timer = setTimeout(() => { assign(DESK); }, 2_000);
    onTestFinished(() => clearTimeout(timer));
    const result = await waiting;
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^NEW WORK: .*"qitemId"/m);
    expect(result.seconds).toBeLessThan(15);
  }, 40_000);

  it("keeps waiting through failed polls and wakes when the daemon answers again", async ({ expect, onTestFinished }) => {
    const { runLoop, assign, state } = await fixture(onTestFinished);
    assign(DESK);
    state.failLists = 3;
    const result = await runLoop(30);
    expect(result.code).toBe(0);
    expect(state.listCalls).toBeGreaterThanOrEqual(4);
    expect(result.stdout).toMatch(/^NEW WORK: /m);
  }, 40_000);

  it("doesn't wake for owned work that is already claimed", async ({ expect, onTestFinished }) => {
    const { runLoop, assign, queue } = await fixture(onTestFinished);
    const item = await assign(DESK);
    queue.claim({ qitemId: item.qitemId, destinationSession: DESK } as never);
    const result = await runLoop(4);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("NEW WORK");
    expect(result.stdout).toContain("No new work before the deadline");
  }, 40_000);

  it("says it couldn't check, and exits non-zero, when every poll failed", async ({ expect, onTestFinished }) => {
    const { runLoop, assign } = await fixture(onTestFinished);
    assign(DESK);
    const result = await runLoop(3, null); // no seat identity: every `rig queue list --owned` fails
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain("NEW WORK");
    expect(result.stdout).not.toContain("No new work");
    expect(result.stdout).toContain("Couldn't check for work: every poll failed.");
  }, 40_000);

  it("reports when checking stopped working, and exits non-zero, after an early success and failures to the deadline", async ({ expect, onTestFinished }) => {
    const { runLoop, state } = await fixture(onTestFinished);
    state.failListsAfter = 1; // one empty successful poll, then the daemon stops answering
    const result = await runLoop(4);
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain("No new work");
    expect(result.stdout).toMatch(/Checking stopped working at \d{2}:\d{2}:\d{2}Z: every poll since then failed\./);
  }, 40_000);

  it("stays quiet when a failed poll is followed by a successful one", async ({ expect, onTestFinished }) => {
    const { runLoop, state } = await fixture(onTestFinished, true);
    state.failLists = 2; // two failures, then the daemon answers again (with no work)
    const result = await runLoop(3); // exactly three polls, regardless of CLI startup or runner load
    expect(state.listCalls).toBe(3);
    expect(state.failLists).toBe(0);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("No new work before the deadline");
    expect(result.stdout).not.toContain("Checking stopped working");
  }, 40_000);

  it("ignores work assigned to another seat and ends at its deadline", async ({ expect, onTestFinished }) => {
    const { runLoop, assign } = await fixture(onTestFinished);
    assign("impl@team");
    const result = await runLoop(4);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("NEW WORK");
    expect(result.stdout).toContain("No new work before the deadline");
    // `date +%s` counts whole seconds, so the deadline lands up to a second early.
    expect(result.seconds).toBeGreaterThanOrEqual(3);
    expect(result.seconds).toBeLessThan(15);
  }, 40_000);
});
