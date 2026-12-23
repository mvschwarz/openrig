// Herdr in the browser: the team listener is an optional helper of Core's Studio runtime. It starts only while Herdr's own server
// socket is there, one at a time; its exit never ends Studio; it starts again for a new Herdr server, not in a loop for the same
// one; its own leftover socket is cleared and Herdr's never touched; and closing Studio stops it.
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { chmodSync, existsSync, lstatSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServer, type Server } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { startStudioRuntime } from "../src/domain/studio-runtime.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c().catch(() => {}); });

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  return port;
}
const until = async (fn: () => boolean | Promise<boolean>, ms = 5_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await delay(50); }
  return fn();
};
const herdrServer = async (path: string): Promise<Server> => {
  const server = createServer(socket => socket.end());
  await new Promise<void>(resolve => server.listen(path, resolve));
  cleanups.push(() => new Promise(resolve => server.close(() => resolve(undefined))));
  return server;
};

const answers = (path: string) => new Promise<boolean>(resolve => {
  const c = connect(path); c.setTimeout(1000, () => { c.destroy(); resolve(false); });
  c.once("connect", () => { c.destroy(); resolve(true); }); c.once("error", () => resolve(false));
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function studio(teamMode: "stay" | "exit" | "orphan", { teamSocketIs }: { teamSocketIs?: "herdr" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "rt-team-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const uiPort = await freePort(), sdkPort = await freePort();
  const helper = join(dir, "helper.mjs"), config = join(dir, "ui.json"), team = join(dir, "team.mjs"), log = join(dir, "team.log");
  await writeFile(config, JSON.stringify({ port: uiPort }));
  await writeFile(helper, `import http from 'node:http'; import fs from 'node:fs';
    const [flag, value] = process.argv.slice(2);
    const port = flag === '--port' ? Number(value) : JSON.parse(fs.readFileSync(value)).port;
    http.createServer((req, res) => { res.writeHead(200); res.end('ok'); }).listen(port, '127.0.0.1');`);
  // The SDK's start-terminal.mjs stand-in: records each start (and the socket it was given), then stays or ends at once. 'orphan':
  // it starts a child that listens on the listener's socket (as its ttyd does), then ends while that child keeps running.
  await writeFile(team, `import fs from 'node:fs'; import { spawn } from 'node:child_process';
    const entry = { pid: process.pid, args: process.argv.slice(2),
      socket: process.env.STUDIO_TEAM_SOCKET, leftover: fs.existsSync(process.env.STUDIO_TEAM_SOCKET) };
    if (process.env.TEAM_MODE === 'orphan') {
      const child = spawn(process.execPath, ['-e', "require('net').createServer(s => s.end()).listen(process.env.STUDIO_TEAM_SOCKET); setInterval(() => {}, 1000)"],
        { stdio: 'ignore', env: process.env });
      entry.child = child.pid;
      const wait = setInterval(() => { if (fs.existsSync(process.env.STUDIO_TEAM_SOCKET)) {
        clearInterval(wait); fs.appendFileSync(process.env.TEAM_LOG, JSON.stringify(entry) + '\\n'); process.exit(2); } }, 10);
    } else {
      fs.appendFileSync(process.env.TEAM_LOG, JSON.stringify(entry) + '\\n');
      if (process.env.TEAM_MODE === 'stay') setInterval(() => {}, 1000); else process.exit(2);
    }`);
  const herdrSocket = join(dir, "herdr.sock"), teamSocket = teamSocketIs === "herdr" ? herdrSocket : join(dir, "team.sock");
  const errors: Error[] = [];
  const runtime = await startStudioRuntime({ uiEntry: helper, uiConfig: config, uiPort, sdkEntry: helper, sdkPort, studioDir: dir,
    environment: { PATH: process.env.PATH, TEAM_LOG: log, TEAM_MODE: teamMode }, onError: error => errors.push(error), teamCheckMs: 100,
    team: { entry: team, socket: teamSocket, herdrSocket, environment: { STUDIO_TEAM_SOCKET: teamSocket } } });
  cleanups.push(() => runtime.close());
  const starts = async () => existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
  const healthy = async () => (await fetch(runtime.uiUrl + "/healthz")).status === 200;
  return { runtime, dir, herdrSocket, teamSocket, errors, starts, healthy };
}

it("no Herdr server: no team listener, and Studio runs", async () => {
  const s = await studio("stay");
  await delay(500);
  expect(await s.starts()).toEqual([]);
  expect(await s.healthy()).toBe(true);
}, 30_000);

it("Herdr's server there: one team listener, started with 'team' and its own socket, never a second while it runs", async () => {
  const s = await studio("stay");
  await herdrServer(s.herdrSocket);
  expect(await until(async () => (await s.starts()).length === 1)).toBe(true);
  await delay(600);
  const starts = await s.starts();
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ args: ["team"], socket: s.teamSocket });
}, 30_000);

it("a listener that ends at once leaves Studio running, and isn't started again for the same Herdr server; a new one gets one start", async () => {
  const s = await studio("exit");
  const first = await herdrServer(s.herdrSocket);
  expect(await until(async () => (await s.starts()).length === 1)).toBe(true);
  await delay(600);
  expect(await s.starts()).toHaveLength(1);
  expect(await s.healthy()).toBe(true);
  expect(s.errors).toEqual([]);
  // Herdr restarts: a new server socket at the same path.
  await new Promise(resolve => first.close(() => resolve(undefined)));
  await herdrServer(s.herdrSocket);
  expect(await until(async () => (await s.starts()).length === 2)).toBe(true);
  await delay(600);
  expect(await s.starts()).toHaveLength(2);
}, 30_000);

it("a leftover of the listener's own socket is cleared before it starts; Herdr's socket is left alone", async () => {
  const s = await studio("stay");
  // A socket a crashed listener left at its own path: a listener killed outright, so nothing removed its socket file.
  const crashed = spawn(process.execPath, ["-e", `require('net').createServer().listen(${JSON.stringify(s.teamSocket)})`], { stdio: "ignore" });
  expect(await until(() => existsSync(s.teamSocket))).toBe(true);
  crashed.kill("SIGKILL");
  await new Promise(resolve => crashed.once("exit", resolve));
  expect(lstatSync(s.teamSocket).isSocket()).toBe(true);
  const herdr = await herdrServer(s.herdrSocket);
  const before = lstatSync(s.herdrSocket).ino;
  expect(await until(async () => (await s.starts()).length === 1)).toBe(true);
  expect((await s.starts())[0].leftover).toBe(false);
  expect(lstatSync(s.herdrSocket).isSocket()).toBe(true);
  expect(lstatSync(s.herdrSocket).ino).toBe(before);
  expect(herdr.listening).toBe(true);
}, 30_000);

it("a listener socket that is Herdr's own socket is never removed, and no listener starts on it", async () => {
  const s = await studio("stay", { teamSocketIs: "herdr" });
  const herdr = await herdrServer(s.herdrSocket);
  const before = lstatSync(s.herdrSocket).ino;
  await delay(800);
  expect(await s.starts()).toEqual([]);
  expect(lstatSync(s.herdrSocket).ino).toBe(before);
  expect(await answers(s.herdrSocket)).toBe(true);
  expect(herdr.listening).toBe(true);
}, 30_000);

it("a live listener at the listener's path that Studio didn't start is left alone, and no second one starts", async () => {
  const s = await studio("stay");
  const other = createServer(socket => socket.end());
  await new Promise<void>(resolve => other.listen(s.teamSocket, resolve));
  cleanups.push(() => new Promise(resolve => other.close(() => resolve(undefined))));
  const before = lstatSync(s.teamSocket).ino;
  await herdrServer(s.herdrSocket);
  await delay(800);
  expect(await s.starts()).toEqual([]);
  expect(lstatSync(s.teamSocket).ino).toBe(before);
  expect(await answers(s.teamSocket)).toBe(true);
}, 30_000);

// As root a mode-000 socket still connects, so this case needs an ordinary user.
it.skipIf(process.getuid?.() === 0)("a live listener at the listener's path that refuses Studio's connection (permission) is left alone, and nothing starts", async () => {
  const s = await studio("stay");
  const other = createServer(socket => socket.end());
  await new Promise<void>(resolve => other.listen(s.teamSocket, resolve));
  cleanups.push(() => new Promise(resolve => other.close(() => resolve(undefined))));
  chmodSync(s.teamSocket, 0o000);
  const before = lstatSync(s.teamSocket).ino;
  await herdrServer(s.herdrSocket);
  await delay(800);
  expect(await s.starts()).toEqual([]);
  expect(lstatSync(s.teamSocket).ino).toBe(before);
  expect(other.listening).toBe(true);
}, 30_000);

it("a listener that ends while its ttyd lives on: that ttyd is stopped before another starts for a new Herdr, never two", async () => {
  const s = await studio("orphan");
  const first = await herdrServer(s.herdrSocket);
  expect(await until(async () => (await s.starts()).length === 1)).toBe(true);
  const firstChild = (await s.starts())[0].child as number;
  cleanups.push(async () => { try { process.kill(firstChild, "SIGKILL"); } catch { /* gone */ } });
  // Its group is stopped once its root ends: the ttyd stand-in goes too.
  expect(await until(() => !alive(firstChild))).toBe(true);
  await new Promise(resolve => first.close(() => resolve(undefined)));
  await herdrServer(s.herdrSocket);
  expect(await until(async () => (await s.starts()).length === 2)).toBe(true);
  const secondChild = (await s.starts())[1].child as number;
  cleanups.push(async () => { try { process.kill(secondChild, "SIGKILL"); } catch { /* gone */ } });
  expect(alive(firstChild)).toBe(false);
  expect(s.errors).toEqual([]);
  expect(await s.healthy()).toBe(true);
}, 30_000);

// macOS answers EPERM, to signal 0 and to SIGTERM alike, for a group whose members have exited but aren't reaped yet (Linux
// answers success). Stubbing those answers makes the macOS race run anywhere: the ended listener's group is waited for, not left
// "unconfirmed" with Herdr in the browser off.
async function endedListenerAnswersEperm({ sigterm }: { sigterm: boolean }) {
  const real = process.kill.bind(process);
  const eperm = () => Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  let probes = 0, terms = 0;
  const spy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
    if (pid < 0 && signal === 0 && probes < 5) { probes++; throw eperm(); }
    // The SIGTERM still goes; only its answer is EPERM, as when the group's members had already ended.
    if (pid < 0 && signal === "SIGTERM" && sigterm && terms < 1) { terms++; try { real(pid, signal); } catch { /* gone */ } throw eperm(); }
    return real(pid, signal);
  }) as typeof process.kill);
  cleanups.push(async () => spy.mockRestore());
  const s = await studio("orphan");
  const first = await herdrServer(s.herdrSocket);
  expect(await until(async () => (await s.starts()).length === 1)).toBe(true);
  const firstChild = (await s.starts())[0].child as number;
  cleanups.push(async () => { try { process.kill(firstChild, "SIGKILL"); } catch { /* gone */ } });
  expect(await until(() => !alive(firstChild))).toBe(true);
  await new Promise(resolve => first.close(() => resolve(undefined)));
  await herdrServer(s.herdrSocket);
  // Failure would look like: no second start, after "… processes didn't all end (…); Herdr in the browser stays off …".
  expect(await until(async () => (await s.starts()).length === 2)).toBe(true);
  const secondChild = (await s.starts())[1].child as number;
  cleanups.push(async () => { try { process.kill(secondChild, "SIGKILL"); } catch { /* gone */ } });
  expect(probes).toBe(5);
  expect(terms).toBe(sigterm ? 1 : 0);
  await delay(600);
  expect(await s.starts()).toHaveLength(2);
  expect(s.errors).toEqual([]);
}

it("as on macOS, the ended listener's group answers EPERM until it's reaped: it's still stopped, and a new Herdr gets one listener",
  () => endedListenerAnswersEperm({ sigterm: false }), 30_000);

it("as on macOS, its SIGTERM answers EPERM too (the group's members had already ended): it's still stopped, and a new Herdr gets one listener",
  () => endedListenerAnswersEperm({ sigterm: true }), 30_000);

it("closing Studio stops the team listener", async () => {
  const s = await studio("stay");
  await herdrServer(s.herdrSocket);
  expect(await until(async () => (await s.starts()).length === 1)).toBe(true);
  const { pid } = (await s.starts())[0];
  await s.runtime.close();
  expect(await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } })).toBe(true);
}, 30_000);
