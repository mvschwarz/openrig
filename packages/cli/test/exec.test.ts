import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { CONNECTOR_MARKER, findRunProcesses } from "../src/acp/run-processes.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { processStart } from "../src/commands/acp.js";
import { claimRow, HARNESSES, readRun, resolveHarness, rowRun, settleRun, type ExecRun } from "../src/commands/exec.js";
import { readRows, writeRows } from "./fixtures/exec-file-queue.js";

// `rig exec` end to end: each `rig exec …` is its own process that exits as the CLI does, the connector it starts is
// real and detached, and the adapters are fake installed packages whose program is the fake ACP agent.

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const RUNNER = fileURLToPath(new URL("./fixtures/exec-cli-runner.ts", import.meta.url));
const CONNECTOR_ENTRY = fileURLToPath(new URL("./fixtures/exec-connector-entry.ts", import.meta.url));
const PRIVATE_CONSOLE = fileURLToPath(new URL("./fixtures/exec-private-console.py", import.meta.url));
const SEAT = "builder@studio";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });

function install(root: string, pkg: string, version: string, bin?: string, extra: Record<string, unknown> = {}) {
  const dir = join(root, "node_modules", pkg);
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkg, version, ...(bin ? { bin: { [bin]: "dist/index.mjs" } } : {}), ...extra }));
  if (!bin) return;
  const program = join(dir, "dist", "index.mjs");
  writeFileSync(program, `#!/usr/bin/env node\nawait import(${JSON.stringify(pathToFileURL(FAKE_AGENT).href)});\n`);
  chmodSync(program, 0o755);
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
  if (process.platform === "win32") {
    writeFileSync(join(root, "node_modules", ".bin", bin + ".cmd"), `@echo off\r\n@set "dp0=%~dp0"\r\n@set "_prog=node"\r\n"%_prog%" "%dp0%\\..\\${pkg.replaceAll("/", "\\")}\\dist\\index.mjs" %*\r\n`);
  } else symlinkSync(program, join(root, "node_modules", ".bin", bin));
}

/** An OpenRig home with both adapters installed and one row owned by this seat, whose body picks the agent's scenario. */
function setup(body = "scenario:reply PONG", env: Record<string, string> = {}, parent = tmpdir()) {
  const home = mkdtempSync(join(parent, "rig-exec-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  install(home, "@agentclientprotocol/claude-agent-acp", "0.101.0", "claude-agent-acp");
  install(home, "@anthropic-ai/claude-agent-sdk", "0.3.318", undefined, { claudeCodeVersion: "2.1.318" });
  install(home, "@agentclientprotocol/codex-acp", "2.5.0", "codex-acp");
  install(home, "@openai/codex", "0.165.0");
  const queueFile = join(home, "queue.json");
  writeRows(queueFile, { "qitem-task": { qitemId: "qitem-task", state: "pending", destinationSession: SEAT, body, resolution: null, tags: ["mission:demo"], notes: [] } });
  const runEnv: NodeJS.ProcessEnv = {
    ...process.env, OPENRIG_HOME: home, OPENRIG_SESSION_NAME: SEAT, EXEC_QUEUE_FILE: queueFile,
    PATH: [join(home, "node_modules", ".bin"), dirname(process.execPath), process.env.PATH].join(delimiter), ...env,
  };
  for (const name of ["FAKE_ACP_LOAD", "FAKE_ACP_MISSING", "FAKE_ACP_EXISTING_SESSION", "FAKE_ACP_COMPANION_PID_FILE", "FAKE_ACP_COST", "FAKE_ACP_PROMPT_USAGE", "FAKE_ACP_IGNORE_EOF", "EXEC_TEST_CONNECTOR", "EXEC_TEST_WINNER", "EXEC_TEST_HOOK", "EXEC_TEST_STALL_MS", "EXEC_TEST_RECORD_RENAME", "EXEC_TEST_RECORD_PLATFORM", "OPENRIG_EXEC_CONNECTOR"]) if (!(name in env)) delete runEnv[name];
  return { home, env: runEnv, queueFile };
}
type Home = ReturnType<typeof setup>;

function start(h: Home, args: string[], options: { group?: boolean } = {}) {
  const privateConsole = options.group && process.platform === "win32";
  const command = [process.execPath, "--import", "tsx", RUNNER, ...args];
  const child: ChildProcess = privateConsole
    ? spawn("python", [PRIVATE_CONSOLE, ...command], { env: h.env, windowsHide: true })
    : spawn(command[0]!, command.slice(1), { env: h.env, stdio: ["ignore", "pipe", "pipe"], detached: options.group });
  let out = "";
  child.stdout!.on("data", (data: Buffer) => { out += data.toString(); });
  child.stderr!.on("data", (data: Buffer) => { out += data.toString(); });
  const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
  cleanup.push(() => {
    if (privateConsole) child.stdin!.end();
    else if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  function interrupt() {
    if (privateConsole) child.stdin!.end("interrupt\n");
    else process.kill(-child.pid!, "SIGINT");
  }
  return { exited, interrupt, out: () => out };
}
async function rig(h: Home, args: string[]) {
  const run = start(h, args);
  const code = await run.exited;
  return { code, out: run.out() };
}

async function until<T>(check: () => T | undefined, timeoutMs = 20_000): Promise<T> {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await new Promise((r) => setTimeout(r, 50))) {
    const value = check();
    if (value !== undefined) return value;
  }
  throw new Error("timed out");
}
const runFile = (h: Home, runId: string) => JSON.parse(readFileSync(join(h.home, "acp", "runs", `${runId}.json`), "utf8")) as ExecRun;
const ended = async (h: Home, runId: string) => {
  try {
    return await until(() => { const run = runFile(h, runId); return run.endedAt ? run : undefined; });
  } catch (error) {
    const run = runFile(h, runId);
    throw new Error(`Waiting for ${runId} in state ${run.state}:\n${readFileSync(run.connectorLog, "utf8")}`, { cause: error });
  }
};
const notes = (h: Home) => readRows(h.queueFile)["qitem-task"]!.notes;
const runIds = (h: Home) => readdirSync(join(h.home, "acp", "runs")).filter((f) => /^exec-[^.]+\.json$/.test(f)).map((f) => f.slice(0, -5));
const startedId = (out: string) => /\[rig exec\] (exec-\S+) for qitem-task/.exec(out)?.[1];
const withEnv = (h: Home, env: Record<string, string>): Home => ({ ...h, env: { ...h.env, ...env } });
function withHome<T>(h: Home, fn: () => T): T {
  const previous = process.env.OPENRIG_HOME;
  process.env.OPENRIG_HOME = h.home;
  try { return fn(); } finally { if (previous === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = previous; }
}
/** A run record as rig exec writes one, for the states a test needs. */
function record(h: Home, runId: string, fields: Partial<ExecRun>): string {
  const runs = join(h.home, "acp", "runs");
  mkdirSync(runs, { recursive: true });
  const file = join(runs, `${runId}.json`);
  writeFileSync(file, JSON.stringify({
    runId, qitemId: "qitem-task", harness: "claude", agent: ["claude-agent-acp"], cwd: h.home, self: SEAT, pollMs: 1000, native: "x",
    state: "started", pid: 1, requestedAt: "2026-11-06T00:00:00Z", transcript: join(runs, `${runId}.jsonl`), connectorLog: join(runs, `${runId}.connector.log`), ...fields,
  }));
  return readFileSync(file, "utf8");
}

describe("rig exec", () => {
  it("keeps the adapter from a relative PATH entry when the run changes directory", async () => {
    const h = setup(undefined, {}, process.cwd());
    const cwd = join(h.home, "work");
    mkdirSync(cwd);
    const bin = join(h.home, "node_modules", ".bin");
    h.env.PATH = [relative(process.cwd(), bin), dirname(process.execPath), process.env.PATH].join(delimiter);
    const result = await rig(h, ["run", "qitem-task", "--harness", "claude", "--cwd", cwd, "--wait"]);
    expect(result.code).toBe(0);
    const run = runFile(h, startedId(result.out)!);
    expect(run).toMatchObject({ cwd, outcome: "completed" });
    expect(run.agent).toEqual([join(bin, "claude-agent-acp" + (process.platform === "win32" ? ".CMD" : ""))]);
  }, 40_000);

  it.skipIf(process.platform !== "win32")("keeps the starting connector discoverable without marking its agent", async () => {
    const h = setup("scenario:slow", { EXEC_TEST_HOOK: "scan-before-start" });
    const result = await rig(h, ["run", "qitem-task", "--harness", "claude"]);
    const runId = startedId(result.out)!;
    expect(runFile(h, runId).state).toBe("started");
    await until(() => (notes(h).some((note) => note.includes("executor")) ? true : undefined));
    expect(await findRunProcesses(runId, CONNECTOR_MARKER)).toEqual([{ pid: runFile(h, runId).pid }]);
    expect((await rig(h, ["cancel", runId])).code).toBe(0);
    expect(await ended(h, runId)).toMatchObject({ outcome: "cancelled" });
  }, 40_000);

  it.skipIf(process.platform === "win32")("skips a non-executable adapter ahead of the installed one on PATH", async () => {
    const h = setup();
    writeFileSync(join(h.home, "claude-agent-acp"), "", { mode: 0o644 });
    h.env.PATH = [h.home, h.env.PATH].join(delimiter);
    const plan = await rig(h, ["run", "qitem-task", "--harness", "claude", "--plan"]);
    expect(plan.code).toBe(0);
    expect(plan.out).toContain(`0.101.0 at ${join(h.home, "node_modules", ".bin", "claude-agent-acp")}`);
  });

  it("finds each harness's adapter and native versions, and names the install when it's missing", () => {
    const h = setup();
    const claude = resolveHarness(HARNESSES.claude!, { PATH: h.env.PATH });
    expect(claude).toMatchObject({ adapterVersion: "0.101.0", native: "Claude Code 2.1.318, from @anthropic-ai/claude-agent-sdk 0.3.318" });
    expect(claude.command).toBe(join(h.home, "node_modules", ".bin", "claude-agent-acp" + (process.platform === "win32" ? ".CMD" : "")));
    expect(resolveHarness(HARNESSES.claude!, { PATH: h.env.PATH, CLAUDE_CODE_EXECUTABLE: "/opt/claude" }).native)
      .toBe("the Claude Code at /opt/claude (CLAUDE_CODE_EXECUTABLE; its version isn't read here), not Claude Code 2.1.318, from @anthropic-ai/claude-agent-sdk 0.3.318");
    expect(resolveHarness(HARNESSES.codex!, { PATH: h.env.PATH })).toMatchObject({ adapterVersion: "2.5.0", native: "Codex 0.165.0 (@openai/codex)" });
    expect(resolveHarness(HARNESSES.codex!, { PATH: "/nonexistent" }).problem)
      .toBe("codex-acp isn't on PATH; install it with npm install --prefix <dir> @agentclientprotocol/codex-acp@2.5.0 and put <dir>/node_modules/.bin on PATH");
  });

  it("reads a missing session only from each adapter's own evidence, never from a code alone", () => {
    const { claude, codex } = HARNESSES;
    const rollout = { code: -32603, message: "Internal error", data: { details: "no rollout found for thread id s1" } };
    expect(claude!.missingSession({ code: -32002, message: "Resource not found", data: { sessionId: "s1" } }, "s1")).toBe(true);
    expect(claude!.missingSession({ code: -32002, message: "Resource not found" }, "s1")).toBe(false);
    expect(claude!.missingSession({ code: -32002, message: "Resource not found", data: { sessionId: "s2" } }, "s1")).toBe(false);
    expect(claude!.missingSession(rollout, "s1")).toBe(false);
    expect(codex!.missingSession(rollout, "s1")).toBe(true);
    expect(codex!.missingSession(rollout, "s9")).toBe(false);
    expect(codex!.missingSession({ code: -32603, message: "Internal error", data: { details: "context length exceeded" } }, "s1")).toBe(false);
    expect(codex!.missingSession({ code: -32603, message: "Internal error" }, "s1")).toBe(false);
    expect(codex!.missingSession({ code: -32002, message: "Resource not found", data: { sessionId: "s1" } }, "s1")).toBe(true);
  });

  it("--plan shows the versions and what would run, and starts nothing", async () => {
    const h = setup();
    const plan = await rig(h, ["run", "qitem-task", "--harness", "claude", "--plan"]);
    expect(plan.code).toBe(0);
    expect(plan.out).toContain(`claude: @agentclientprotocol/claude-agent-acp 0.101.0 at ${join(h.home, "node_modules", ".bin", "claude-agent-acp")}`);
    expect(plan.out).toContain("runs: Claude Code 2.1.318, from @anthropic-ai/claude-agent-sdk 0.3.318");
    expect(plan.out).toContain("answers: a reject refuses that one action, and the turn continues");
    expect(plan.out).toContain("would run:");
    expect(existsSync(join(h.home, "acp", "runs"))).toBe(false);
    expect(notes(h)).toEqual([]);
  }, 30_000);

  it("runs an explicit ACP executable and its arguments through the same queue lifecycle", async () => {
    const h = setup();
    const argv = [process.execPath, FAKE_AGENT];
    const started = await rig(h, ["run", "qitem-task", "--", ...argv]);
    expect(started.code).toBe(0);
    const run = await ended(h, startedId(started.out)!);
    expect(run).toMatchObject({ agent: argv, harness: "acp", state: "finished", outcome: "completed" });
    expect(readRows(h.queueFile)["qitem-task"]!.state).toBe("in-progress");
  }, 30_000);

  it("#4903: reports the run's events in order: started, the session, its updates, finished, then the terminal outcome", async () => {
    const eventsFile = join(mkdtempSync(join(tmpdir(), "exec-events-")), "events.jsonl");
    const h = setup("scenario:reply PONG", { EXEC_EVENTS_FILE: eventsFile });
    const started = await rig(h, ["run", "qitem-task", "--", process.execPath, FAKE_AGENT]);
    expect(started.code).toBe(0);
    const run = await ended(h, startedId(started.out)!);
    const events = await until(() => {
      if (!existsSync(eventsFile)) return undefined;
      const lines = readFileSync(eventsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown>; at?: string });
      return lines.at(-1)?.type === "run.outcome" ? lines : undefined;
    });
    // The run record's states, as the issue's run.state has them: requested (when rig exec run recorded it), started, finished.
    expect(events.map((e) => e.type)).toEqual(["run.state", "run.state", "session.bound", "prompt.started", "session.update", "session.update", "session.update", "run.state", "run.outcome"]);
    expect(events[0]!.data).toEqual({ state: "requested" });
    expect(events[0]!.at).toBe(run.requestedAt);
    expect(events[1]!.data).toEqual({ state: "started" });
    expect(events[7]!.data).toEqual({ state: "finished" });
    expect(events[8]!.data).toEqual({ outcome: "completed", stopReason: "end_turn" });
  }, 30_000);

  it("keeps running after the calling CLI exits, and records the outcome as the agent's report", async () => {
    const h = setup("scenario:slow");
    const started = await rig(h, ["run", "qitem-task", "--harness", "claude"]);
    expect(started.code).toBe(0);
    const runId = startedId(started.out)!;
    expect(started.out).toContain(`${runId} for qitem-task on claude: started`);
    const live = runFile(h, runId);
    expect(live.state).toBe("started");
    expect(() => process.kill(live.pid, 0)).not.toThrow(); // the connector outlives the CLI that started it
    const run = await ended(h, runId);
    expect(run).toMatchObject({ state: "finished", outcome: "completed", summary: "the agent ended its turn (end_turn)" });
    expect(run.settle).toContain("settled: no process carrying this run's marker remains");
    expect(readRows(h.queueFile)["qitem-task"]!.state).toBe("in-progress"); // accepting the work stays with the custodian
    expect(notes(h).join("\n")).toMatch(/executor fake-acp-agent 0\.0\.1 \(protocol 1, loadSession not advertised\), session fake-session-1 new, custodian builder@studio/);
    const status = await rig(h, ["status", "qitem-task"]);
    expect(status.out).toContain("finished, outcome completed: the agent ended its turn (end_turn)");
    expect(status.out).toContain("The outcome is the agent's report, not acceptance: the row stays open for its custodian to judge and close.");
    expect(status.out).toContain("Usage as the agent reported it: tokens unknown");
  }, 40_000);

  it("waits for the existing run selected by queue row and prints one final JSON record", async () => {
    const h = setup("scenario:slow");
    const detached = await rig(h, ["run", "qitem-task", "--", process.execPath, FAKE_AGENT]);
    expect(detached.code, detached.out).toBe(0);
    const runId = startedId(detached.out);
    expect(runId).toBeDefined();

    const waited = await rig(h, ["status", "qitem-task", "--wait", "--json"]);
    expect(waited.code).toBe(0);
    expect(JSON.parse(waited.out)).toMatchObject({ runId, state: "finished", outcome: "completed" });
    expect(runIds(h)).toEqual([runId]);
  }, 40_000);

  it.each([
    { when: "while polling", stall: "0" },
    { when: "while stalled just after announcing the run", stall: "1500" },
  ])("Ctrl-C $when stops only the wait", async ({ stall }) => {
    const h = setup(undefined, { EXEC_TEST_STALL_MS: stall });
    const release = join(h.home, "release-agent");
    const rows = readRows(h.queueFile);
    rows["qitem-task"]!.body = `scenario:wait-file ${release}`;
    writeRows(h.queueFile, rows);
    const waiter = start(h, ["run", "qitem-task", "--harness", "codex", "--wait"], { group: true });
    await until(() => (/for qitem-task on codex: started/.test(waiter.out()) ? true : undefined));
    try {
      waiter.interrupt();
      expect(await waiter.exited, waiter.out()).toBe(3);
      expect(waiter.out()).toMatch(/stopped waiting; exec-\S+ keeps running/);
      expect(runFile(h, startedId(waiter.out())!).endedAt).toBeUndefined();
    } finally {
      writeFileSync(release, "");
    }
    expect((await ended(h, startedId(waiter.out())!)).outcome).toBe("completed");
    expect(notes(h).join("\n")).not.toContain("cancel requested");
  }, 55_000);

  // Windows refuses to replace a file while another process has it open, as the requesting CLI's poll of the run file
  // does for a moment while the connector records its start. The test refuses the connector's replaces of its run file
  // and names the platform that replace assumes, so each case runs the same on any host.
  const refusedRun = async (refusals: string, platform: string) => {
    const h = setup(undefined, { EXEC_TEST_RECORD_RENAME: refusals, EXEC_TEST_RECORD_PLATFORM: platform });
    const result = await rig(h, ["run", "qitem-task", "--harness", "claude"]);
    const runId = startedId(result.out);
    expect(runId, result.out).toBeDefined();
    return { h, runId: runId!, log: () => readFileSync(runFile(h, runId!).connectorLog, "utf8") };
  };

  it("keeps a run going when Windows refuses its run file's replace a few times", async () => {
    const { h, runId, log } = await refusedRun("0:3", "win32");
    expect(await ended(h, runId)).toMatchObject({ state: "finished", outcome: "completed" });
    expect(log()).not.toContain("couldn't be updated");
  }, 40_000);

  it("reports a run file it can't update when the run starts, and still sends the turn", async () => {
    const { h, runId, log } = await refusedRun("0:6", "win32");
    // One try and five retries refuse the start's copy; the end's copy, the seventh replace, goes through.
    expect(await ended(h, runId)).toMatchObject({ state: "finished", outcome: "completed" });
    expect(log()).toContain(`${runId} started, but its run file couldn't be updated (EPERM: operation not permitted, rename `);
    expect(log()).toContain("The turn goes ahead; rig exec status still shows the run's state.");
    expect(notes(h).join("\n")).toMatch(/executor fake-acp-agent 0\.0\.1/);
  }, 40_000);

  it("ends a run once when its run file can't be updated at the end, and keeps the outcome", async () => {
    const { h, runId, log } = await refusedRun("1:6", "win32");
    await until(() => (/couldn't be updated|before this connector finished/.test(log()) ? true : undefined));
    expect(log()).not.toContain("before this connector finished");
    expect(log()).toContain(`${runId} ended with outcome completed, but its run file couldn't be updated (EPERM: operation not permitted, rename `);
    expect(runFile(h, runId).state).toBe("started"); // the copy lags; the run's own record has the end
    expect(withHome(h, () => readRun(runId))).toMatchObject({ state: "finished", outcome: "completed" });
    expect((await rig(h, ["status", runId])).out).toContain("finished, outcome completed");
    expect(notes(h).join("\n")).not.toContain("after the run had been recorded");
  }, 40_000);

  it("tries a refused replace of the run file once off Windows", async () => {
    const { h, runId, log } = await refusedRun("0:1", "linux");
    expect(await ended(h, runId)).toMatchObject({ state: "finished", outcome: "completed" });
    expect(log()).toContain(`${runId} started, but its run file couldn't be updated (EPERM: operation not permitted, rename `);
  }, 40_000);

  it("starts a row's task once: a second start or a retry returns the same run, and --again starts another after it ends", async () => {
    const h = setup();
    const args = ["run", "qitem-task", "--harness", "claude"];
    const [a, b] = await Promise.all([rig(h, args), rig(h, args)]);
    expect(runIds(h)).toHaveLength(1);
    const [runId] = runIds(h);
    expect(`${a.out}\n${b.out}`).toMatch(/started by another caller|already has a run, so the task isn't sent twice/);
    await ended(h, runId!);
    const retry = await rig(h, args);
    expect(retry.out).toContain(`qitem-task already has a run, so the task isn't sent twice:\n${runId} for qitem-task on claude`);
    expect(runIds(h)).toEqual([runId]);
    expect(notes(h).filter((note) => /^ACP run \S+: executor/.test(note))).toHaveLength(1);

    const again = await rig(h, [...args, "--again"]);
    const second = startedId(again.out)!;
    expect(second).not.toBe(runId);
    await ended(h, second);
    expect(notes(h).filter((note) => /^ACP run \S+: executor/.test(note))).toHaveLength(2);
  }, 60_000);

  it("claims a row for one run only: a second claim loses, and a replacement must name the run it replaces", () => {
    const h = setup();
    const previous = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = h.home;
    try {
      expect(claimRow("qitem-task", "exec-a")).toBe(true);
      expect(claimRow("qitem-task", "exec-b")).toBe(false);
      expect(rowRun("qitem-task")).toBe("exec-a");
      expect(claimRow("qitem-task", "exec-c", "exec-b")).toBe(false);
      expect(claimRow("qitem-task", "exec-c", "exec-a")).toBe(true);
      expect(claimRow("qitem-task", "exec-d", "exec-a")).toBe(false);
      expect(rowRun("qitem-task")).toBe("exec-c");
    } finally {
      if (previous === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = previous;
    }
  });

  it("lets only one of two callers that read the same current run claim the row, and a fresh start never claims during a replacement", () => {
    withHome(setup(), () => {
      expect(claimRow("qitem-task", "exec-p")).toBe(true);
      let inWindow: boolean | undefined;
      // A and B both read exec-p as the row's run; B publishes inside A's window, so A's publish fails.
      expect(claimRow("qitem-task", "exec-a", "exec-p", () => { inWindow = claimRow("qitem-task", "exec-b", "exec-p"); })).toBe(false);
      expect(inWindow).toBe(true);
      expect(rowRun("qitem-task")).toBe("exec-b");
      // A fresh start inside a replacement's window still sees the row's run, so it never claims.
      expect(claimRow("qitem-task", "exec-c", "exec-b", () => { inWindow = claimRow("qitem-task", "exec-x"); })).toBe(true);
      expect(inWindow).toBe(false);
      expect(rowRun("qitem-task")).toBe("exec-c");
      // Two fresh starts on a row with no run: the one that publishes first wins.
      expect(claimRow("qitem-new", "exec-1", undefined, () => { inWindow = claimRow("qitem-new", "exec-2"); })).toBe(false);
      expect(inWindow).toBe(true);
      expect(rowRun("qitem-new")).toBe("exec-2");
    });
  });

  it("exits by the run's outcome on every path: an ended run returned again, a run that ended before the first look, and a losing caller", async () => {
    const failed = setup("scenario:error");
    const first = startedId((await rig(failed, ["run", "qitem-task", "--harness", "claude"])).out)!;
    expect((await ended(failed, first)).outcome).toBe("failed");
    const again = await rig(failed, ["run", "qitem-task", "--harness", "claude", "--wait"]);
    expect(again.out).toContain("qitem-task already has a run, so the task isn't sent twice");
    expect(again.code).toBe(2);
    expect((await rig(failed, ["run", "qitem-task", "--harness", "claude"])).code).toBe(2);

    const quick = await rig(withEnv(setup(), { EXEC_TEST_CONNECTOR: "instant" }), ["run", "qitem-task", "--harness", "claude"]);
    expect(quick.out).toMatch(/for qitem-task on claude: ended, outcome completed/);
    expect(quick.code).toBe(0);

    for (const [outcome, code] of [["failed", 2], ["completed", 0]] as const) {
      const lost = withEnv(setup(), { EXEC_TEST_WINNER: outcome });
      const loser = await rig(lost, ["run", "qitem-task", "--harness", "claude", "--wait"]);
      expect(loser.out).toContain("qitem-task was started by another caller as exec-winner, so the task isn't sent twice");
      expect(loser.out).toContain(`finished, outcome ${outcome}`);
      expect(loser.code).toBe(code);
      expect(runIds(lost)).toEqual(["exec-winner"]); // the losing caller's own record is gone, and nothing else started
    }
  }, 60_000);

  it("ends a run interrupted when its connector dies before recording itself, even while a waiter or requester lives", async () => {
    const h = setup();
    const died = await rig(withEnv(h, { EXEC_TEST_CONNECTOR: "die" }), ["run", "qitem-task", "--harness", "claude", "--wait"]);
    expect(died.code).toBe(2);
    expect(died.out).toContain("interrupted: its connector exited (code 3, signal none) and never recorded itself, so no turn was sent");
    expect(runFile(h, startedId(died.out)!)).toMatchObject({ state: "interrupted", outcome: "unknown" });

    // A requested record names its requester; a live requester with no connector is not a live run.
    const other = setup();
    record(other, "exec-orphan", { state: "requested", pid: process.pid, processStart: processStart(process.pid) });
    const status = await rig(other, ["status", "exec-orphan"]);
    expect(status.out).toContain("interrupted: its connector isn't running and never recorded itself, so no turn was sent");
  }, 40_000);

  it("settles a run's start and its end exclusively against a concurrent reconciler, in either order", async () => {
    const connectorLog = (h: Home, runId: string) => readFileSync(runFile(h, runId).connectorLog, "utf8");
    const binding = (h: Home) => notes(h).filter((note) => /^ACP run \S+: executor/.test(note));

    // The reconciler first: it settles the run after the connector's guard and before its start, so no turn is sent.
    const first = withEnv(setup(), { EXEC_TEST_HOOK: "after-guard" });
    const a = await rig(first, ["run", "qitem-task", "--harness", "claude", "--wait"]);
    const aId = startedId(a.out)!;
    expect(a.code).toBe(2);
    expect(runFile(first, aId)).toMatchObject({ state: "interrupted", outcome: "unknown", summary: "interrupted by a test reconciler after-guard" });
    await until(() => (/no turn is sent/.test(connectorLog(first, aId)) ? true : undefined));
    expect(connectorLog(first, aId)).toContain("reconciler after-guard: won");
    expect(binding(first)).toEqual([]);
    expect(notes(first).filter((note) => note.startsWith("test reconciler"))).toHaveLength(1);

    // The connector first: the reconciler still holding the requested copy loses, and the turn completes.
    const second = withEnv(setup(), { EXEC_TEST_HOOK: "after-start" });
    const bId = startedId((await rig(second, ["run", "qitem-task", "--harness", "claude"])).out)!;
    expect(await ended(second, bId)).toMatchObject({ state: "finished", outcome: "completed" });
    expect(connectorLog(second, bId)).toContain("reconciler after-start: lost");
    expect(binding(second)).toHaveLength(1);
    expect(notes(second).some((note) => note.startsWith("test reconciler"))).toBe(false);

    // The end: a reconciler that settles the started run before the connector records its end wins, and the
    // connector's own outcome is told to the row without replacing that record.
    const third = withEnv(setup(), { EXEC_TEST_HOOK: "before-end" });
    const cId = startedId((await rig(third, ["run", "qitem-task", "--harness", "claude"])).out)!;
    await until(() => (notes(third).some((note) => note.includes("that record stands")) ? true : undefined));
    expect(runFile(third, cId)).toMatchObject({ state: "interrupted", summary: "interrupted by a test reconciler before-end" });
    expect((await rig(third, ["status", cId])).out).toContain("interrupted by a test reconciler before-end");
    expect(notes(third).join("\n")).toContain(`rig exec run ${cId}: its connector finished with outcome completed (the agent ended its turn (end_turn)) after the run had been recorded interrupted; that record stands`);
  }, 60_000);

  it("recovers a run from its slots when a crash left the copy behind", async () => {
    const h = setup();
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => gone.once("exit", resolve));
    const runs = join(h.home, "acp", "runs");
    // The connector claimed its start and died before writing the copy, which still says requested.
    record(h, "exec-crashed", { state: "requested", pid: process.pid, processStart: processStart(process.pid) });
    writeFileSync(join(runs, "exec-crashed.start.json"), JSON.stringify({ by: "connector", pid: gone.pid, processStart: "Thu Jan  1 00:00:00 2026", startedAt: "2026-11-06T00:00:01Z" }));
    const status = await rig(h, ["status", "exec-crashed"]);
    expect(status.out).toContain("interrupted: its connector ended without recording an outcome, so the outcome is unknown");
    // The connector recorded its end and died before writing the copy, which still says started.
    record(h, "exec-ended", { state: "started", pid: gone.pid, processStart: "Thu Jan  1 00:00:00 2026" });
    writeFileSync(join(runs, "exec-ended.start.json"), JSON.stringify({ by: "connector", pid: gone.pid, startedAt: "2026-11-06T00:00:01Z" }));
    writeFileSync(join(runs, "exec-ended.end.json"), JSON.stringify({ by: "connector", ended: { state: "finished", outcome: "completed", summary: "the agent ended its turn (end_turn)", endedAt: "2026-11-06T00:00:09Z" } }));
    expect((await rig(h, ["status", "exec-ended"])).out).toContain("finished, outcome completed");
    expect(notes(h).filter((note) => note.startsWith("rig exec run exec-ended"))).toEqual([]);
  }, 40_000);

  it("the connector entry runs only the requested run it was started for, and leaves any other record untouched", async () => {
    const h = setup();
    const done = record(h, "exec-done", { state: "finished", outcome: "completed", endedAt: "2026-11-06T00:00:05Z" });
    const waiting = record(h, "exec-waiting", { state: "requested" });
    const connector = async (runId: string, marker?: string) => {
      const child = spawn(process.execPath, ["--import", "tsx", CONNECTOR_ENTRY, runId], { env: { ...h.env, ...(marker ? { OPENRIG_EXEC_CONNECTOR: marker } : {}) }, stdio: "ignore" });
      return new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    };
    expect(await connector("exec-done", "exec-done")).toBe(1);
    expect(await connector("exec-waiting")).toBe(1);
    expect(await connector("exec-waiting", "exec-other")).toBe(1);
    expect(readFileSync(join(h.home, "acp", "runs", "exec-done.json"), "utf8")).toBe(done);
    expect(readFileSync(join(h.home, "acp", "runs", "exec-waiting.json"), "utf8")).toBe(waiting);
    expect(notes(h)).toEqual([]);
  }, 40_000);

  it("reads a run whose connector died, or whose pid now names another process, as interrupted, with one note", async () => {
    const h = setup();
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => gone.once("exit", resolve));
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    cleanup.push(() => other.kill("SIGKILL"));
    const runs = join(h.home, "acp", "runs");
    mkdirSync(runs, { recursive: true });
    const record = (runId: string, pid: number) => writeFileSync(join(runs, `${runId}.json`), JSON.stringify({
      runId, qitemId: "qitem-task", harness: "claude", agent: ["claude-agent-acp"], cwd: h.home, self: SEAT, pollMs: 1000, native: "x",
      state: "started", pid, processStart: "Thu Jan  1 00:00:00 2026", requestedAt: "2026-11-06T00:00:00Z", startedAt: "2026-11-06T00:00:01Z",
      transcript: join(runs, `${runId}.jsonl`), connectorLog: join(runs, `${runId}.connector.log`),
    }));
    record("exec-dead", gone.pid!);
    record("exec-reused", other.pid!);
    for (const runId of ["exec-dead", "exec-reused"]) {
      const status = await rig(h, ["status", runId]);
      expect(status.out).toContain("interrupted: its connector ended without recording an outcome, so the outcome is unknown; no process carrying the run's marker remains");
      expect(runFile(h, runId)).toMatchObject({ state: "interrupted", outcome: "unknown" });
      await rig(h, ["status", runId]);
      expect(notes(h).filter((note) => note.startsWith(`rig exec run ${runId} interrupted`))).toHaveLength(1);
    }
    expect(other.exitCode).toBeNull();
    expect(other.signalCode).toBeNull(); // the process that reused the pid was never signalled
  }, 40_000);

  it("cancel asks the agent to stop; the acknowledgement and what still runs are kept apart", async () => {
    const h = setup("scenario:slow");
    const runId = startedId((await rig(h, ["run", "qitem-task", "--harness", "claude"])).out)!;
    await until(() => (notes(h).some((note) => note.includes("executor")) ? true : undefined));
    const cancel = await rig(h, ["cancel", runId]);
    expect(cancel.code).toBe(0);
    expect(cancel.out).toContain("An acknowledgement isn't settlement");
    const run = await ended(h, runId);
    expect(run.outcome).toBe("cancelled");
    expect(run.summary).toMatch(/^cancel requested at \S+, acknowledged by the agent at \S+ \(stopReason cancelled\); upstream spend is unknown$/);
    expect(run.settle).toContain("settled: no process carrying this run's marker remains");
    expect((await rig(h, ["cancel", runId])).code).toBe(1); // an ended run isn't signalled again
  }, 40_000);

  it("records a failed turn as failed, and a completed turn that left a process running as both", async () => {
    const failed = setup("scenario:error");
    const failedId = startedId((await rig(failed, ["run", "qitem-task", "--harness", "codex"])).out)!;
    expect(await ended(failed, failedId)).toMatchObject({ outcome: "failed", summary: 'session/prompt returned error -32603 Internal error {"details":"context length exceeded"}' });

    const pidFile = join(tmpdir(), `rig-exec-companion-${process.pid}`);
    const leftBehind = setup("scenario:reply PONG", { FAKE_ACP_COMPANION_PID_FILE: pidFile });
    const runId = startedId((await rig(leftBehind, ["run", "qitem-task", "--harness", "claude"])).out)!;
    const run = await ended(leftBehind, runId);
    const companion = Number(readFileSync(pidFile, "utf8"));
    cleanup.push(() => { try { process.kill(companion, "SIGKILL"); } catch { /* gone */ } rmSync(pidFile, { force: true }); });
    expect(run.outcome).toBe("completed");
    expect(run.settle).toContain(`incomplete: 1 process(es) carrying this run's marker still run (${companion})`);
    const status = await rig(leftBehind, ["status", runId]);
    expect(status.out).toContain("finished, outcome completed");
    expect(status.out).toContain(`After the turn: agent exited`);
    expect(status.out).toContain(`still run (${companion})`);
  }, 60_000);

  it("a session the adapter says doesn't exist reads missing, and no fresh session is started", async () => {
    const h = setup("scenario:reply PONG", { FAKE_ACP_LOAD: "1", FAKE_ACP_MISSING: "codex" });
    const runId = startedId((await rig(h, ["run", "qitem-task", "--harness", "codex", "--load-session", "sess-gone"])).out)!;
    const run = await ended(h, runId);
    expect(run.outcome).toBe("missing");
    expect(run.summary).toContain("session sess-gone doesn't exist for this agent (session/load returned -32603 Internal error");
    expect(readFileSync(run.transcript, "utf8")).not.toContain("session/new");
  }, 40_000);

  it("reports a missing recorded session on --from-run without creating a fresh session", async () => {
    const h = setup("scenario:reply PONG", { FAKE_ACP_LOAD: "1", FAKE_ACP_MISSING: "codex" });
    const source = "exec-20261106000000-12345678";
    record(h, source, {
      state: "finished", endedAt: "2026-11-06T00:00:01Z", sessionId: "sess-gone", harness: "codex",
      agent: [join(h.home, "node_modules", ".bin", "codex-acp")],
    });
    const runId = startedId((await rig(h, ["run", "qitem-task", "--from-run", source])).out)!;
    const run = await ended(h, runId);
    expect(run.outcome).toBe("missing");
    expect(run.summary).toContain("session sess-gone doesn't exist for this agent (session/load returned -32603 Internal error");
    expect(readFileSync(run.transcript, "utf8")).not.toContain("session/new");
  }, 40_000);

  it("prints a run as it's recorded, without the connector id its lookup keeps for itself", async () => {
    const h = setup();
    const runId = "exec-20261106000000-12345678";
    const recorded = JSON.parse(record(h, runId, { state: "finished", outcome: "completed", summary: "the agent ended its turn (end_turn)", endedAt: "2026-11-06T00:00:09Z" }));
    expect(JSON.parse((await rig(h, ["history", "--json"])).out)).toEqual([recorded]);
    const status = JSON.parse((await rig(h, ["status", runId, "--json"])).out);
    expect(status).not.toHaveProperty("connectorId");
    expect(status).toMatchObject(recorded);
  }, 40_000);

  it("lists only this rig's exec runs and resumes a recorded session on the same row", async () => {
    const h = setup("scenario:reply PONG", { FAKE_ACP_LOAD: "1", FAKE_ACP_EXISTING_SESSION: "fake-session-1" });
    expect(JSON.parse((await rig(h, ["history", "--json"])).out)).toEqual([]);
    const firstId = startedId((await rig(h, ["run", "qitem-task", "--harness", "codex"])).out)!;
    const first = await ended(h, firstId);
    expect(first.sessionId).toBe("fake-session-1");
    record(h, "exec-20261106000000-12345678", { self: "builder@elsewhere" });
    record(h, "acp-20261106000000-12345678", {});
    const resumed = await rig(h, ["run", "qitem-task", "--from-run", firstId, "--wait"]);
    expect(resumed.code).toBe(0);
    const runs: ExecRun[] = JSON.parse((await rig(h, ["history", "--json"])).out);
    expect(runs.map((run) => run.runId)).toEqual([startedId(resumed.out), firstId]);
    expect(runs[0]).toMatchObject({ resumedFrom: firstId, loadSession: first.sessionId, sessionId: first.sessionId, outcome: "completed", native: "unknown" });
    expect(runs[0]?.cwd).toBe(first.cwd);
    expect(runs[0]?.adapterVersion).toBeUndefined();
    expect(readFileSync(runs[0]!.transcript, "utf8")).not.toContain("session/new");
    expect(runs[1]).toEqual(first);
  }, 40_000);

  it("lists the named rig from a plain terminal", async () => {
    const h = setup();
    delete h.env.OPENRIG_SESSION_NAME;
    delete h.env.RIGGED_SESSION_NAME;
    const local = "exec-20261106000000-12345678";
    record(h, local, {});
    record(h, "exec-20261106000000-87654321", { self: "builder@elsewhere" });
    record(h, "acp-20261106000000-12345678", {});
    const missing = await rig(h, ["history"]);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("rig exec history --rig <name>");
    const result = await rig(h, ["history", "--rig", "studio", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).map((run: ExecRun) => run.runId)).toEqual([local]);
  });

  it.each([
    { qitemId: "qitem-other" },
    { self: "builder@elsewhere" },
    { state: "started", endedAt: undefined },
  ] satisfies Partial<ExecRun>[])("refuses a source run outside the permitted scope: %j", async (fields) => {
    const h = setup();
    const source = "exec-20261106000000-12345678";
    record(h, source, { state: "finished", endedAt: "2026-11-06T00:00:01Z", sessionId: "known", ...fields });
    const result = await rig(h, ["run", "qitem-task", "--from-run", source]);
    expect(result.code).toBe(1);
    expect(runIds(h)).toEqual([source]);
  });

  it("resumes under the current owner after the row changes seats within the rig", async () => {
    const h = setup("scenario:reply PONG", { FAKE_ACP_LOAD: "1", FAKE_ACP_EXISTING_SESSION: "prior-session" });
    const source = "exec-20261106000000-12345678";
    record(h, source, {
      self: "previous-owner@studio", state: "finished", endedAt: "2026-11-06T00:00:01Z", sessionId: "prior-session",
      harness: "codex", agent: [join(h.home, "node_modules", ".bin", "codex-acp")],
    });
    const moved = join(h.home, "moved");
    mkdirSync(moved);
    const result = await rig(h, ["run", "qitem-task", "--from-run", source, "--cwd", moved, "--wait"]);
    expect(result.code).toBe(0);
    expect(await ended(h, startedId(result.out)!)).toMatchObject({
      self: SEAT, resumedFrom: source, cwd: moved, sessionId: "prior-session", outcome: "completed",
    });
  }, 40_000);

  it("quietly accepts matching selectors and names conflicting selectors without using them", async () => {
    const h = setup();
    const source = "exec-20261106000000-12345678";
    const agent = ["recorded-agent", "acp"];
    record(h, source, { state: "finished", endedAt: "2026-11-06T00:00:01Z", sessionId: "recorded-session", agent });
    const args = ["run", "qitem-task", "--from-run", source, "--plan"];

    const same = await rig(h, [...args, "--harness", "claude", "--load-session", "recorded-session", "--", ...agent]);
    expect(same.code).toBe(0);
    expect(same.out).not.toContain("Not used");
    expect(same.out).toContain(`${JSON.stringify(agent)} for qitem-task in ${h.home}, continuing session recorded-session`);

    const moved = join(h.home, "moved");
    const conflict = await rig(h, [
      ...args, "--harness", "different-harness", "--load-session", "another-session", "--cwd", moved, "--", "other-agent",
    ]);
    expect(conflict.code).toBe(0);
    expect(conflict.out).toContain("Not used: --harness, explicit agent command, --load-session.");
    expect(conflict.out).toContain(`${JSON.stringify(agent)} for qitem-task in ${moved}, continuing session recorded-session`);
    expect(conflict.out).not.toContain("another-session");
    expect(conflict.out).not.toContain("other-agent");
    expect(runIds(h)).toEqual([source]);
  }, 40_000);

  it("does not claim another turn when the source run has no native session", async () => {
    const h = setup();
    const source = "exec-20261106000000-12345678";
    record(h, source, { state: "finished", endedAt: "2026-11-06T00:00:01Z" });
    const result = await rig(h, ["run", "qitem-task", "--from-run", source]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("recorded native session");
    expect(runIds(h)).toEqual([source]);
  }, 40_000);
});

describe("rig exec run lookup", () => {
  const lookupHome = () => {
    const home = mkdtempSync(join(tmpdir(), "rig-exec-lookup-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    return home;
  };
  const writeRecord = (home: string, runId: string, fields: Record<string, unknown> = {}) => {
    const runs = join(home, "acp", "runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(join(runs, `${runId}.json`), JSON.stringify({
      runId, qitemId: "qitem-task", harness: "claude", agent: ["claude-agent-acp"], cwd: home, self: SEAT, pollMs: 1000, native: "x",
      state: "started", pid: 1, requestedAt: "2026-11-06T00:00:00Z", transcript: join(runs, `${runId}.jsonl`), connectorLog: join(runs, `${runId}.connector.log`), ...fields,
    }));
  };
  const inHome = async <T>(home: string, fn: () => T | Promise<T>): Promise<T> => {
    const previous = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = home;
    try { return await fn(); } finally { if (previous === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = previous; }
  };
  const settledEnd = { state: "interrupted" as const, outcome: "unknown" as const, summary: "planted record", endedAt: "2026-11-06T00:01:00Z" };

  it("uses the selected filename for the run's paths and keeps the record's own id as the connector marker", async () => {
    const home = lookupHome();
    writeRecord(home, "safe", { runId: "../escaped", state: "requested" });
    const run = await inHome(home, () => readRun("safe"));
    expect(run?.runId).toBe("safe");
    expect(run?.connectorId).toBe("../escaped");
    const settled = await inHome(home, () => settleRun(run!, settledEnd));
    expect(settled.won).toBe(true);
    expect(existsSync(join(home, "acp", "runs", "safe.start.json"))).toBe(true);
    expect(existsSync(join(home, "acp", "escaped.start.json"))).toBe(false);
  });

  it("ignores a runId planted in a slot's ended record, so the merged identity stays the filename", async () => {
    const home = lookupHome();
    writeRecord(home, "safe", { state: "started" });
    writeFileSync(join(home, "acp", "runs", "safe.end.json"), JSON.stringify({ by: "settled", ended: { runId: "other", state: "interrupted" } }));
    const run = await inHome(home, () => readRun("safe"));
    expect(run?.runId).toBe("safe");
    expect(existsSync(join(home, "acp", "runs", "other.json"))).toBe(false);
  });

  it("keeps a ./ and a ../ spelling on the record each selects, slots beside it and none in runs", async () => {
    const home = lookupHome();
    writeRecord(home, "safe", { state: "started" });
    writeFileSync(join(home, "acp", "escaped.json"), JSON.stringify({
      runId: "escaped", qitemId: "qitem-task", harness: "claude", agent: ["claude-agent-acp"], cwd: home, self: SEAT, pollMs: 1000, native: "x",
      state: "requested", pid: 1, requestedAt: "2026-11-06T00:00:00Z", transcript: join(home, "acp", "escaped.jsonl"), connectorLog: join(home, "acp", "escaped.connector.log"),
    }));
    expect((await inHome(home, () => readRun("./safe")))?.runId).toBe("safe");
    const escaped = await inHome(home, () => readRun("../escaped"));
    expect(escaped?.runId).toBe("../escaped");
    expect(escaped?.connectorId).toBe("escaped");
    const settled = await inHome(home, () => settleRun(escaped!, settledEnd));
    expect(settled.won).toBe(true);
    expect(existsSync(join(home, "acp", "escaped.start.json"))).toBe(true);
    expect(existsSync(join(home, "acp", "runs", "escaped.start.json"))).toBe(false);
  });

  it("settles the run a ./-prefixed spelling selects, under the record's own filename", async () => {
    const home = lookupHome();
    writeRecord(home, "exec-ab", { state: "requested" });
    const run = await inHome(home, () => readRun("./exec-ab"));
    expect(run?.runId).toBe("exec-ab");
    const settled = await inHome(home, () => settleRun(run!, settledEnd));
    expect(settled.won).toBe(true);
    expect(existsSync(join(home, "acp", "runs", "exec-ab.start.json"))).toBe(true);
    expect(readdirSync(join(home, "acp", "runs")).filter((name) => name.includes("./"))).toEqual([]);
  });

  it("uses the record's on-disk case as the identity on a case-insensitive filesystem", async () => {
    const home = lookupHome();
    writeRecord(home, "exec-ab", { state: "started" });
    const runs = join(home, "acp", "runs");
    const caseInsensitive = existsSync(join(runs, "EXEC-AB.json"));
    const run = await inHome(home, () => readRun("EXEC-AB"));
    if (caseInsensitive) {
      expect(run?.runId).toBe("exec-ab");
      expect(run?.connectorId).toBe("exec-ab");
    } else {
      expect(run).toBeUndefined();
    }
  });

  it("resolves a leading / inside runs and keeps that record", async () => {
    const home = lookupHome();
    writeRecord(home, "exec-ab", { state: "started" });
    const run = await inHome(home, () => readRun("/exec-ab"));
    expect(run?.runId).toBe("exec-ab");
    expect(run?.connectorId).toBe("exec-ab");
  });

  it("keeps a linked lookup as the same run, with its slots beside the record", async () => {
    const home = lookupHome();
    const runs = join(home, "acp", "runs");
    const outside = join(home, "outside");
    mkdirSync(runs, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "victim.json"), JSON.stringify({
      runId: "victim", qitemId: "qitem-task", harness: "claude", agent: ["claude-agent-acp"], cwd: home, self: SEAT, pollMs: 1000, native: "x",
      state: "requested", pid: 1, requestedAt: "2026-11-06T00:00:00Z", transcript: join(outside, "victim.jsonl"), connectorLog: join(outside, "victim.connector.log"),
    }));
    try { symlinkSync(outside, join(runs, "link"), "dir"); } catch { return; } // Windows without symlink privilege
    const run = await inHome(home, () => readRun("link/victim"));
    expect(run?.runId).toBe("link/victim");
    expect(run?.connectorId).toBe("victim");
    const settled = await inHome(home, () => settleRun(run!, settledEnd));
    expect(settled.won).toBe(true);
    expect(existsSync(join(outside, "victim.start.json"))).toBe(true);
    expect(existsSync(join(runs, "victim.start.json"))).toBe(false);
  });

  it("settles a run looked up through a second name for its record file under the record's own id, and keeps the link", async () => {
    const home = lookupHome();
    writeRecord(home, "x", { state: "requested" });
    const runs = join(home, "acp", "runs");
    try { symlinkSync(join(runs, "x.json"), join(runs, "alias.json"), "file"); } catch { return; } // Windows without symlink privilege
    const run = await inHome(home, () => readRun("alias"));
    expect(run?.runId).toBe("x");
    expect(run?.connectorId).toBe("x");
    const settled = await inHome(home, () => settleRun(run!, settledEnd));
    expect(settled.won).toBe(true);
    // The slot a connector running as `x` checks, beside its record; none under the alias.
    expect(existsSync(join(runs, "x.start.json"))).toBe(true);
    expect(existsSync(join(runs, "alias.start.json"))).toBe(false);
    expect(existsSync(join(runs, "alias.end.json"))).toBe(false);
    // The record `x` is settled, and the alias is still a link to it.
    expect(JSON.parse(readFileSync(join(runs, "x.json"), "utf8")).state).toBe("interrupted");
    expect(lstatSync(join(runs, "alias.json")).isSymbolicLink()).toBe(true);
    expect((await inHome(home, () => readRun("x")))?.state).toBe("interrupted");
  });

  it("writes the settled run record owner-only, with no temporary file left behind", async () => {
    if (process.platform === "win32") return;
    const home = lookupHome();
    writeRecord(home, "safe", { state: "started" });
    const run = (await inHome(home, () => readRun("safe")))!;
    await inHome(home, () => settleRun(run, settledEnd));
    const runs = join(home, "acp", "runs");
    expect(statSync(join(runs, "safe.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(runs).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
