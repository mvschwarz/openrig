// #5224: the Pi runner's stop sequence, run in process with a fake child, pane and signal source.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRunnerInput, installPiStop, PI_STOP_WAIT_MS, RunnerCore, writePiRunnerFinalSidecar, writePiRunnerSidecar,
  type RunnerIo,
} from "../src/adapters/pi-runner.js";
import type { PiRunnerState } from "../src/adapters/pi-runner-protocol.js";

function fakeTty() {
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: (_raw: boolean) => input });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  output.resume();
  return { input, output };
}

function harness(write?: (state: PiRunnerState) => void) {
  const sidecars: PiRunnerState[] = [];
  const rpc: Record<string, unknown>[] = [];
  const io: RunnerIo = {
    sendRpc: (cmd) => rpc.push(cmd), mirrorLine: () => {}, mirrorAppend: () => {}, postActivity: () => {},
    writeSidecar: (state) => sidecars.push(state), now: () => "2026-12-30T00:00:00Z",
  };
  const core = new RunnerCore(io, { sessionName: "s@r", launchId: "launch-1", generation: "gen-1" });
  const { input, output } = fakeTty();
  const signals = new EventEmitter();
  const stdout = new EventEmitter();
  let stdinEnded = 0;
  const child = Object.assign(new EventEmitter(), { stdin: { end: () => { stdinEnded += 1; } }, stdout });
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const ends: Array<{ code: number; now: boolean }> = [];
  let stops = 0;
  installPiStop({
    core, input, output, child, signals,
    clock: {
      setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
      clearTimeout: (t) => { (t as { cleared: boolean }).cleared = true; },
    },
    write: write ?? ((state) => sidecars.push(state)),
    onStop: () => { stops += 1; },
    end: (code, now) => ends.push({ code, now }),
  });
  return {
    io, core, input, output, signals, child, stdout, sidecars, rpc, ends,
    stdinEnded: () => stdinEnded,
    stops: () => stops,
    signal: (name: string) => signals.emit(name, name),
    piExits: (code: number | null) => child.emit("exit", code),
    closes: () => stdout.emit("close"),
    timeOut: () => timers.filter((t) => !t.cleared).forEach((t) => t.fn()),
    waits: () => timers.map((t) => t.ms),
    finals: () => sidecars.filter((s) => s.final),
    pending: () => timers.filter((t) => !t.cleared).length,
  };
}

describe("installPiStop", () => {
  it.each(["SIGTERM", "SIGHUP"])("on %s ends Pi's input and writes final only after the exit and the close", (name) => {
    const h = harness();
    h.signal(name);
    expect(h.stdinEnded()).toBe(1);
    expect(h.stops()).toBe(1);
    expect(h.waits()).toEqual([PI_STOP_WAIT_MS]);
    h.piExits(143);
    expect(h.finals()).toEqual([]);
    h.closes();
    expect(h.finals()).toHaveLength(1);
    expect(h.sidecars.at(-1)).toMatchObject({
      ready: false, launchId: "launch-1", exited: { code: 143 },
      final: { launchId: "launch-1", generation: "gen-1", outcome: "unused", signal: name },
    });
    expect(h.ends).toEqual([{ code: 0, now: false }]);
  });

  it("leaves no wait running after a clean stop, and a later SIGTERM ends at once", () => {
    const h = harness();
    h.signal("SIGTERM");
    h.piExits(143);
    h.closes();
    expect(h.pending()).toBe(0);
    h.signal("SIGTERM");
    expect(h.ends).toEqual([{ code: 0, now: false }, { code: 0, now: true }]);
  });

  it.each(["SIGTERM", "SIGINT"])("after the record is written, a %s ends at once and keeps it", (second) => {
    const h = harness();
    h.signal("SIGTERM");
    h.piExits(143);
    h.closes();
    h.signal(second);
    expect(h.ends).toEqual([{ code: 0, now: false }, { code: 0, now: true }]);
    expect(h.sidecars).toHaveLength(1);
    expect(h.sidecars[0]!.final).toBeDefined();
  });

  it("ends a SIGINT after Pi's own exit with Pi's code", () => {
    const h = harness();
    h.piExits(3);
    h.closes();
    h.signal("SIGINT");
    expect(h.ends).toEqual([{ code: 3, now: false }, { code: 3, now: true }]);
  });

  it("ignores hangups and the end of pane input once the record is written", () => {
    const h = harness();
    h.signal("SIGTERM");
    h.piExits(143);
    h.closes();
    h.signal("SIGHUP");
    h.input.emit("end");
    h.input.emit("error", new Error("read EIO"));
    expect(h.ends).toEqual([{ code: 0, now: false }]);
    expect(h.sidecars).toHaveLength(1);
  });

  it("ends at once on a second SIGTERM after the wait ran out", () => {
    const h = harness();
    h.signal("SIGTERM");
    h.piExits(143);
    h.timeOut();
    h.signal("SIGTERM");
    expect(h.ends).toEqual([{ code: 0, now: false }, { code: 0, now: true }]);
    expect(h.finals()).toEqual([]);
  });

  it("counts the stop as begun while Pi's own exit is handled", () => {
    const h = harness();
    const handle = h.core.handlePiExit.bind(h.core);
    let stopping: boolean | undefined;
    h.core.handlePiExit = (code, options) => { stopping = h.core.isStopping; handle(code, options); };
    h.piExits(0);
    expect(stopping).toBe(true);
  });

  it.each([["end", "pane-input-end"], ["error", "pane-input-error"]])("stops on the pane input's %s alone", (event, cause) => {
    const h = harness();
    h.input.emit(event, new Error("read EIO"));
    expect(h.stdinEnded()).toBe(1);
    h.piExits(129);
    h.closes();
    expect(h.sidecars.at(-1)!.final).toMatchObject({ signal: cause });
  });

  it("sends nothing held once a signal has begun the stop", () => {
    const h = harness();
    h.io.postRunner = async () => true;
    h.core.start();
    h.core.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state", success: true, data: { sessionId: "s" } }));
    h.core.handleUserBlock("first");
    h.core.handleUserBlock("/followup held");
    const sent = h.rpc.length;
    h.signal("SIGTERM");
    h.core.handlePiLine(JSON.stringify({ type: "response", id: h.rpc.at(-1)!.id, success: false, error: "no" }));
    expect(h.rpc).toHaveLength(sent);
  });

  it("ends a repeated signal's stop with no wait left running", () => {
    const h = harness();
    h.signal("SIGTERM");
    h.signal("SIGINT");
    expect(h.pending()).toBe(0);
  });

  it("records a spawn failure other than a missing program as exit 1", () => {
    const h = harness();
    h.child.emit("error", Object.assign(new Error("denied"), { code: "EACCES" }));
    expect(h.sidecars.at(-1)).toMatchObject({ exited: { code: 1 } });
    expect(h.ends).toEqual([{ code: 1, now: false }]);
  });

  it("writes exit and final as one write when Pi exits by itself, and keeps it through a later SIGTERM", () => {
    const h = harness();
    h.piExits(3);
    expect(h.sidecars).toEqual([]);
    h.closes();
    expect(h.sidecars).toHaveLength(1);
    expect(h.sidecars[0]).toMatchObject({ exited: { code: 3 }, final: { signal: null } });
    h.signal("SIGTERM");
    expect(h.sidecars).toHaveLength(1);
    expect(h.ends).toEqual([{ code: 3, now: false }]);
  });

  it("waits for the exit when the output closes first", () => {
    const h = harness();
    h.signal("SIGHUP");
    h.closes();
    expect(h.finals()).toEqual([]);
    h.piExits(129);
    expect(h.finals()).toHaveLength(1);
  });

  it("treats the end of pane input, a pane error and hangups as one stop", () => {
    const h = harness();
    h.input.emit("end");
    h.input.emit("error", Object.assign(new Error("read EIO"), { code: "EIO" }));
    h.signal("SIGHUP");
    h.signal("SIGHUP");
    h.signal("SIGTERM");
    h.output.emit("error", new Error("write EIO"));
    expect(h.ends).toEqual([]);
    expect(h.stops()).toBe(1);
    h.piExits(129);
    h.closes();
    expect(h.finals()).toHaveLength(1);
    expect(h.ends).toEqual([{ code: 0, now: false }]);
  });

  it.each([["SIGTERM", "SIGTERM"], ["SIGTERM", "SIGINT"], ["SIGHUP", "SIGINT"]])("after %s, a %s ends at once with no final", (first, second) => {
    const h = harness();
    h.signal(first);
    h.signal(second);
    expect(h.ends).toEqual([{ code: 1, now: true }]);
    h.piExits(143);
    h.closes();
    expect(h.finals()).toEqual([]);
  });

  it("leaves SIGINT alone until a stop has begun", () => {
    const h = harness();
    expect(h.signals.listenerCount("SIGINT")).toBe(0);
  });

  it("writes exited without final when Pi is gone and its output is still open at the end of the wait", () => {
    const h = harness();
    h.piExits(0);
    h.timeOut();
    expect(h.sidecars.at(-1)).toMatchObject({ exited: { code: 0 } });
    expect(h.finals()).toEqual([]);
    h.closes();
    expect(h.finals()).toEqual([]);
  });

  it("writes nothing when Pi never exits", () => {
    const h = harness();
    h.signal("SIGTERM");
    h.timeOut();
    expect(h.sidecars).toEqual([]);
    expect(h.ends).toEqual([{ code: 0, now: false }]);
  });

  it("records a seat stopped before its identity prompt as unused", () => {
    const h = harness();
    h.core.start();
    h.core.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state", success: true, data: { sessionId: "s" } }));
    h.signal("SIGTERM");
    h.piExits(143);
    h.closes();
    expect(h.sidecars.at(-1)!.final).toMatchObject({ outcome: "unused" });
    expect(h.rpc.filter((c) => c.type === "prompt")).toEqual([]);
  });

  it("loses final to any ordinary write that follows it", () => {
    const h = harness();
    h.core.start();
    h.signal("SIGTERM");
    h.piExits(143);
    h.closes();
    expect(h.sidecars.at(-1)!.final).toBeDefined();
    h.core.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state", success: true, data: { sessionId: "s" } }));
    expect(h.sidecars.at(-1)!.final).toBeUndefined();
  });

  it("sends every input to Pi before a stop whose final write fails", () => {
    const h = harness(() => { throw new Error("ENOSPC"); });
    h.core.start();
    h.core.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state", success: true, data: { sessionId: "s" } }));
    h.core.handleUserBlock("first");
    h.core.handleUserBlock("/followup second");
    h.signal("SIGTERM");
    h.piExits(143);
    h.closes();
    expect(h.rpc.map((c) => c.message).filter(Boolean)).toEqual(["first", "second"]);
    expect(h.finals()).toEqual([]);
  });

  it("still ends when the final write throws", () => {
    const h = harness(() => { throw new Error("ENOSPC"); });
    h.signal("SIGTERM");
    h.piExits(143);
    expect(() => h.closes()).not.toThrow();
    expect(h.ends).toEqual([{ code: 0, now: false }]);
  });

  it("records a spawn failure's exit without final", () => {
    const h = harness();
    h.child.emit("error", Object.assign(new Error("nope"), { code: "ENOENT" }));
    expect(h.sidecars.at(-1)).toMatchObject({ exited: { code: 127 } });
    expect(h.finals()).toEqual([]);
    expect(h.ends).toEqual([{ code: 127, now: false }]);
  });

  it("does not stop on Ctrl-D typed on an empty raw-mode line", async () => {
    const h = harness();
    const editor = createRunnerInput(h.input as never, h.output as never, () => {});
    h.input.write("\u0004");
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.stops()).toBe(0);
    expect(h.stdinEnded()).toBe(0);
    expect(h.sidecars).toEqual([]);
    editor.close();
  });
});

describe("the pane editor's close", () => {
  it("does not throw when the pty is gone", () => {
    const { input, output } = fakeTty();
    const editor = createRunnerInput(input as never, output as never, () => {});
    input.setRawMode = () => { throw Object.assign(new Error("setRawMode EIO"), { code: "EIO" }); };
    expect(() => editor.close()).not.toThrow();
  });
});

describe("the pane editor's close, on a live pty", () => {
  it("pauses the input and turns bracketed paste off", () => {
    const { input, output } = fakeTty();
    let written = "";
    output.on("data", (chunk) => { written += chunk; });
    const editor = createRunnerInput(input as never, output as never, () => {});
    input.resume();
    written = "";
    editor.close();
    expect(input.isPaused()).toBe(true);
    expect(written).toContain("\u001b[?2004l");
  });

  it("passes on a failure that isn't the gone pty", () => {
    const { input, output } = fakeTty();
    const editor = createRunnerInput(input as never, output as never, () => {});
    input.setRawMode = () => { throw Object.assign(new Error("setRawMode ENOTTY"), { code: "ENOTTY" }); };
    expect(() => editor.close()).toThrow("ENOTTY");
  });
});

const pending = (launchId: string) => JSON.stringify({ ready: false, launchId, updatedAt: "s" });
const LAST: PiRunnerState = { ready: false, launchId: "launch-1", updatedAt: "t" };

describe("writePiRunnerFinalSidecar", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

  it("syncs the temporary file before the rename and the folder after it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-final-"));
    dirs.push(dir);
    const target = path.join(dir, "runner-state.json");
    fs.writeFileSync(target, pending("launch-1"));
    const steps: string[] = [];
    writePiRunnerFinalSidecar(target, LAST, {
      ...fs,
      fsyncSync: (fd) => { steps.push(fs.fstatSync(fd).isDirectory() ? "sync folder" : "sync file"); fs.fsyncSync(fd); },
      renameSync: (from, to) => { steps.push("rename"); fs.renameSync(from, to); },
    });
    // Windows can't open a folder, so the code syncs none there.
    expect(steps).toEqual(["sync file", "rename", ...(process.platform === "win32" ? [] : ["sync folder"])]);
    expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual(LAST);
    expect(fs.readdirSync(dir)).toEqual(["runner-state.json"]);
  });

  function target(before: string | null = pending("launch-1")) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-final-"));
    dirs.push(dir);
    const file = path.join(dir, "runner-state.json");
    if (before !== null) fs.writeFileSync(file, before);
    return file;
  }
  const beside = (file: string) => fs.readdirSync(path.dirname(file));
  /** A newer launch's pending record: it differs in more than the launch id. */
  const NEWER = JSON.stringify({ ready: false, launchId: "launch-2", updatedAt: "later", lastEntryId: "e-new" });
  function opened() {
    const fds: number[] = [];
    const openSync = ((...args: Parameters<typeof fs.openSync>) => { const fd = fs.openSync(...args); fds.push(fd); return fd; }) as typeof fs.openSync;
    const stillOpen = () => fds.filter((fd) => { try { fs.fstatSync(fd); return true; } catch { return false; } });
    return { openSync, stillOpen };
  }

  it("closes the file and the folder it opened", () => {
    const files = opened();
    writePiRunnerFinalSidecar(target(), LAST, { ...fs, openSync: files.openSync });
    expect(files.stillOpen()).toEqual([]);
  });

  it("keeps the old sidecar, and closes its file, when the sync fails", () => {
    const file = target();
    fs.writeFileSync(file, "old");
    const files = opened();
    expect(() => writePiRunnerFinalSidecar(file, { ready: false, updatedAt: "t" },
      { ...fs, openSync: files.openSync, fsyncSync: () => { throw new Error("EIO"); } })).toThrow("EIO");
    expect(fs.readFileSync(file, "utf8")).toBe("old");
    expect(files.stillOpen()).toEqual([]);
  });

  it("writes on Windows, which can't open a folder", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const file = target();
      writePiRunnerFinalSidecar(file, LAST, {
        ...fs,
        openSync: ((path_: string, ...rest: [string, number?]) => {
          if (path_ === path.dirname(file)) throw new Error("EPERM");
          return fs.openSync(path_, ...rest);
        }) as typeof fs.openSync,
      });
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(LAST);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  const NOT_OURS = [["another launch's", NEWER], ["an unreadable one", "{not json"], ["a missing one", null]] as const;

  it.each(NOT_OURS)("leaves %s sidecar as it is, with no temporary file", (_name, before) => {
    const file = target(before);
    writePiRunnerFinalSidecar(file, LAST);
    expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null).toBe(before);
    expect(beside(file)).toEqual(before === null ? [] : ["runner-state.json"]);
  });

  it("leaves a newer launch's record that arrives while the temporary file is synced", () => {
    const file = target();
    writePiRunnerFinalSidecar(file, LAST, {
      ...fs,
      fsyncSync: (fd) => { if (!fs.fstatSync(fd).isDirectory()) fs.writeFileSync(file, NEWER); fs.fsyncSync(fd); },
    });
    expect(fs.readFileSync(file, "utf8")).toBe(NEWER);
    expect(beside(file)).toEqual(["runner-state.json"]);
  });

  it.each(NOT_OURS)("makes an ordinary write during a stop leave %s sidecar as it is", (_name, before) => {
    const file = target(before);
    writePiRunnerSidecar(file, LAST, true);
    expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null).toBe(before);
    expect(beside(file)).toEqual(before === null ? [] : ["runner-state.json"]);
  });

  it("makes an ordinary write before any stop where there is no sidecar", () => {
    const file = target(null);
    writePiRunnerSidecar(file, LAST);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(LAST);
  });

  it("makes an ordinary write during a stop over its own launch's sidecar", () => {
    const file = target();
    writePiRunnerSidecar(file, LAST, true);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(LAST);
  });

  it("ends the whole stop with its usual code beside a newer launch's sidecar", () => {
    const file = target(NEWER);
    const h = harness((state) => writePiRunnerFinalSidecar(file, state));
    h.signal("SIGTERM");
    h.piExits(143);
    h.closes();
    expect(h.ends).toEqual([{ code: 0, now: false }]);
    expect(fs.readFileSync(file, "utf8")).toBe(NEWER);
  });
});
