import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { sweepStaleTmuxServers } from "../../../test/tmux-fixture-sweep.js";
import { CHECK, check, hasTmux, stopLiveChecks } from "./helpers/runner-conformance.js";

// The check runs each runner in a private tmux server, which outlives the check unless the check ends it. A test that
// times out, or a run that's stopped, ends the check by signal; the server and every runner in it must end with it.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const panes = async (socket: string): Promise<number[]> => {
  try { return (await promisify(execFile)("tmux", ["-L", socket, "list-panes", "-a", "-F", "#{pane_pid}"])).stdout.trim().split("\n").map(Number); }
  catch { return []; }
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(ok: () => Promise<boolean> | boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await ok()) return true; await sleep(100); }
  return false;
}
// A runner that never opens a conversation, so the check is still waiting on it when it's stopped.
const HANGING = `${JSON.stringify(process.execPath)} -e 'setInterval(() => {}, 1000)' {agent}`;

describe.skipIf(!hasTmux || process.platform === "win32")("runner conformance check teardown", () => {
  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("a check ended by %s leaves no tmux server or runner behind", async (signal) => {
    const child = spawn(process.execPath, [CHECK, "--runner", HANGING, "--name", "minimal", "--cases", "1", "--launch-wait-ms", "60000"], { stdio: "ignore" });
    const socket = `openrig-runner-check-${child.pid}`;
    let pids: number[] = [];
    try {
      expect(await until(async () => (pids = await panes(socket)).length > 0)).toBe(true);
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill(signal);
      await exited;
      expect(await until(async () => (await panes(socket)).length === 0 && !pids.some(alive))).toBe(true);
    } finally {
      child.kill("SIGKILL");
      spawnSync("tmux", ["-L", socket, "kill-server"]);
    }
  });

  // A stopped run signals the check's process group, and the helper signals it again while it's still cleaning up.
  it("a second signal doesn't cut the check's own cleanup short", async () => {
    const bin = mkdtempSync(join(tmpdir(), "slow-tmux-"));
    const real = execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "tmux"), `#!/bin/sh\ncase "$*" in *kill-server*) sleep 1; kill -0 $PPID 2>/dev/null || exit 0;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const child = spawn(process.execPath, [CHECK, "--runner", HANGING, "--name", "minimal", "--cases", "1", "--launch-wait-ms", "60000"],
      { stdio: "ignore", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    const socket = `openrig-runner-check-${child.pid}`;
    let pids: number[] = [];
    try {
      expect(await until(async () => (pids = await panes(socket)).length > 0)).toBe(true);
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await sleep(300);
      child.kill("SIGTERM");
      await exited;
      expect(await until(async () => (await panes(socket)).length === 0 && !pids.some(alive), 3_000)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      spawnSync("tmux", ["-L", socket, "kill-server"]);
      rmSync(bin, { recursive: true, force: true });
    }
  });

  // A stubborn agent ignores the hangup, so a stop that lands while its launch is still starting has to end it.
  it.each([
    ["is about to reach the server", [], `touch "$MARK"; sleep 1; 'TMUX_BIN' "$@"`],
    ["has started its agent and not returned", [], `'TMUX_BIN' "$@"; sleep 1; touch "$MARK"; sleep 1`],
    ["reaches the server long after the stop, with its files kept", ["--keep"], `touch "$MARK"; sleep 6; 'TMUX_BIN' "$@"`],
  ])("a check stopped while a launch %s leaves no agent behind", async (_when, args, launch) => {
    const bin = mkdtempSync(join(tmpdir(), "slow-tmux-"));
    const mark = join(bin, "mark");
    const real = execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();
    // The first mark says where the launch is when the check is stopped, the second that tmux has had its call.
    const script = `${launch.replaceAll("TMUX_BIN", real)}; touch "$MARK.ran"`;
    writeFileSync(join(bin, "tmux"), `#!/bin/sh\nMARK='${mark}'\ncase "$*" in *new-session*) ${script};; *) exec '${real}' "$@";; esac\n`, { mode: 0o755 });
    // The check gets its own temp folder, so the agent looked for below can't be another check's.
    const child = spawn(process.execPath, [CHECK, "--runner", "{agent}", "--name", "minimal", "--cases", "7c", "--launch-wait-ms", "60000", ...args],
      { stdio: "ignore", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: bin } });
    const agents = () => spawnSync("pgrep", ["-f", `${basename(bin)}/runner-check-7c-.*scenario.json`], { encoding: "utf8" })
      .stdout.split("\n").filter(Boolean).map(Number);
    const socket = `openrig-runner-check-${child.pid}`;
    let pids: number[] = [];
    try {
      expect(await until(() => existsSync(mark))).toBe(true);
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
      expect(await until(() => existsSync(`${mark}.ran`))).toBe(true);
      await sleep(1500);
      pids = await panes(socket);
      expect(pids).toEqual([]);
      expect(agents()).toEqual([]);
    } finally {
      child.kill("SIGKILL");
      for (const pid of [...await panes(socket), ...agents()]) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      spawnSync("tmux", ["-L", socket, "kill-server"]);
      rmSync(bin, { recursive: true, force: true });
    }
  }, 30_000);

  it("stopping live checks ends a check a test left running", async () => {
    const running = check(["--cases", "1", "--launch-wait-ms", "60000"], "", [], 90_000, undefined, "exec sleep 60 # ");
    const rejected = expect(running).rejects.toThrow("didn't report");
    await sleep(1000);
    await stopLiveChecks();
    await rejected;
  });

  // The agent log is the agent's own word for its pid, and a pid can be another process's by the time a stop lands.
  it("a stop signals no logged pid it hasn't identified, and a bad agent log doesn't keep the server from ending", async () => {
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    // Logs a started event naming the bystander, after a line that isn't JSON, then never opens a conversation.
    const runner = `/bin/sh -c 'echo not-json >> ../agent.jsonl; echo \'{"dir":"event","event":"started","pid":${bystander.pid}}\' >> ../agent.jsonl; exec sleep 60' # {agent}`;
    const child = spawn(process.execPath, [CHECK, "--runner", runner, "--name", "minimal", "--cases", "7c", "--launch-wait-ms", "60000"], { stdio: "ignore" });
    const socket = `openrig-runner-check-${child.pid}`;
    let pids: number[] = [];
    try {
      expect(await until(async () => (pids = await panes(socket)).length > 0)).toBe(true);
      await sleep(1000);
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
      expect(await until(async () => (await panes(socket)).length === 0 && !pids.some(alive))).toBe(true);
      expect(alive(bystander.pid!)).toBe(true);
    } finally {
      bystander.kill("SIGKILL");
      child.kill("SIGKILL");
      spawnSync("tmux", ["-L", socket, "kill-server"]);
    }
  });

  // The pid an agent logs can be another process's by the time the check reads it: only one in the launch's own pane is the agent.
  it("a check that reaches its shutdown case signals no logged pid that isn't in the launch's own pane", async () => {
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    // The log names the bystander first; the real (stubborn) agent then starts, so the launch is ready and the case runs.
    const prefix = `echo '{"dir":"event","event":"started","pid":${bystander.pid}}' >> ../agent.jsonl; exec `;
    try {
      const { report } = await check(["--cases", "7c"], "", [], 90_000, undefined, prefix);
      expect(JSON.stringify(report)).toContain("couldn't be identified");
      expect(alive(bystander.pid!)).toBe(true);
    } finally { bystander.kill("SIGKILL"); }
  }, 90_000);

  // The stubborn agent a 7c launch left, found by its scenario file in the check's own temp folder.
  const stubbornAgents = (bin: string) => spawnSync("pgrep", ["-f", `${basename(bin)}/runner-check-7c-.*scenario.json`], { encoding: "utf8" })
    .stdout.split("\n").filter(Boolean).map(Number);
  // pgrep finds an agent before it has loaded, when a hangup still ends it. Its "started" line says it now ignores one.
  const readyAgents = (bin: string) => stubbornAgents(bin).filter((pid) => readdirSync(bin).some((name) => {
    const log = join(bin, name, "agent.jsonl");
    return existsSync(log) && readFileSync(log, "utf8").includes(`"event":"started","pid":${pid},`);
  }));
  const withShimmedPs = async (shim: (real: string, counter: string) => string, run: (env: NodeJS.ProcessEnv, bin: string) => Promise<void>) => {
    const bin = mkdtempSync(join(tmpdir(), "ps-shim-"));
    const real = execFileSync("/bin/sh", ["-c", "command -v ps"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "ps"), shim(real, join(bin, "count")), { mode: 0o755 });
    try { await run({ ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: bin }, bin); }
    finally {
      for (const pid of stubbornAgents(bin)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      rmSync(bin, { recursive: true, force: true });
    }
  };
  // The agent logs a pid that isn't in its pane, so it stays unidentified and the check falls back to the pane's group.
  const unidentified = (bystander: number) => `echo '{"dir":"event","event":"started","pid":${bystander}}' >> ../agent.jsonl; exec `;

  // The pane's group number is saved before the stop, and by the time it's signalled it can be another group's.
  it("7c doesn't signal a saved process group that no longer reads as the launch's own", () => withShimmedPs(
    // The first group listing is the real one; every later one shows a different process in its place.
    (real, counter) => `#!/bin/sh\ncase "$*" in *-axo*) n=$(cat '${counter}' 2>/dev/null || echo 0); echo $((n+1)) > '${counter}'; if [ "$n" -ge 1 ]; then echo '    1 99999 Thu Jan  1 00:00:00 1970'; exit 0; fi;; esac\nexec '${real}' "$@"\n`,
    async (env, bin) => {
      const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      try {
        const { report } = await check(["--cases", "7c"], " --break leave-agent", [], 90_000, env, unidentified(bystander.pid!));
        const result = report.results.find((r) => r.id === "7c")!;
        expect(result.status).toBe("advisory");
        expect(result.met).toBe(false);
        expect(stubbornAgents(bin).length).toBeGreaterThan(0); // the group wasn't signalled
      } finally { bystander.kill("SIGKILL"); }
    }), 90_000);

  it("7c still ends the pane's group while it reads as the launch's own", () => withShimmedPs(
    (real) => `#!/bin/sh\nexec '${real}' "$@"\n`,
    async (env, bin) => {
      const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      try {
        await check(["--cases", "7c"], " --break leave-agent", [], 90_000, env, unidentified(bystander.pid!));
        expect(await until(() => stubbornAgents(bin).length === 0, 5_000)).toBe(true);
        expect(alive(bystander.pid!)).toBe(true);
      } finally { bystander.kill("SIGKILL"); }
    }), 90_000);

  // A `ps` that fails proves nothing: an agent whose identity can't be read isn't one that has ended.
  it("7c reports an agent it can't read after identifying it as unresolved, signals nothing and keeps the launch files", () => withShimmedPs(
    // The first start read (the one that identifies the agent) is the real one; every later read fails. The group listing is a different read and isn't counted.
    (real, counter) => `#!/bin/sh\ncase "$*" in *-axo*) ;; *lstart=*) n=$(cat '${counter}' 2>/dev/null || echo 0); echo $((n+1)) > '${counter}'; if [ "$n" -ge 1 ]; then exit 2; fi;; esac\nexec '${real}' "$@"\n`,
    async (env, bin) => {
      const { report } = await check(["--cases", "7c"], " --break leave-agent", [], 90_000, env);
      const result = report.results.find((r) => r.id === "7c")! as typeof report.results[number] & { unresolved?: string };
      expect(result.status).toBe("advisory");
      expect(result.met).toBe(false);
      expect(result.unresolved).toMatch(/identity couldn't be read/);
      expect(stubbornAgents(bin).length).toBeGreaterThan(0); // nothing was signalled
      expect(readdirSync(bin).some((name) => name.startsWith("runner-check-7c-"))).toBe(true); // the launch files stay
    }), 90_000);

  // A stop can land while 7c is still waiting on an agent whose identity can't be read; that agent isn't confirmed ended either.
  it("a check stopped during 7c's wait on an unreadable agent keeps that launch's files and signals nothing", () => withShimmedPs(
    (real, counter) => `#!/bin/sh\ncase "$*" in *-axo*) ;; *lstart=*) n=$(cat '${counter}' 2>/dev/null || echo 0); echo $((n+1)) > '${counter}'; if [ "$n" -ge 1 ]; then exit 2; fi;; esac\nexec '${real}' "$@"\n`,
    async (env, bin) => {
      const runner = `${JSON.stringify(process.execPath)} ${JSON.stringify(join(__dirname, "fixtures/runner-conformance/minimal-acp-runner.mjs"))} --agent {agent} --break leave-agent`;
      const child = spawn(process.execPath, [CHECK, "--runner", runner, "--name", "minimal", "--cases", "7c"], { stdio: "ignore", env });
      try {
        expect(await until(() => readyAgents(bin).length > 0, 30_000)).toBe(true);
        await sleep(1500); // the agent is identified and the wait on it has begun
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
        expect(stubbornAgents(bin).length).toBeGreaterThan(0); // nothing was signalled
        expect(readdirSync(bin).some((name) => name.startsWith("runner-check-7c-"))).toBe(true); // the launch files stay
      } finally { child.kill("SIGKILL"); spawnSync("tmux", ["-L", `openrig-runner-check-${child.pid}`, "kill-server"]); }
    }), 90_000);

  // A read that fails now and succeeds next must not split the decisions: the agent is either signalled and its files
  // removed, or left alone and its files kept, never left running with its records deleted.
  it("a check stopped while an agent's identity reads inconsistently never leaves it running without its launch files", () => withShimmedPs(
    // After the identifying read, every other start read fails.
    (real, counter) => `#!/bin/sh\ncase "$*" in *-axo*) ;; *lstart=*) n=$(cat '${counter}' 2>/dev/null || echo 0); echo $((n+1)) > '${counter}'; if [ "$n" -ge 1 ] && [ $((n%2)) -eq 1 ]; then exit 2; fi;; esac\nexec '${real}' "$@"\n`,
    async (env, bin) => {
      const runner = `${JSON.stringify(process.execPath)} ${JSON.stringify(join(__dirname, "fixtures/runner-conformance/minimal-acp-runner.mjs"))} --agent {agent} --break leave-agent`;
      const child = spawn(process.execPath, [CHECK, "--runner", runner, "--name", "minimal", "--cases", "7c"], { stdio: "ignore", env });
      try {
        expect(await until(() => readyAgents(bin).length > 0, 30_000)).toBe(true);
        await sleep(1500);
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
        await sleep(500);
        const running = stubbornAgents(bin).length > 0;
        const kept = readdirSync(bin).some((name) => name.startsWith("runner-check-7c-"));
        expect(running).toBe(kept);
      } finally { child.kill("SIGKILL"); spawnSync("tmux", ["-L", `openrig-runner-check-${child.pid}`, "kill-server"]); }
    }), 90_000);

  // A stop signals a pane's group by the identity recorded at launch, not by whoever leads that number when the stop lands.
  // The agent logs a pid outside its pane, so 7c is still waiting to identify it (2 s) when the stop arrives.
  const stopDuring7c = (env: NodeJS.ProcessEnv, bin: string, bystander: number, extra: string[] = []) => {
    const runner = `${unidentified(bystander)}${JSON.stringify(process.execPath)} ${JSON.stringify(join(__dirname, "fixtures/runner-conformance/minimal-acp-runner.mjs"))} --agent {agent} --break leave-agent`;
    return { child: spawn(process.execPath, [CHECK, "--runner", runner, "--name", "minimal", "--cases", "7c", ...extra], { stdio: "ignore", env }), bin };
  };
  it("a check stopped while the pane's saved group reads as another group's signals nothing", () => withShimmedPs(
    // The first group listing is the real one; every later one shows a different process in the group's place.
    (real, counter) => `#!/bin/sh\ncase "$*" in *-axo*) n=$(cat '${counter}' 2>/dev/null || echo 0); echo $((n+1)) > '${counter}'; if [ "$n" -ge 1 ]; then echo '    1 99999 Thu Jan  1 00:00:00 1970'; exit 0; fi;; esac\nexec '${real}' "$@"\n`,
    async (env, bin) => {
      const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      const { child } = stopDuring7c(env, bin, bystander.pid!, ["--keep"]); // --keep: the agent can only end by being signalled, not by its files going
      try {
        expect(await until(() => readyAgents(bin).length > 0, 30_000)).toBe(true);
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
        await sleep(500);
        expect(stubbornAgents(bin).length).toBeGreaterThan(0); // the group wasn't signalled
      } finally { child.kill("SIGKILL"); bystander.kill("SIGKILL"); spawnSync("tmux", ["-L", `openrig-runner-check-${child.pid}`, "kill-server"]); }
    }), 90_000);

  it("a check stopped while the pane's saved group can't be read signals nothing and keeps the launch files", () => withShimmedPs(
    (real, counter) => `#!/bin/sh\ncase "$*" in *-axo*) n=$(cat '${counter}' 2>/dev/null || echo 0); echo $((n+1)) > '${counter}'; if [ "$n" -ge 1 ]; then exit 2; fi;; esac\nexec '${real}' "$@"\n`,
    async (env, bin) => {
      const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      const { child } = stopDuring7c(env, bin, bystander.pid!);
      try {
        expect(await until(() => readyAgents(bin).length > 0, 30_000)).toBe(true);
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
        await sleep(500);
        expect(stubbornAgents(bin).length).toBeGreaterThan(0);
        expect(readdirSync(bin).some((name) => name.startsWith("runner-check-7c-"))).toBe(true);
      } finally { child.kill("SIGKILL"); bystander.kill("SIGKILL"); spawnSync("tmux", ["-L", `openrig-runner-check-${child.pid}`, "kill-server"]); }
    }), 90_000);

  // An agent outside the pane's process group is observed, never signalled.
  type Shutdown = { status: string; met?: boolean; unresolved?: string; checks: Array<{ detail?: string }> };
  it("7c credits a detached agent that ended", async () => {
    const { report } = await check(["--cases", "7c"], " --detach-agent");
    const result = report.results.find((r) => r.id === "7c")! as unknown as Shutdown;
    expect(result).toMatchObject({ status: "advisory", met: true });
    expect(result.unresolved).toBeUndefined();
  }, 90_000);

  it("7c reports a detached agent that's still running, signals nothing of it and keeps the launch files", () => withShimmedPs(
    (real) => `#!/bin/sh\nexec '${real}' "$@"\n`,
    async (env, bin) => {
      const { report } = await check(["--cases", "7c"], " --detach-agent --break leave-agent", [], 90_000, env);
      const result = report.results.find((r) => r.id === "7c")! as unknown as Shutdown;
      expect(result).toMatchObject({ status: "advisory", met: false });
      expect(result.checks.map((each) => each.detail).join()).toMatch(/still running/);
      expect(result.unresolved).toMatch(/still running/);
      expect(stubbornAgents(bin).length).toBeGreaterThan(0);
      expect(readdirSync(bin).some((name) => name.startsWith("runner-check-7c-"))).toBe(true);
    }), 90_000);

  it("7c still counts an agent known to be gone as ended", async () => {
    const { report } = await check(["--cases", "7c"]);
    const result = report.results.find((r) => r.id === "7c")! as typeof report.results[number] & { unresolved?: string };
    expect(result.status).toBe("advisory");
    expect(result.met).toBe(true);
    expect(result.unresolved).toBeUndefined();
  }, 90_000);

  // A tmux that stalls at shutdown mustn't leave the check stuck.
  it("a check stopped while tmux stalls still ends, within its bounds", async () => {
    const bin = mkdtempSync(join(tmpdir(), "stalled-tmux-"));
    const real = execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "tmux"), `#!/bin/sh\ncase "$*" in *list-panes*|*kill-server*) exec sleep 60;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const child = spawn(process.execPath, [CHECK, "--runner", HANGING, "--name", "minimal", "--cases", "1", "--launch-wait-ms", "60000"],
      { stdio: "ignore", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    const socket = `openrig-runner-check-${child.pid}`;
    try {
      expect(await until(async () => (await panes(socket)).length > 0)).toBe(true);
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      expect(await Promise.race([exited.then(() => "exited"), sleep(9_000).then(() => "stuck")])).toBe("exited");
    } finally {
      child.kill("SIGKILL");
      spawnSync("tmux", ["-L", socket, "kill-server"]);
      rmSync(bin, { recursive: true, force: true });
    }
  }, 30_000);

  it("stopping live checks kills a check that won't end", async () => {
    const bin = mkdtempSync(join(tmpdir(), "stuck-check-"));
    // Runs ahead of the check's own handler and never returns, as a check stuck in shutdown would.
    const preload = join(bin, "stuck.cjs");
    writeFileSync(preload, `process.on("SIGTERM", () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); });`);
    try {
      const running = check(["--cases", "1", "--launch-wait-ms", "60000"], "", ["-r", preload], 90_000, undefined, "exec sleep 60 # ");
      const rejected = expect(running).rejects.toThrow();
      await sleep(1000);
      const started = Date.now();
      await stopLiveChecks(1_500);
      expect(Date.now() - started).toBeLessThan(8_000);
      await rejected;
    } finally {
      sweepStaleTmuxServers(); // the killed check couldn't end its server: the next test setup's sweep does, and so does this
      rmSync(bin, { recursive: true, force: true });
    }
  }, 90_000); // the sweep ends the servers of every check this stops, at a couple of seconds each
});
