import { afterEach, expect, it } from "vitest";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { chmodSync, existsSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { startStudioRuntime } from "../src/domain/studio-runtime.js";

// Herdr in Studio: when a person asks for it and Herdr isn't running, Studio starts Herdr's own server (the CLI the team plan found and
// checked), on that ask only, and the team listener starts as soon as Herdr's socket is there, not at its next regular check.

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c().catch(() => {}); });

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}
const until = async (check: () => Promise<boolean> | boolean, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await delay(50)) if (await check()) return true;
  return false;
};

async function studio({ digest }: { digest?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "rt-herdr-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const uiPort = await freePort(), sdkPort = await freePort();
  const helper = join(dir, "helper.mjs"), config = join(dir, "ui.json"), team = join(dir, "team.mjs"), log = join(dir, "team.log");
  const herdr = join(dir, "herdr"), herdrLog = join(dir, "herdr.log"), herdrSocket = join(dir, "herdr.sock"), teamSocket = join(dir, "team.sock");
  await writeFile(config, JSON.stringify({ port: uiPort }));
  await writeFile(helper, `import http from 'node:http'; import fs from 'node:fs';
    const [flag, value] = process.argv.slice(2);
    const port = flag === '--port' ? Number(value) : JSON.parse(fs.readFileSync(value)).port;
    http.createServer((req, res) => { res.writeHead(200); res.end('ok'); }).listen(port, '127.0.0.1');`);
  await writeFile(team, `import fs from 'node:fs';
    fs.appendFileSync(process.env.TEAM_LOG, JSON.stringify({ args: process.argv.slice(2) }) + '\\n'); setInterval(() => {}, 1000);`);
  // Herdr's CLI stand-in: 'server' records itself and listens on Herdr's socket, as Herdr's server does.
  await writeFile(herdr, `#!${process.execPath}
    const fs = require('node:fs'); const net = require('node:net');
    const seen = Object.fromEntries(['PATH', 'HOME', 'HERDR_SOCKET_PATH', 'OPENRIG_TEST_SECRET'].map(k => [k, process.env[k] ?? null]));
    fs.appendFileSync(${JSON.stringify(herdrLog)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: seen }) + '\\n');
    if (process.argv[2] === 'server') { setTimeout(() => net.createServer(s => s.end()).listen(process.env.HERDR_SOCKET_PATH), 300); setInterval(() => {}, 1000); }`);
  chmodSync(herdr, 0o755);
  const sha = createHash("sha256").update(await readFile(herdr)).digest("hex");
  const runtime = await startStudioRuntime({ uiEntry: helper, uiConfig: config, uiPort, sdkEntry: helper, sdkPort, studioDir: dir,
    environment: { PATH: process.env.PATH, HOME: dir, TEAM_LOG: log, OPENRIG_TEST_SECRET: "not-for-herdr" }, onError: () => {}, teamCheckMs: 60_000,
    team: { entry: team, socket: teamSocket, herdrSocket,
      environment: { STUDIO_TEAM_SOCKET: teamSocket, STUDIO_HERDR_BIN: herdr, STUDIO_HERDR_SHA256: digest ?? sha, HERDR_SOCKET_PATH: herdrSocket } } });
  cleanups.push(() => runtime.close());
  const herdrRuns = async () => existsSync(herdrLog) ? (await readFile(herdrLog, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
  // The stand-in server is detached, as Herdr's is: end it after the test.
  cleanups.push(async () => { for (const r of await herdrRuns()) { try { process.kill(r.pid); } catch { /* gone */ } } });
  const starts = async () => existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").filter(Boolean) : [];
  return { runtime, herdrSocket, herdrRuns, starts, dir };
}

it("asked while Herdr isn't running: Herdr's own server starts, and the team listener follows as soon as its socket is there", async () => {
  const s = await studio();
  expect(s.runtime.herdr.state()).toEqual({ available: true, running: false });
  await delay(300);
  expect(await s.herdrRuns()).toEqual([]);   // Core never starts Herdr by itself
  expect(await s.runtime.herdr.start()).toEqual({ ok: true, started: true });
  expect(await until(() => existsSync(s.herdrSocket) && lstatSync(s.herdrSocket).isSocket())).toBe(true);
  expect((await s.herdrRuns()).map(r => r.args)).toEqual([["server"]]);
  // Not at the listener's 60 s check: within a few seconds of the socket.
  expect(await until(async () => (await s.starts()).length === 1, 5000)).toBe(true);
  expect(s.runtime.herdr.state()).toEqual({ available: true, running: true });
  // Asked again while it runs: nothing else is started.
  expect(await s.runtime.herdr.start()).toEqual({ ok: true, started: false });
  expect(await s.herdrRuns()).toHaveLength(1);
}, 30_000);

// Walked with Herdr 0.9.5: Herdr started with only the team plan's six variables had no PATH or HOME, so the panes
// it opened were bare shells: an agent's terminal never attached (the open said "Core didn't answer"), and the person's own panes in that
// server, which outlives Studio, had no PATH either.
it("the Herdr it starts has the person's PATH and HOME and Herdr's socket, never the rest of Studio's environment", async () => {
  const s = await studio();
  expect(await s.runtime.herdr.start()).toEqual({ ok: true, started: true });
  expect(await until(async () => (await s.herdrRuns()).length === 1)).toBe(true);
  const [run] = await s.herdrRuns();
  expect(run.env).toEqual({ PATH: process.env.PATH, HOME: s.dir, HERDR_SOCKET_PATH: s.herdrSocket, OPENRIG_TEST_SECRET: null });
});

it("asked again while Herdr is still coming up (a retry, a second viewer): one server, never a second spawn", async () => {
  const s = await studio();
  const [a, b] = await Promise.all([s.runtime.herdr.start(), s.runtime.herdr.start()]);
  expect([a, b]).toContainEqual({ ok: true, started: true });
  expect(await s.runtime.herdr.start()).toEqual({ ok: true, started: false });   // still before the socket
  expect(await until(() => existsSync(s.herdrSocket) && lstatSync(s.herdrSocket).isSocket())).toBe(true);
  await delay(300);
  expect((await s.herdrRuns()).map(r => r.args)).toEqual([["server"]]);
}, 30_000);

it("a Herdr binary that changed since Studio started isn't run", async () => {
  const s = await studio({ digest: "0".repeat(64) });
  const r = await s.runtime.herdr.start();
  expect(r).toEqual({ ok: false, code: "herdr_changed", why: "Studio could not use the Herdr binary it found when it started. Check your Herdr installation, then restart Studio." });
  await delay(500);
  expect(await s.herdrRuns()).toEqual([]);
}, 30_000);

it("without Herdr set up for Studio there's nothing to start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rt-herdr-none-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const uiPort = await freePort(), sdkPort = await freePort();
  const helper = join(dir, "helper.mjs"), config = join(dir, "ui.json");
  await writeFile(config, JSON.stringify({ port: uiPort }));
  await writeFile(helper, `import http from 'node:http'; import fs from 'node:fs';
    const [flag, value] = process.argv.slice(2);
    const port = flag === '--port' ? Number(value) : JSON.parse(fs.readFileSync(value)).port;
    http.createServer((req, res) => { res.writeHead(200); res.end('ok'); }).listen(port, '127.0.0.1');`);
  const runtime = await startStudioRuntime({ uiEntry: helper, uiConfig: config, uiPort, sdkEntry: helper, sdkPort, studioDir: dir,
    environment: { PATH: process.env.PATH }, onError: () => {} });
  cleanups.push(() => runtime.close());
  expect(runtime.herdr.state()).toEqual({ available: false, running: false });
  expect(await runtime.herdr.start()).toMatchObject({ ok: false, code: "herdr_unavailable" });
}, 30_000);
