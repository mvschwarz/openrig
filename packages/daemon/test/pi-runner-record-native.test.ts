// #5224: the Pi runner's final record with real processes: the real runner and a stand-in Pi, and real kills.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { buildPendingRunnerState, parsePiRunnerState, piSeatPaths, type PiRunnerState } from "../src/adapters/pi-runner-protocol.js";

const RUNNER = fileURLToPath(new URL("../src/adapters/pi-runner.ts", import.meta.url));
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-record-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function wait(probe: () => boolean, detail: () => string = () => "") {
  const until = Date.now() + 20_000;
  while (!probe() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(probe(), detail()).toBe(true);
}

const gone = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

/** Makes the runner's sidecar writes throw: every one, or only the first. */
function failingWrites(dir: string, mode: "all" | "first"): string {
  const file = path.join(dir, "fail-writes.mjs");
  fs.writeFileSync(file, `import fs from "node:fs";
let failed = 0;
for (const name of ["writeFileSync", "openSync", "renameSync"]) {
  const real = fs[name];
  fs[name] = (target, ...rest) => {
    if (String(target).includes("runner-state.json") && (${JSON.stringify(mode)} === "all" || failed++ === 0)) throw new Error("EROFS (test)");
    return real(target, ...rest);
  };
}
`);
  return pathToFileURL(file).href;
}

/** Test controls inside the runner: waits that never end by themselves, and a pane read that fails on SIGUSR2. */
function controls(dir: string, stretch: number[]): string {
  const file = path.join(dir, "controls.mjs");
  fs.writeFileSync(file, `const real = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ${JSON.stringify(stretch)}.includes(ms) ? 600_000 : ms, ...rest);
process.on("SIGUSR2", () => process.stdin.emit("error", Object.assign(new Error("read EIO"), { code: "EIO" })));
`);
  return pathToFileURL(file).href;
}

/** The runner's two bounds: the wait for Pi, and the last resort after it. */
const WAIT_FOR_PI = 5000, LAST_RESORT = 3000;

/** The real runner in front of a stand-in Pi that logs each command and answers every prompt "started". */
function startRunner(options: {
  runtime?: "omp"; preload?: (dir: string) => string; sidecar?: string; launchId?: string;
  args?: string[]; env?: Record<string, string>;
  /** "lingers": Pi outlives the end of its input. "leaves a child": Pi exits while a child of its own holds its output. */
  pi?: "lingers" | "leaves a child" | "missing" | "speaks last";
} = {}) {
  const dir = temp(), bin = path.join(dir, "bin"), log = path.join(dir, "rpc.jsonl"), pidFile = path.join(dir, "agent.pid");
  const runtime = options.runtime ?? "pi";
  const holderFile = path.join(dir, "holder.pid");
  const ending = path.join(dir, "ending"), speak = path.join(dir, "speak");
  const entry = `console.log(JSON.stringify({type:'message_end',entryId:'e-last',message:{role:'assistant',content:[]}}));`;
  fs.mkdirSync(bin);
  if (options.pi !== "missing") fs.writeFileSync(path.join(bin, runtime), `#!${process.execPath}
const fs=require('node:fs');
if(process.argv.includes('--version')){console.log('99.0.0');process.exit(0)}
fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
${options.pi === "lingers" ? "setInterval(()=>{},1000);" : ""}
${options.pi === "leaves a child" ? `const holder=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','ignore'],detached:true});holder.unref();fs.writeFileSync(${JSON.stringify(holderFile)},String(holder.pid));` : ""}
${runtime === "omp" ? "console.log(JSON.stringify({type:'ready'}));" : ""}
${options.pi === "speaks last" ? `process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(ending)},'x');const t=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(speak)}))return;clearInterval(t);${entry}},20);});` : ""}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
const cmd=JSON.parse(line); fs.appendFileSync(${JSON.stringify(log)},line+'\\n');
if(cmd.message==='speak') ${entry}
console.log(JSON.stringify({type:'response',id:cmd.id,success:true,data:cmd.type==='get_state'?{sessionId:'offline',sessionFile:${JSON.stringify(path.join(dir, "session.jsonl"))},isStreaming:false,pendingMessageCount:0}:{disposition:'started'}}));
});
`, { mode: 0o700 });
  const stateRoot = path.join(dir, "state");
  const sidecarPath = piSeatPaths(stateRoot, "fixture").runnerStatePath;
  if (options.sidecar !== undefined) {
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(sidecarPath, options.sidecar);
  }
  const child = spawn(process.execPath, [
    ...(options.preload ? ["--import", options.preload(dir)] : []), "--import", "tsx", RUNNER,
    "--session-name", "fixture", "--state-root", stateRoot, "--cwd", dir, "--launch-id", options.launchId ?? "new-launch",
    ...(runtime === "omp" ? ["--runtime", "omp", "--approval-mode", "always-ask"] : ["--no-approve"]),
    ...(options.args ?? []),
  ], { env: {
    PATH: options.pi === "missing" ? bin : bin + path.delimiter + path.dirname(process.execPath),
    HOME: dir, OPENRIG_HOME: path.join(dir, "home"), ...options.env,
  }, stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", (d) => { output += d; });
  child.stderr!.on("data", (d) => { output += d; });
  cleanups.push(() => {
    child.kill("SIGKILL");
    for (const file of [pidFile, holderFile]) {
      try { process.kill(Number(fs.readFileSync(file, "utf8")), "SIGKILL"); } catch { /* already gone */ }
    }
  });
  const commands = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const sidecar = (): PiRunnerState | null => fs.existsSync(sidecarPath) ? parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8")) : null;
  const started = () => wait(() => commands().some((c) => c.type === "get_state"), () => output);
  const input = async (text: string) => {
    child.stdin!.write(`${text}\n`);
    await wait(() => commands().some((c) => c.message === text), () => output);
  };
  const exited = () => wait(() => gone(child), () => output);
  const ready = async () => { await started(); await wait(() => sidecar()?.ready === true, () => output); };
  const agentPid = () => Number(fs.readFileSync(pidFile, "utf8"));
  const inputEnded = () => wait(() => fs.existsSync(ending), () => output);
  const speakLast = () => fs.writeFileSync(speak, "x");
  return { child, sidecarPath, sidecar, started, ready, agentPid, input, inputEnded, speakLast, exited, commands, output: () => output };
}

/** An earlier launch's record saying its conversation was never used. */
const UNUSED_BEFORE: PiRunnerState = {
  ready: false, launchId: "old-launch", updatedAt: "2026-12-29T00:00:00Z",
  final: { launchId: "old-launch", generation: "g", origin: "fresh", outcome: "unused", signal: "SIGTERM", runnerPid: 1, at: "2026-12-29T00:00:00Z" },
};
/** What the adapter writes over it before it types a launch. */
const PENDING = JSON.stringify(buildPendingRunnerState("new-launch", "2026-12-30T00:00:00Z", UNUSED_BEFORE));

describe.skipIf(process.platform === "win32")("the Pi runner's record, with real processes", () => {
  it("writes final when a seat that took no input gets SIGTERM", async () => {
    const run = startRunner({ sidecar: PENDING });
    await run.started();
    await wait(() => run.sidecar()?.ready === true, run.output);
    run.child.kill("SIGTERM");
    await run.exited();
    expect(run.child.exitCode, run.output()).toBe(0);
    expect(run.sidecar()).toMatchObject({ launchId: "new-launch", final: { launchId: "new-launch", outcome: "unused", signal: "SIGTERM" } });
  }, 30_000);

  it("leaves no final after a SIGKILL that follows used input", async () => {
    const run = startRunner({ sidecar: PENDING });
    await run.started();
    await run.input("hello");
    run.child.kill("SIGKILL");
    await run.exited();
    expect(run.sidecar()!.launchId).toBe("new-launch");
    expect(run.sidecar()!.final).toBeUndefined();
  }, 30_000);

  it.each([
    ["an unused final", JSON.stringify(UNUSED_BEFORE)],
    ["no final", JSON.stringify({ ...UNUSED_BEFORE, final: undefined })],
    ["unparseable text", "{not json"],
  ])("starts Pi and passes input on when every write fails beside a sidecar with %s", async (_name, before) => {
    const prior = parsePiRunnerState(before);
    const run = startRunner({ sidecar: JSON.stringify(buildPendingRunnerState("new-launch", "2026-12-30T00:00:00Z", prior)), preload: (dir) => failingWrites(dir, "all") });
    await run.started();
    await run.input("hello");
    run.child.kill("SIGKILL");
    await run.exited();
    expect(run.sidecar()!.launchId).toBe("new-launch");
    expect(run.sidecar()!.final).toBeUndefined();
  }, 30_000);

  it("publishes its own record, without final, when only its first write fails", async () => {
    const run = startRunner({ sidecar: JSON.stringify(UNUSED_BEFORE), preload: (dir) => failingWrites(dir, "first") });
    await run.started();
    await run.input("hello");
    await wait(() => run.sidecar()?.launchId === "new-launch", run.output);
    run.child.kill("SIGKILL");
    await run.exited();
    expect(run.sidecar()!.final).toBeUndefined();
  }, 30_000);

  it.each([
    ["an unused final", JSON.stringify(UNUSED_BEFORE)],
    ["no final", JSON.stringify({ ...UNUSED_BEFORE, final: undefined })],
    ["unparseable text", "{not json"],
  ])("started by hand, still starts Pi and passes input on beside a sidecar with %s", async (_name, before) => {
    const run = startRunner({ sidecar: before, preload: (dir) => failingWrites(dir, "all") });
    await run.started();
    await run.input("hello");
    expect(run.commands().filter((c) => c.message === "hello")).toHaveLength(1);
  }, 30_000);

  it.each([
    ["before the rename", "rename"],
    ["after the rename and before the folder sync", "folder"],
  ])("a runner killed %s leaves a whole sidecar", async (_name, step) => {
    const dir = temp(), target = path.join(dir, "runner-state.json"), reached = path.join(dir, "reached");
    fs.writeFileSync(target, PENDING);
    const driver = path.join(dir, "driver.mjs");
    fs.writeFileSync(driver, `import fs from "node:fs";
import { spawn } from "node:child_process";
import { installPiStop, writePiRunnerFinalSidecar, RunnerCore } from ${JSON.stringify(pathToFileURL(RUNNER).href)};
const block = () => { fs.writeFileSync(${JSON.stringify(reached)}, "x"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };
const files = { ...fs,
  renameSync: (from, to) => { if (${JSON.stringify(step)} === "rename") block(); fs.renameSync(from, to); },
  fsyncSync: (fd) => { if (${JSON.stringify(step)} === "folder" && fs.fstatSync(fd).isDirectory()) block(); fs.fsyncSync(fd); } };
const core = new RunnerCore({ sendRpc() {}, mirrorLine() {}, mirrorAppend() {}, postActivity() {}, writeSidecar() {}, now: () => "2026-12-30T00:00:00Z" },
  { sessionName: "fixture", launchId: "new-launch", generation: "g" });
const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "pipe", "ignore"] });
child.stdout.resume();
installPiStop({ core, input: process.stdin, output: process.stdout, child, signals: process,
  clock: { setTimeout, clearTimeout }, write: (state) => writePiRunnerFinalSidecar(${JSON.stringify(target)}, state, files),
  onStop() {}, end: (code) => process.exit(code) });
child.once("spawn", () => child.kill("SIGTERM"));
`);
    const child = spawn(process.execPath, ["--import", "tsx", driver], { cwd: path.dirname(path.dirname(RUNNER)), stdio: ["pipe", "ignore", "pipe"] });
    let errors = "";
    child.stderr!.on("data", (d) => { errors += d; });
    cleanups.push(() => { child.kill("SIGKILL"); });
    await wait(() => fs.existsSync(reached), () => errors);
    child.kill("SIGKILL");
    await wait(() => gone(child));
    const after = fs.readFileSync(target, "utf8");
    if (step === "rename") expect(after).toBe(PENDING);
    else expect(parsePiRunnerState(after)).toMatchObject({ launchId: "new-launch", final: { outcome: "unused" }, exited: {} });
  }, 30_000);
});

/** A daemon that answers every post, after `delayMs`, and holds the managed channel's stream open. */
async function fakeDaemon(delayMs = 0) {
  const seen = { streamOpened: false, streamClosed: false, posts: 0, answered: 0 };
  const server = http.createServer((request, response) => {
    request.resume();
    if (request.method === "GET") {
      seen.streamOpened = true;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(": open\n\n");
      response.on("close", () => { seen.streamClosed = true; });
      return;
    }
    // The channel's own posts are abandoned when a stop begins; the ones that report on the seat are waited for.
    if (!request.url!.includes("runner-channel")) {
      seen.posts += 1;
      response.on("finish", () => { seen.answered += 1; });
    }
    setTimeout(() => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); }, delayMs);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const env = {
    OPENRIG_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    OPENRIG_ACTIVITY_HOOK_TOKEN: "oag_test", OPENRIG_RUN_ID: "new-launch",
  };
  return { seen, env };
}

// The runner's own wiring of the stop, which only a real runner has.
describe.skipIf(process.platform === "win32")("the Pi runner's stop, as the runner wires it", () => {
  it.each([["--session", "resume"], ["--fork", "fork"]])("records a launch with %s as a %s, and so as used", async (flag, origin) => {
    const run = startRunner({ args: [flag, path.join(temp(), "earlier.jsonl")] });
    await run.ready();
    run.child.kill("SIGTERM");
    await run.exited();
    expect(run.sidecar()!.final, run.output()).toMatchObject({ origin, outcome: "used" });
  }, 30_000);

  it("keeps the runner's recovery record in the last write", async () => {
    const run = startRunner({ sidecar: PENDING });
    await run.ready();
    await wait(() => run.sidecar()?.recovery !== undefined, run.output);
    const agent = run.agentPid();
    run.child.kill("SIGTERM");
    await run.exited();
    expect(run.sidecar()!.final).toBeDefined();
    expect(run.sidecar()!.recovery).toEqual({ port: expect.any(Number), pid: run.child.pid, childPid: agent });
  }, 30_000);

  it("ends by itself after a clean stop, with its pane input still open and no wait left running", async () => {
    const run = startRunner({ preload: (dir) => controls(dir, [WAIT_FOR_PI, LAST_RESORT]) });
    await run.ready();
    run.child.kill("SIGTERM");
    await run.exited();
    expect(run.child.exitCode, run.output()).toBe(0);
    expect(run.sidecar()!.final).toBeDefined();
  }, 30_000);

  it("leaves a newer launch's sidecar alone when Pi's last words arrive during the stop", async () => {
    const run = startRunner({ sidecar: PENDING, pi: "speaks last" });
    await run.ready();
    await wait(() => run.sidecar()?.recovery !== undefined, run.output);
    run.child.kill("SIGTERM");
    await run.inputEnded();
    const newer = JSON.stringify({ ready: false, launchId: "newer-launch", updatedAt: "2027-01-01T00:00:00Z" });
    fs.writeFileSync(run.sidecarPath, newer);
    run.speakLast();
    await run.exited();
    expect(fs.readFileSync(run.sidecarPath, "utf8"), run.output()).toBe(newer);
    expect(fs.readdirSync(path.dirname(run.sidecarPath)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  }, 30_000);

  it("writes the entry id of Pi's last words during the stop into its own sidecar, then final", async () => {
    const run = startRunner({ sidecar: PENDING, pi: "speaks last" });
    await run.ready();
    run.child.kill("SIGTERM");
    await run.inputEnded();
    run.speakLast();
    await run.exited();
    expect(run.sidecar(), run.output()).toMatchObject({ lastEntryId: "e-last", final: { launchId: "new-launch" } });
  }, 30_000);

  it("writes a removed sidecar again while no stop has begun", async () => {
    const run = startRunner({ sidecar: PENDING });
    await run.ready();
    await wait(() => run.sidecar()?.recovery !== undefined, run.output);
    fs.rmSync(run.sidecarPath);
    await run.input("speak");
    await wait(() => run.sidecar()?.lastEntryId === "e-last", run.output);
  }, 30_000);

  it("ends at once on a repeated SIGTERM", async () => {
    const run = startRunner({ pi: "lingers", preload: (dir) => controls(dir, [WAIT_FOR_PI, LAST_RESORT]) });
    await run.ready();
    run.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(gone(run.child), run.output()).toBe(false);
    run.child.kill("SIGTERM");
    await run.exited();
    expect(run.child.exitCode, run.output()).toBe(1);
    expect(run.sidecar()!.final).toBeUndefined();
  }, 30_000);

  it("gives up on a Pi that outlives its input, writing no final, and ends", async () => {
    const run = startRunner({ pi: "lingers" });
    await run.ready();
    run.child.kill("SIGTERM");
    await run.exited();
    expect(run.child.exitCode, run.output()).toBe(0);
    expect(run.sidecar()!.final).toBeUndefined();
  }, 30_000);

  it("writes exited alone, and ends, when Pi is gone and its output is still held open", async () => {
    const run = startRunner({ pi: "leaves a child", preload: (dir) => controls(dir, [LAST_RESORT]) });
    await run.ready();
    run.child.kill("SIGTERM");
    await run.exited();
    expect(run.sidecar(), run.output()).toMatchObject({ exited: { code: 0 } });
    expect(run.sidecar()!.final).toBeUndefined();
  }, 30_000);

  it("reads no more pane input once a stop has begun", async () => {
    const run = startRunner({ pi: "lingers", preload: (dir) => controls(dir, [WAIT_FOR_PI, LAST_RESORT]) });
    await run.ready();
    run.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 500));
    run.child.stdin!.write("typed after the stop\n");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(run.output()).not.toContain("typed after the stop");
  }, 30_000);

  it("closes the managed channel as soon as a stop begins, while Pi is still running", async () => {
    const daemon = await fakeDaemon();
    const run = startRunner({ pi: "lingers", env: daemon.env, preload: (dir) => controls(dir, [WAIT_FOR_PI, LAST_RESORT]) });
    await run.ready();
    await wait(() => daemon.seen.streamOpened, run.output);
    expect(daemon.seen.streamClosed).toBe(false);
    run.child.kill("SIGTERM");
    await wait(() => daemon.seen.streamClosed, run.output);
    expect(gone(run.child)).toBe(false);
  }, 30_000);

  it("lets a post already on its way finish before it ends", async () => {
    const daemon = await fakeDaemon(500);
    const run = startRunner({ env: daemon.env, preload: (dir) => controls(dir, [LAST_RESORT]) });
    await run.ready();
    run.child.kill("SIGTERM");
    await run.exited();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(daemon.seen.posts).toBeGreaterThan(0);
    expect(daemon.seen.answered).toBe(daemon.seen.posts);
  }, 30_000);

  it("treats a failed pane read as the end of the launch, not as a crash", async () => {
    const run = startRunner({ preload: (dir) => controls(dir, []) });
    await run.ready();
    run.child.kill("SIGUSR2");
    await run.exited();
    expect(run.child.exitCode, run.output()).toBe(0);
    expect(run.sidecar()!.final).toMatchObject({ signal: "pane-input-error", outcome: "unused" });
  }, 30_000);

  // A program that passes the launch's checks and still can't be started: its interpreter is missing.
  it.each([
    ["no pi on the path", undefined, "failed to spawn pi: "],
    ["a --command that can't start", "--command", "failed to spawn PROGRAM: "],
    ["a launch wrapper that can't start", "--launch-wrapper-arg", "failed to spawn launch_wrapper (PROGRAM): "],
  ])("names what it couldn't start with %s", async (_name, flag, said) => {
    const program = path.join(temp(), "broken");
    fs.writeFileSync(program, "#!/nonexistent/interpreter\n", { mode: 0o700 });
    // A wrapper starts Pi, so Pi itself must be there for the launch to get as far as the wrapper.
    const run = startRunner({ pi: flag === "--launch-wrapper-arg" ? undefined : "missing", args: flag ? [flag, program] : [] });
    await run.exited();
    expect(run.output()).toContain(said.replace("PROGRAM", program));
    expect(run.child.exitCode).toBe(127);
    expect(run.sidecar()).toMatchObject({ exited: { code: 127 } });
    expect(run.sidecar()!.final).toBeUndefined();
  }, 30_000);
});

// An OMP runner keeps what it did before the record existed.
describe.skipIf(process.platform === "win32")("the OMP runner's stop is unchanged", () => {
  it.each(["SIGTERM", "SIGHUP"] as const)("ends by %s itself and writes no final", async (signal) => {
    const run = startRunner({ runtime: "omp" });
    await run.started();
    run.child.kill(signal);
    await run.exited();
    expect(run.child.signalCode, run.output()).toBe(signal);
    expect(run.sidecar()).not.toHaveProperty("final");
  }, 30_000);

  it("keeps running when its pane input ends", async () => {
    const run = startRunner({ runtime: "omp" });
    await run.started();
    run.child.stdin!.end();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(gone(run.child), run.output()).toBe(false);
    expect(run.sidecar()).not.toHaveProperty("final");
  }, 30_000);
});
