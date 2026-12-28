import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { TmuxAdapter, type ArgvExecFn } from "../src/adapters/tmux.js";
import { execArgvCommand, execTmuxCommand, setTmuxExecTimeoutMs } from "../src/adapters/tmux-exec.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport, type SendResult } from "../src/domain/session-transport.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import { RigDeliveryDrainStore } from "../src/domain/rig-delivery-drain.js";
import { wireTerminalReachability } from "../src/domain/terminal-server-seats.js";
import type { TerminalServerReachability } from "../src/domain/terminal-server-reachability.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

// A seat's tmux server that stops answering (a runaway job; `kill -STOP` stands in for it), driven through OpenRig's own
// exec, adapter, reachability wiring, transport and reconciler against a private server (`tmux -L frozen-vt-*`, killed
// at the end). The tmux deadline is 1.5 s here instead of 30 s; the CLI's 60 s request timeout is scaled the same way
// (3 s), and so is the adapter's quick check (5 s, here 0.5 s).
// The reader in the pane stands in for an agent's input box: raw tty, bracketed paste on, and every submission (a CR
// outside a bracketed paste) logged with the text it submitted.

let nativeAvailable = process.platform !== "win32";
let tmuxVersion = "";
for (const tool of ["tmux", "python3"]) {
  try {
    const out = execFileSync(tool, [tool === "tmux" ? "-V" : "--version"], { timeout: 2000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (tool === "tmux") tmuxVersion = out.trim();
  } catch { nativeAvailable = false; }
}
/** The write fence needs tmux 3.1 or later, where a command's own client reads load-buffer's file (fencedWrite in
 *  tmux-exec.ts). Before 3.1 the server reads it, so the fence is a no-op and a write whose client was ended can still
 *  run when the server resumes, by design. A version it can't read counts as before 3.1. */
function fenceSupported(version: string): boolean {
  const release = /^tmux (?:next-)?(\d+)\.(\d+)/.exec(version);
  return release !== null && (Number(release[1]) > 3 || (Number(release[1]) === 3 && Number(release[2]) >= 1));
}
const fenced = fenceSupported(tmuxVersion);

const DEADLINE_MS = 1_500;
const CLI_GIVES_UP_MS = 2 * DEADLINE_MS;
const READER = `import os, sys, tty
log = open(sys.argv[1], "a", buffering=1)
fd = sys.stdin.fileno(); tty.setraw(fd)
os.write(1, b"\\x1b[?2004hREADER READY\\r\\n"); log.write("START\\n")
START, END = b"\\x1b[200~", b"\\x1b[201~"
pending = b""; box = b""; in_paste = False
while True:
    data = os.read(fd, 65536)
    if not data: break
    log.write("READ " + repr(data) + "\\n"); pending += data
    while pending:
        if in_paste:
            i = pending.find(END)
            if i < 0: box += pending; pending = b""; break
            box += pending[:i]; pending = pending[i + len(END):]; in_paste = False; continue
        if pending.startswith(START): pending = pending[len(START):]; in_paste = True; continue
        c, pending = pending[:1], pending[1:]
        if c == b"\\r": log.write("SUBMIT " + box.decode(errors="replace") + "\\n"); box = b""
        else: box += c
`;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 10_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (check()) return true;
  return check();
}

interface Seat {
  db: Database.Database; server: string; serverPid: number; pane: string; log: string; rigId: string; nodeId: string;
  reach: TerminalServerReachability;
  transport: SessionTransport; adapter: TmuxAdapter;
  /** Each tmux command OpenRig ran, in order, with SIGSTOP/SIGCONT where the test froze or resumed the server. */
  ran: string[];
  /** Stop the server just before OpenRig's next client of this tmux command connects (the freeze lands there). */
  stopBefore: (command: string) => void;
  /** Make every tmux call take this long before the server answers it (a starved host); null for a server at speed. A
   *  call with its own shorter deadline (the adapter's quick check) gets no answer when the delay is longer. */
  slowBy: (delayMs: (() => number) | null) => void;
  submissions: () => string[];
  reads: () => string[];
}

const roots: string[] = [];
const servers: Array<{ name: string; pid: number }> = [];
const trackers: TerminalServerReachability[] = [];
const sessionName = "dev-impl@frozen";

function seat(n: number): Seat {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-frozen-tmux-"));
  roots.push(root);
  const reader = path.join(root, "reader.py"), log = path.join(root, "input.log");
  fs.writeFileSync(reader, READER);
  const server = `frozen-vt-${process.pid}-${n}`;
  const tmux = (...args: string[]) => execFileSync("tmux", ["-L", server, "-f", "/dev/null", ...args], { encoding: "utf8" }).trim();
  tmux("new-session", "-d", "-s", sessionName, "-x", "160", "-y", "40", `python3 ${reader} ${log}`);
  const serverPid = Number(tmux("display-message", "-p", "#{pid}"));
  servers.push({ name: server, pid: serverPid });
  const pane = tmux("display-message", "-p", "-t", sessionName, "#{pane_id}");

  const db = cloneAllMigrationsTestDb();
  const repo = new RigRepository(db);
  const registry = new SessionRegistry(db);
  const rig = repo.createRig("frozen");
  const nodeId = repo.addNode(rig.id, "dev.impl", { runtime: "claude-code" }).id;
  const session = registry.registerSession(nodeId, sessionName);
  registry.updateStatus(session.id, "running");
  registry.updateBinding(nodeId, { tmuxSession: sessionName, tmuxPane: pane });

  const ran: string[] = [];
  let stopAt: string | null = null;
  let slow: (() => number) | null = null;
  const exec: ArgvExecFn = Object.assign(async (argv: string[], options?: Parameters<ArgvExecFn>[1]) => {
    const command = argv[3] ?? argv[0]!; // tmux -L <server> <command> ...
    if (stopAt === command) { stopAt = null; process.kill(serverPid, "SIGSTOP"); ran.push("SIGSTOP"); }
    const index = ran.push(command) - 1;
    try {
      if (slow) {
        const delay = slow();
        const wait = options?.timeoutMs !== undefined ? Math.min(delay, options.timeoutMs) : delay;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, wait);
          options?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })); });
        });
        // As a client the server didn't answer in time: ended at its deadline, its command never sent.
        if (options?.timeoutMs !== undefined && delay > options.timeoutMs) {
          throw Object.assign(new Error(`tmux did not answer within ${options.timeoutMs / 1000} s and its client was ended`),
            { killed: true, signal: "SIGKILL", tmuxDeadlineMs: options.timeoutMs });
        }
      }
      return await execArgvCommand(argv, options);
    }
    catch (error) {
      ran[index] = `${command} (${(error as { killed?: boolean }).killed ? "killed at the deadline" : "failed"})`;
      throw error;
    }
  }, { supportsEnvironment: true as const });
  const adapter = new TmuxAdapter(execTmuxCommand, undefined, exec, ["-L", server]);
  adapter.deliveryGuard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
  // The daemon's own reachability wiring (startup.ts), so the adapter's quick checks reach the record that holds delivery.
  const reach = wireTerminalReachability({ db, adapter, drains: new RigDeliveryDrainStore(db), socket: server, emit: () => {},
    drainPendingWakeIntents: async () => ({}), retryPromptWakes: () => {} });
  trackers.push(reach);
  const transport = new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: adapter });
  const lines = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n") : [];
  return {
    db, server, serverPid, pane, log, rigId: rig.id, nodeId, reach, transport, adapter, ran,
    stopBefore: command => { stopAt = command; },
    slowBy: delayMs => { slow = delayMs; },
    submissions: () => lines().filter(line => line.startsWith("SUBMIT ")).map(line => line.slice("SUBMIT ".length)),
    reads: () => lines().filter(line => line.startsWith("READ ")).map(line => line.slice("READ ".length)),
  };
}

function resume(s: Seat): void { process.kill(s.serverPid, "SIGCONT"); s.ran.push("SIGCONT"); }
const shown = (r: SendResult) => ({ ok: r.ok, sent: r.sent, inputPhase: r.inputPhase, reason: r.reason, outcome: r.outcome,
  error: r.error?.split("\n")[0], warning: r.warning });

describe.skipIf(!nativeAvailable)("a seat whose tmux server stops answering", () => {
  beforeAll(() => {
    vi.stubEnv("TMUX", undefined); setTmuxExecTimeoutMs(DEADLINE_MS);
    console.log(`[frozen-tmux] ${tmuxVersion}: the write fence is ${fenced ? "supported" : "a no-op"}`);
  });
  afterEach(() => {
    for (const reach of trackers.splice(0)) reach.stop();
    for (const { name, pid } of servers.splice(0)) {
      try { process.kill(pid, "SIGCONT"); } catch { /* gone */ }
      try { execFileSync("tmux", ["-L", name, "kill-server"], { stdio: "ignore", timeout: 5000 }); } catch { /* gone */ }
    }
  });
  afterAll(() => {
    setTmuxExecTimeoutMs(); vi.unstubAllEnvs();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  // Symptom 2. The server stops after OpenRig's load-buffer and before its paste-buffer: the paste client is killed at
  // the deadline, so the send reports a failed or unconfirmed paste and sends no Enter. Unfenced, tmux runs the killed
  // client's paste when it resumes, and the next ask's paste joins it in the input box; one Enter submits both.
  it("each ask is submitted on its own, or its send says it was not delivered", async () => {
    const s = seat(1);
    expect(await until(() => fs.existsSync(s.log) && fs.readFileSync(s.log, "utf8").includes("START"))).toBe(true);
    const ask1 = "check 1: reply pong1v4", ask2 = "check 2: reply pong2v4";
    s.stopBefore("paste-buffer");
    const first = await s.transport.send(sessionName, ask1);
    resume(s); // the freeze ends
    await until(() => s.reads().some(read => read.includes("pong1v4")), 3_000);
    const second = await s.transport.send(sessionName, ask2);
    await until(() => s.submissions().length > 0, 5_000);
    await sleep(300);
    const evidence = { first: shown(first), second: shown(second), ran: s.ran, reads: s.reads(), submissions: s.submissions() };
    console.log(`[frozen-tmux] symptom 2 evidence: ${JSON.stringify(evidence, null, 2)}`);

    const glued = s.submissions().filter(text => text.includes("pong1v4") && text.includes("pong2v4"));
    if (!fenced) {
      // Unfenced (tmux before 3.1), the killed paste can still run when the server resumes, and ask 2 can join it. Then
      // the second send has to say so.
      if (glued.length > 0) expect(second.warning ?? "", "ask 2 joined ask 1 without a word").toContain("may have joined");
      return;
    }
    expect(glued, "two asks in one submission").toEqual([]);
    // Ask 1 is either submitted on its own, or its send never claimed it was delivered (and it doesn't land later).
    expect(s.submissions().includes(ask1) || (first.ok === false && !s.reads().some(read => read.includes("pong1v4"))),
      "ask 1 neither arrived on its own nor stayed undelivered as its send said").toBe(true);
    expect(s.submissions()).toContain(ask2);
  }, 30_000);

  // Symptom 1. The server stops while an ask is on its way (its session probe answered). Each read after that waits out
  // the deadline, and the caller (the CLI, whose request times out at 60 s and then prints "Delivery UNCONFIRMED — the
  // daemon may have received and delivered the message") goes away first. The transport then drops the ask before its
  // paste, and nothing records that it was not delivered. The rule: the ask is delivered later, or the caller, while
  // it still waits, is told it was not delivered.
  it("an ask on its way when tmux stops answering is delivered later, or its caller is told in time that it wasn't", async () => {
    const s = seat(2);
    expect(await until(() => fs.existsSync(s.log) && fs.readFileSync(s.log, "utf8").includes("START"))).toBe(true);
    const ask = "check 3: reply pong3v4";
    const caller = new AbortController();
    const gaveUp = setTimeout(() => caller.abort(), CLI_GIVES_UP_MS);
    s.stopBefore("capture-pane"); // the first read after the session probe
    const result = await s.transport.send(sessionName, ask, { signal: caller.signal, actorSession: "asker@frozen" });
    const answeredInTime = !caller.signal.aborted;
    clearTimeout(gaveUp);
    resume(s);
    await sleep(1_500);
    const recorded = s.db.prepare("SELECT outbox_id, delivery_state FROM outbox_entries WHERE body LIKE ?").all("%pong3v4%") as
      Array<{ outbox_id: string; delivery_state: string }>;
    const evidence = { result: shown(result), answeredInTime, ran: s.ran, reads: s.reads(), submissions: s.submissions(), outbox: recorded };
    console.log(`[frozen-tmux] symptom 1 evidence: ${JSON.stringify(evidence, null, 2)}`);

    const deliveredLater = s.submissions().some(text => text.includes("pong3v4"));
    const toldNotDelivered = answeredInTime && result.ok === false && result.sent === false && result.inputPhase === "not_reached"
      && result.reason !== "caller_cancelled";
    expect(deliveredLater || toldNotDelivered, "the ask was dropped and its caller wasn't told").toBe(true);
  }, 60_000);

  // (A) at the exec itself: a key write whose client was killed while the server was stopped. Unfenced, it lands the
  // moment the server resumes; fenced, it never does. The same write to a server that answers lands as always.
  it("a key write whose client tmux didn't answer in time never lands later; one to a live server lands", async () => {
    const s = seat(6);
    expect(await until(() => fs.existsSync(s.log) && fs.readFileSync(s.log, "utf8").includes("START"))).toBe(true);
    process.kill(s.serverPid, "SIGSTOP"); s.ran.push("SIGSTOP");
    const late = await execArgvCommand(["tmux", "-L", s.server, "send-keys", "-t", s.pane, "-l", "LATE-KEYS"]).then(() => "ran", (e: unknown) => e);
    resume(s);
    await sleep(1_000);
    await execArgvCommand(["tmux", "-L", s.server, "send-keys", "-t", s.pane, "-l", "LIVE-KEYS"]);
    await execArgvCommand(["tmux", "-L", s.server, "send-keys", "-t", s.pane, "Enter"]);
    await until(() => s.submissions().length > 0, 5_000);
    console.log(`[frozen-tmux] exec fence evidence: ${JSON.stringify({ late: late === "ran" ? "ran" : (late as Error).message.split("\n")[0], reads: s.reads(), submissions: s.submissions() }, null, 2)}`);
    expect(late).not.toBe("ran");
    // Unfenced (tmux before 3.1), the ended write can still land on resume, ahead of the live one: only the live write is
    // checked there.
    if (fenced) expect(s.submissions()).toEqual(["LIVE-KEYS"]);
    else expect(s.submissions().at(-1) ?? "", "the live write").toMatch(/LIVE-KEYS$/);
  }, 30_000);

  // A starved host: every tmux call answers, but in 1.2-1.8x the time a quick check waits. The server is slow, not
  // silent, so asks keep arriving, each on its own, and it never reads not answering.
  it("a server that answers every call slower than a quick check waits keeps its asks delivered, and doesn't read not answering", async () => {
    const s = seat(7);
    expect(await until(() => fs.existsSync(s.log) && fs.readFileSync(s.log, "utf8").includes("START"))).toBe(true);
    const delays = [600, 750, 900, 650, 850, 700, 800, 620];
    let next = 0;
    s.slowBy(() => delays[next++ % delays.length]!);
    const ask1 = "check 13: reply pong13v4", ask2 = "check 14: reply pong14v4";
    const first = await s.transport.send(sessionName, ask1);
    const second = await s.transport.send(sessionName, ask2);
    s.slowBy(null);
    await until(() => s.submissions().length >= 2, 5_000);
    const evidence = { first: shown(first), second: shown(second), held: s.reach.unreachable(s.server), submissions: s.submissions() };
    console.log(`[frozen-tmux] slow server evidence: ${JSON.stringify(evidence, null, 2)}`);
    expect(first.ok, JSON.stringify(evidence)).toBe(true);
    expect(second.ok, JSON.stringify(evidence)).toBe(true);
    expect(s.submissions()).toEqual([ask1, ask2]);
    expect(s.reach.unreachable(s.server)).toBeNull();
  }, 90_000);

  // Control: the suggested repro exactly (the server stopped before any ask starts, asks spaced, then resumed). Each send's
  // first call is its session probe, which times out, so each says no text was sent; nothing is applied on resume.
  it("control: asks sent while the server is already stopped each say no text was sent, and none lands later", async () => {
    const s = seat(4);
    expect(await until(() => fs.existsSync(s.log) && fs.readFileSync(s.log, "utf8").includes("START"))).toBe(true);
    process.kill(s.serverPid, "SIGSTOP"); s.ran.push("SIGSTOP");
    const results: SendResult[] = [];
    for (const n of [5, 6, 7]) { results.push(await s.transport.send(sessionName, `check ${n}: reply pong${n}v4`)); await sleep(300); }
    resume(s);
    await sleep(1_000);
    const after = await s.transport.send(sessionName, "check 8: reply pong8v4");
    await until(() => s.submissions().length > 0, 5_000);
    await sleep(300);
    const evidence = { during: results.map(shown), after: shown(after), ran: s.ran, reads: s.reads(), submissions: s.submissions() };
    console.log(`[frozen-tmux] control evidence: ${JSON.stringify(evidence, null, 2)}`);
    for (const r of results) expect(r).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "tmux_unavailable" });
    expect(s.submissions()).toEqual(["check 8: reply pong8v4"]);
  }, 30_000);

  // Exploration, not a pass/fail cell: a server that answers rarely (stopped 2.5 s, running 0.4 s, over and over) rather
  // than one stopped outright, with four asks sent one after another. Prints what each send said and what was submitted.
  it.skipIf(!process.env.FROZEN_TMUX_EXPLORE)("exploration: a server that answers rarely", async () => {
    const s = seat(5);
    expect(await until(() => fs.existsSync(s.log) && fs.readFileSync(s.log, "utf8").includes("START"))).toBe(true);
    let cycling = true;
    const cycle = (async () => {
      while (cycling) {
        process.kill(s.serverPid, "SIGSTOP"); s.ran.push("SIGSTOP"); await sleep(2_500);
        process.kill(s.serverPid, "SIGCONT"); s.ran.push("SIGCONT"); await sleep(400);
      }
    })();
    const results: Array<{ ask: string; at: number; result: ReturnType<typeof shown> }> = [];
    const started = Date.now();
    for (const n of [11, 12, 13, 14]) {
      const ask = `check ${n}: reply pong${n}v4`;
      s.ran.push(`-- send ${n}`);
      results.push({ ask, at: Date.now() - started, result: shown(await s.transport.send(sessionName, ask)) });
    }
    cycling = false; await cycle; process.kill(s.serverPid, "SIGCONT");
    await sleep(1_500);
    console.log(`[frozen-tmux] exploration evidence: ${JSON.stringify({ results, ran: s.ran, reads: s.reads(), submissions: s.submissions() }, null, 2)}`);
  }, 240_000);

  // Symptom 3. With the server stopped, the reconciler's reads time out; it records tmux_unavailable, which the inventory
  // and the rig rollup count as running.
  it("a seat whose terminal doesn't answer doesn't read running", async () => {
    const s = seat(3);
    expect(await until(() => fs.existsSync(s.log) && fs.readFileSync(s.log, "utf8").includes("START"))).toBe(true);
    process.kill(s.serverPid, "SIGSTOP"); s.ran.push("SIGSTOP");
    await new SeatIdentityReconciler({ db: s.db, tmux: s.adapter }).reconcileAll();
    const verdict = new SeatIdentityStore(s.db).getForNode(s.nodeId);
    const [node] = getNodeInventory(s.db, s.rigId);
    const [rig] = new PsProjectionService({ db: s.db }).getEntries();
    resume(s);
    const evidence = { ran: s.ran, verdict: { verdict: verdict?.verdict, reason: verdict?.reason },
      node: { sessionStatus: node?.sessionStatus, lifecycleState: node?.lifecycleState }, rig: { status: rig?.status, lifecycleState: rig?.lifecycleState } };
    console.log(`[frozen-tmux] symptom 3 evidence: ${JSON.stringify(evidence, null, 2)}`);

    expect(verdict?.verdict).toBe("tmux_unavailable");
    expect(node?.lifecycleState, "the seat's lifecycle").not.toBe("running");
    expect(rig?.status, "rig ps status").not.toBe("running");
    expect({ node: node?.lifecycleState, rig: rig?.status, rigLifecycle: rig?.lifecycleState })
      .toEqual({ node: "not_answering", rig: "not_answering", rigLifecycle: "not_answering" });
  }, 30_000);
});
