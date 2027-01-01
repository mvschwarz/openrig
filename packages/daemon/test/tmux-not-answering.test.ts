// A tmux server that stops answering. (A) A paste or key write is fenced on its own client being alive, so a write
// whose client ended at its deadline can't run when the server answers again. (C) The adapter's quick check: a call
// that ended at its deadline, or any call while the server reads not answering, asks it first; what it shows goes to
// the reachability record, which holds delivery, and the wiring's return probe keeps a server that answers nothing lost.
// Fakes only here (a recording `tmux` script, an injected exec); frozen-tmux-server-native.test.ts runs a real server.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { TmuxAdapter, type ArgvExecFn } from "../src/adapters/tmux.js";
import { execArgvCommand, setTmuxExecTimeoutMs, tmuxAnswerCheckMs, TMUX_ANSWER_CHECK_MS, TMUX_EXEC_TIMEOUT_MS } from "../src/adapters/tmux-exec.js";
import { isTmuxDeadlineError, tmuxNotAnswering } from "../src/adapters/tmux-diagnostics.js";
import { getDefaultOpenRigPath } from "../src/openrig-compat.js";
import { RigDeliveryDrainStore } from "../src/domain/rig-delivery-drain.js";
import { wireTerminalReachability } from "../src/domain/terminal-server-seats.js";
import type { TerminalServerObservation } from "../src/domain/terminal-server-reachability.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-not-answering-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); setTmuxExecTimeoutMs(); });

const fencePath = () => path.resolve(getDefaultOpenRigPath(path.join("run", "tmux-staging", "openrig-write-fence")));

/** A `tmux` on PATH that records its arguments, one call per line, and answers "ok". */
function recordingTmux(name: string): { calls: () => string[][] } {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, "calls");
  fs.writeFileSync(path.join(dir, "tmux"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\037' "$a"; done >> "${log}"\necho >> "${log}"\necho ok\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
  return { calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "").split("\n").filter(Boolean)
    .map((line) => line.split("\u001f").filter((arg, i, all) => i < all.length - 1 || arg !== "")) };
}

describe.skipIf(process.platform === "win32")("A: a paste or key write runs only while its client is alive", () => {
  it("leads paste-buffer and send-keys with a client-read load-buffer of the fence file, after the server flags", async () => {
    const tmux = recordingTmux("fenced");
    await execArgvCommand(["tmux", "-L", "seats", "paste-buffer", "-t", "%3", "-b", "openrig_b1", "-d", "-r", "-p"]);
    await execArgvCommand(["tmux", "-L", "seats", "send-keys", "-t", "%3", "Enter"]);
    const [paste, keys] = tmux.calls();
    for (const [call, write] of [[paste!, ["paste-buffer", "-t", "%3", "-b", "openrig_b1", "-d", "-r", "-p"]], [keys!, ["send-keys", "-t", "%3", "Enter"]]] as const) {
      expect(call.slice(0, 2)).toEqual(["-L", "seats"]);
      expect(call[2]).toBe("load-buffer");
      expect(call[3]).toBe("-b");
      expect(call[4]).toMatch(/^openrig_fence_\d+_[0-9a-f]{32}$/);
      expect(call.slice(5, 11)).toEqual([fencePath(), ";", "delete-buffer", "-b", call[4], ";"]);
      expect(call.slice(11)).toEqual(write);
    }
    // One buffer name per write, so two writes at once never share one.
    expect(paste![4]).not.toBe(keys![4]);
    expect(fs.statSync(fencePath()).mode & 0o777).toBe(0o600);
  });

  it("leaves every other command as it was", async () => {
    const tmux = recordingTmux("unfenced");
    await execArgvCommand(["tmux", "capture-pane", "-p", "-t", "%3"]);
    await execArgvCommand(["tmux", "load-buffer", "-b", "b", "/tmp/file"]);
    await execArgvCommand(["tmux", "display-message", "-p", "#{pid}"]);
    expect(tmux.calls()).toEqual([["capture-pane", "-p", "-t", "%3"], ["load-buffer", "-b", "b", "/tmp/file"], ["display-message", "-p", "#{pid}"]]);
  });

  it("a fence file that can't be made leaves the write unfenced, as before, and never refuses it", async () => {
    const tmux = recordingTmux("no-fence");
    fs.rmSync(fencePath(), { force: true });
    fs.mkdirSync(fencePath(), { recursive: true }); // a directory where the file should be: it can't be written
    try {
      expect(await execArgvCommand(["tmux", "send-keys", "-t", "%3", "Enter"])).toBe("ok\n");
      expect(tmux.calls()).toEqual([["send-keys", "-t", "%3", "Enter"]]);
    } finally { fs.rmSync(fencePath(), { recursive: true, force: true }); }
  });

  it("a fenced write that fails names the write it was asked for, not the fence's buffer steps, and keeps tmux's own words", async () => {
    const dir = path.join(root, "fenced-fails");
    fs.mkdirSync(dir, { recursive: true });
    const log = path.join(dir, "calls");
    fs.writeFileSync(path.join(dir, "tmux"), `#!/bin/sh\necho "$*" >> "${log}"\necho "can't find session: seat@rig" >&2\nexit 1\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
    const err = await execArgvCommand(["tmux", "-L", "seats", "send-keys", "-t", "=seat@rig:", "Enter"])
      .then(() => null, (e: Error & { execStderr?: string }) => e);
    // The write went out fenced...
    expect(fs.readFileSync(log, "utf8")).toMatch(/^-L seats load-buffer -b openrig_fence_\S+ \S+ ; delete-buffer -b openrig_fence_\S+ ; send-keys -t =seat@rig: Enter\n$/);
    // ...and its error says what was asked, as an unfenced write's and a control-mode write's do (tmux-control-native).
    expect(err?.message).toMatch(/^Command failed: \S*tmux -L seats send-keys -t =seat@rig: Enter\ncan't find session: seat@rig\n?$/);
    expect(err?.message).not.toContain("openrig_fence_");
    expect(err?.execStderr).toBe("can't find session: seat@rig\n");
  });
});

/** An error as execArgvCommand throws for a client it ended at its deadline. */
const deadline = (ms = TMUX_EXEC_TIMEOUT_MS) => Object.assign(new Error(`tmux did not answer within ${ms / 1000} s and its client was ended`),
  { killed: true, signal: "SIGKILL", tmuxDeadlineMs: ms });

/** A TmuxAdapter on an injected argv exec: `answers` decides whether the quick check (display-message) answers. */
function adapterOn(opts: { answers: () => boolean; call?: (argv: string[], options?: { signal?: AbortSignal }) => Promise<string> }) {
  const calls: string[] = [];
  const exec: ArgvExecFn = Object.assign(async (argv: string[], options?: { timeoutMs?: number; signal?: AbortSignal }) => {
    const command = argv[1]!;
    calls.push(options?.timeoutMs !== undefined ? `${command} (${options.timeoutMs} ms)` : command);
    if (command === "display-message" && options?.timeoutMs !== undefined) {
      if (!opts.answers()) throw deadline(options.timeoutMs);
      return "4242\n";
    }
    return opts.call ? opts.call(argv, options) : "";
  }, { supportsEnvironment: true as const });
  const adapter = new TmuxAdapter(async () => { throw new Error("the shell transport isn't used here"); }, undefined, exec);
  const observed: TerminalServerObservation[] = [];
  let held: { since: string; cause?: string } | null = null;
  adapter.serverObserver = (observation) => {
    observed.push(observation);
    held = observation.reachable ? null : held ?? { since: "2026-12-24T06:00:00.000Z", cause: observation.cause };
  };
  adapter.serverNotAnswering = () => held;
  return { adapter, calls, observed, hold: (since = "2026-12-24T06:00:00.000Z") => { held = { since, cause: "tmux did not answer within 5 s" }; } };
}

describe("C: the adapter's quick check", () => {
  it("the check waits 5 s, or a third of a shorter deadline a test set", () => {
    expect(TMUX_ANSWER_CHECK_MS).toBe(5_000);
    expect(tmuxAnswerCheckMs()).toBe(5_000);
    setTmuxExecTimeoutMs(1_500);
    expect(tmuxAnswerCheckMs()).toBe(500);
  });

  it("a call that ends at its deadline asks the check; no answer marks the error not answering and tells the record", async () => {
    const t = adapterOn({ answers: () => false, call: async () => { throw deadline(); } });
    const thrown = await t.adapter.probeSession("seat@rig").catch((e: unknown) => e);
    expect(isTmuxDeadlineError(thrown)).toBe(true);
    expect(tmuxNotAnswering(thrown)).toMatchObject({ cause: "tmux did not answer within 5 s" });
    expect(t.observed).toContainEqual({ reachable: false, cause: "tmux did not answer within 5 s" });
    expect(t.calls).toContain("display-message (5000 ms)");
  });

  it("while the server reads not answering and a check just got no answer, a call is refused unsent, at once", async () => {
    const ran: string[] = [];
    const t = adapterOn({ answers: () => false, call: async (argv) => { ran.push(argv[1]!); return ""; } });
    t.hold();
    expect(await t.adapter.answersWithin()).toBe("not_answering");
    const thrown = await t.adapter.probeSession("seat@rig").catch((e: unknown) => e);
    expect(tmuxNotAnswering(thrown)).toMatchObject({ since: "2026-12-24T06:00:00.000Z" });
    expect(isTmuxDeadlineError(thrown)).toBe(false);
    expect((thrown as Error).message).toMatch(/^tmux is not answering \(no answer since 2026-12-24T06:00:00.000Z: .*\); nothing was sent to it\.$/);
    expect(ran).toEqual([]);
    // Callers at the same time, and right after, stand on that one check.
    await Promise.all([t.adapter.probeSession("a@rig").catch(() => {}), t.adapter.probeSession("b@rig").catch(() => {})]);
    expect(t.calls.filter((c) => c.startsWith("display-message"))).toHaveLength(1);
    expect(await t.adapter.stillNotAnswering()).toMatchObject({ since: "2026-12-24T06:00:00.000Z" });
  });

  it("a call still waiting when a quick check gets no answer either is ended then, not at its deadline", async () => {
    setTmuxExecTimeoutMs(1_500); // the check waits 0.5 s, and starts once a call has waited that long
    let ended = false;
    const t = adapterOn({ answers: () => false, call: (_argv, options) => new Promise<string>((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => { ended = true; reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })); });
    }) });
    const started = performance.now();
    const thrown = await t.adapter.probeSession("seat@rig").catch((e: unknown) => e) as Error;
    expect(ended).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_400);
    expect(isTmuxDeadlineError(thrown)).toBe(true);
    expect(tmuxNotAnswering(thrown)).toMatchObject({ cause: "tmux did not answer within 0.5 s" });
    // A read: it may still run, harmlessly, when tmux answers.
    expect(thrown.message).toMatch(/^tmux did not answer this call, nor a quick check, so its client was ended after [\d.]+ s\. The command may still run when tmux answers again\.$/);
    expect(t.observed).toContainEqual({ reachable: false, cause: "tmux did not answer within 0.5 s" });
  });

  it("an ended paste or key write says what the fence covers and to check the box; other commands keep their full deadline", async () => {
    setTmuxExecTimeoutMs(1_500);
    const hang = (options?: { signal?: AbortSignal }) => new Promise<string>((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })));
    });
    const t = adapterOn({ answers: () => false, call: (argv, options) => argv[1] === "send-keys" ? hang(options)
      // An option answers at 800 ms, unless it is ended early first: then the cell fails.
      : argv[1] === "set-option" ? new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => resolve(""), 800);
        options?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })); });
      }) : Promise.resolve("") });
    const keys = await t.adapter.sendKeys("%1", ["Enter"]);
    expect(keys.ok).toBe(false);
    expect(keys.ok ? "" : keys.message).toContain("A paste or key write from a spawned tmux 3.1+ client is fenced, so it shouldn't run later, but it may already have reached the input box: check it (rig capture) before sending again.");
    expect(keys.ok ? "" : keys.message).not.toContain("OpenRig checks");
    // A command that isn't a read or a fenced write (a launch, a kill, an option) is never ended early: ended, it could
    // still run when tmux answers.
    await new Promise((resolve) => setTimeout(resolve, 1_100)); // past the standing check
    expect(await t.adapter.setWindowOption("@1", "@openrig-probe", "x")).toEqual({ ok: true });
  });

  // Ended at its buffer step, a text write typed nothing, so it carries the not-answering record for its caller to say
  // so. Ended at the paste, it may have reached the input box: it carries none, and stays an issued write.
  it.each(["load-buffer", "paste-buffer"])("a text write ended at %s carries the not-answering record only when nothing was typed", async (step) => {
    setTmuxExecTimeoutMs(1_500);
    const t = adapterOn({ answers: () => false, call: (argv, options) => argv[1] !== step ? Promise.resolve("")
      : new Promise<string>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })));
      }) });
    const result = await t.adapter.sendText("%1", "hello");
    if (result.ok) throw new Error("the write should have failed");
    expect(result.inputIssued).toBe(step === "paste-buffer");
    if (step === "load-buffer") expect(result.notAnswering).toEqual({ since: "2026-12-24T06:00:00.000Z", cause: "tmux did not answer within 0.5 s" });
    else expect(result.notAnswering).toBeUndefined();
  });

  // The buffer loaded, then the server read not answering and the paste itself was refused unsent: nothing was typed, so the
  // write carries the not-answering record, as one ended at its buffer step does.
  it("a text write whose paste is refused unsent after its buffer loaded carries the not-answering record", async () => {
    let check = async () => {};
    const ran: string[] = [];
    const t = adapterOn({ answers: () => false, call: async (argv) => { ran.push(argv[1]!); if (argv[1] === "load-buffer") await check(); return ""; } });
    // While the buffer loads a quick check gets no answer; once it has loaded (its own answer ended the reading), the server
    // reads not answering again before the paste.
    check = async () => { expect(await t.adapter.answersWithin()).toBe("not_answering"); };
    const result = await t.adapter.sendText("%1", "hello", () => t.hold());
    if (result.ok) throw new Error("the write should have failed");
    expect(ran).not.toContain("paste-buffer");
    expect(result.inputIssued).toBe(false);
    expect(result.notAnswering).toMatchObject({ since: "2026-12-24T06:00:00.000Z" });
  });

  // Under the typing guard, the pane check before any write (list-panes) is refused because the server reads not answering:
  // nothing was typed, so the write says so (inputIssued false) and carries the not-answering record, as a refused buffer
  // step does, instead of reading as an attempted write.
  it("a text write whose pane check is refused before any write carries the not-answering record and says nothing was typed", async () => {
    let check = async () => {};
    const ran: string[] = [];
    const t = adapterOn({ answers: () => false, call: async (argv) => { ran.push(argv[1]!); return argv[1] === "list-panes" ? "%1\t0\t/tmp\t80\t24\t1\n" : ""; } });
    t.adapter.deliveryGuard = {
      maybeTarget: () => true, ownsLifecycle: () => false, needsInputCheck: () => false, checkInput: () => {}, attachInputInspection: () => {},
      target: () => ({ nodeId: "n1", session: "seat@rig", pane: "%1" }),
      input: async (_id: string, fn: () => Promise<unknown>) => { await check(); return fn(); },
    } as never;
    // The server reads not answering, and a check just got no answer, as the guard's lease is taken.
    check = async () => { t.hold(); expect(await t.adapter.answersWithin()).toBe("not_answering"); check = async () => {}; };
    const result = await t.adapter.sendText("%1", "hello");
    if (result.ok) throw new Error("the write should have failed");
    expect(ran).not.toContain("paste-buffer");
    expect(result.inputIssued).toBe(false);
    expect(result.notAnswering).toMatchObject({ since: "2026-12-24T06:00:00.000Z" });
  });

  it("a slow call whose server answers the quick check is left to finish", async () => {
    setTmuxExecTimeoutMs(1_500);
    const t = adapterOn({ answers: () => true, call: async (argv) => {
      if (argv[1] === "has-session") await new Promise((resolve) => setTimeout(resolve, 900));
      return "";
    } });
    expect(await t.adapter.probeSession("seat@rig")).toEqual({ state: "present" });
    expect(t.calls).toContain("display-message (500 ms)");
  });

  it("with no check standing, a call runs, and its answer ends the not-answering reading", async () => {
    const ran: string[] = [];
    // The quick check would get no answer: it is the call's own answer that ends the reading.
    const t = adapterOn({ answers: () => false, call: async (argv) => { ran.push(argv[1]!); return ""; } });
    t.hold();
    expect(await t.adapter.probeSession("seat@rig")).toEqual({ state: "present" });
    expect(ran).toEqual(["has-session"]);
    expect(t.calls).toEqual(["has-session"]);
    expect(t.observed.length).toBeGreaterThan(0);
    expect(t.observed.every((o) => o.reachable)).toBe(true);
    expect(await t.adapter.stillNotAnswering()).toBeNull();
  });

  // A starved host: every tmux call answers, but slower than a check waits. Such a server is slow, not silent: its
  // calls keep getting through and nothing reads it as not answering.
  it("a server whose every call answers in 1.2-1.8x the check time keeps answering and never reads not answering", async () => {
    setTmuxExecTimeoutMs(1_500); // the check waits 0.5 s
    const delays = [600, 750, 900, 650, 850, 700, 800, 620];
    let next = 0;
    const calls: string[] = [];
    const exec: ArgvExecFn = Object.assign(async (argv: string[], options?: { timeoutMs?: number; signal?: AbortSignal }) => {
      const delay = delays[next++ % delays.length]!;
      calls.push(`${argv[1]} ${delay} ms`);
      const wait = options?.timeoutMs !== undefined ? Math.min(delay, options.timeoutMs) : delay;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, wait);
        options?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })); });
      });
      if (options?.timeoutMs !== undefined && delay > options.timeoutMs) throw deadline(options.timeoutMs);
      return "";
    }, { supportsEnvironment: true as const });
    const adapter = new TmuxAdapter(async () => { throw new Error("the shell transport isn't used here"); }, undefined, exec);
    const observed: TerminalServerObservation[] = [];
    let held: { since: string; cause?: string } | null = null;
    adapter.serverObserver = (observation) => { observed.push(observation); held = observation.reachable ? null : held ?? { since: "now", cause: observation.cause }; };
    adapter.serverNotAnswering = () => held;
    for (let i = 0; i < 5; i++) expect(await adapter.probeSession(`seat-${i}@rig`)).toEqual({ state: "present" });
    expect(await Promise.all([adapter.probeSession("a@rig"), adapter.probeSession("b@rig")])).toEqual([{ state: "present" }, { state: "present" }]);
    expect(observed.filter((o) => !o.reachable), JSON.stringify(calls)).toEqual([]);
    expect(held).toBeNull();
    expect(await adapter.stillNotAnswering()).toBeNull();
    // Its checks did run, and got no answer within their 0.5 s, while the calls they watched answered.
    expect(calls.some((c) => c.startsWith("display-message"))).toBe(true);
  }, 30_000);

  it("with no reading held, a call runs with no check at all, and the shell transport is never checked", async () => {
    const t = adapterOn({ answers: () => false, call: async () => "" });
    expect(await t.adapter.probeSession("seat@rig")).toEqual({ state: "present" });
    expect(t.calls).toEqual(["has-session"]);
    const shell = new TmuxAdapter(async () => "");
    shell.serverNotAnswering = () => ({ since: "2026-12-24T06:00:00.000Z", cause: "tmux did not answer within 5 s" });
    expect(await shell.answersWithin()).toBe("unknown");
    expect(await shell.probeSession("seat@rig")).toEqual({ state: "present" });
  });
});

describe("C: the reachability wiring keeps a server that answers nothing lost", () => {
  it("holds delivery to its seats while the return probe gets no answer, and ends the hold when it answers", async () => {
    {
      const db = new Database(":memory:");
      migrate(db, ALL_MIGRATIONS);
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig','rig')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n1','rig','worker','claude-code','/tmp')").run();
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('s1','n1','worker@rig','running','2026-01-01 00:00:00')").run();
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b1','n1','tmux','worker@rig','%1')").run();
      setTmuxExecTimeoutMs(300); // the check waits 0.1 s
      let answers = false;
      // A stopped server: a call hangs until its client is ended; once it answers, calls answer at once.
      const t = adapterOn({ answers: () => answers, call: (_argv, options) => answers ? Promise.resolve("")
        : new Promise<string>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })));
        }) });
      const drains = new RigDeliveryDrainStore(db);
      const reach = wireTerminalReachability({ db, adapter: t.adapter, drains, socket: "/tmp/seats.sock", emit: () => {},
        drainPendingWakeIntents: async () => ({}), retryPromptWakes: () => {}, probeIntervalMs: 50, probeMaxIntervalMs: 200 });
      try {
        // A call that ended at its deadline, then a check with no answer.
        t.adapter.serverObserver!({ reachable: false, cause: "tmux did not answer within 5 s" });
        expect(reach.unreachable("/tmp/seats.sock")).toMatchObject({ cause: "tmux did not answer within 5 s" });
        expect(drains.heldByTerminalServer("worker@rig")).toBe(true);
        // The return probes get no answer: the loss and the hold stay (an unreadable probe would have ended them).
        await expect.poll(() => t.calls.filter((c) => c.startsWith("display-message")).length, { timeout: 5_000 }).toBeGreaterThan(1);
        expect(reach.unreachable("/tmp/seats.sock")).not.toBeNull();
        expect(reach.snapshot().servers[0]?.state).toBe("unreachable");
        expect(drains.heldByTerminalServer("worker@rig")).toBe(true);
        answers = true;
        await expect.poll(() => reach.unreachable("/tmp/seats.sock"), { timeout: 5_000 }).toBeNull();
        expect(drains.heldByTerminalServer("worker@rig")).toBe(false);
      } finally { reach.stop(); db.close(); }
    }
  });
});
