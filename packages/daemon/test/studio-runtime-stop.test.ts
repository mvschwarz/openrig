// Studio's helper stop reads a process group's signal-0 answer. EPERM means the group is still there with a member this process
// can't signal: on macOS, members that have exited but aren't reaped yet answer that way. Such a group is waited for until the
// stop deadline, never read as "unconfirmed" at once and never as gone. These stub only the signal-0 group probe.
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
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

async function studio() {
  const dir = await mkdtemp(join(tmpdir(), "rt-stop-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const uiPort = await freePort(), sdkPort = await freePort();
  const helper = join(dir, "helper.mjs"), config = join(dir, "ui.json");
  await writeFile(config, JSON.stringify({ port: uiPort }));
  await writeFile(helper, `import http from 'node:http'; import fs from 'node:fs';
    const [flag, value] = process.argv.slice(2);
    const port = flag === '--port' ? Number(value) : JSON.parse(fs.readFileSync(value)).port;
    http.createServer((req, res) => { res.writeHead(200); res.end('ok'); }).listen(port, '127.0.0.1');`);
  const errors: Error[] = [];
  const runtime = await startStudioRuntime({ uiEntry: helper, uiConfig: config, uiPort, sdkEntry: helper, sdkPort, studioDir: dir,
    environment: { PATH: process.env.PATH }, onError: error => errors.push(error) });
  cleanups.push(() => runtime.close());
  return { runtime, errors };
}

/** The signal-0 probe of a process group answers EPERM while `eperm(group, call)` says so; with `sigterm`, each group's first
 *  SIGTERM is sent and then answers EPERM too (as on macOS when the group's members had already ended). Everything else is the
 *  real kill. */
function groupProbeAnswersEperm(eperm: (group: number, call: number) => boolean, { sigterm = false } = {}) {
  const real = process.kill.bind(process);
  const calls = new Map<number, number>();
  const answered = new Map<number, number>();
  const terms = new Set<number>();
  const spy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
    if (pid < 0 && signal === "SIGTERM" && sigterm && !terms.has(-pid)) {
      terms.add(-pid);
      try { real(pid, signal); } catch { /* gone */ }
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -1, syscall: "kill" });
    }
    if (pid < 0 && signal === 0) {
      const call = (calls.get(-pid) ?? 0) + 1;
      calls.set(-pid, call);
      if (eperm(-pid, call)) {
        answered.set(-pid, (answered.get(-pid) ?? 0) + 1);
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -1, syscall: "kill" });
      }
    }
    return real(pid, signal);
  }) as typeof process.kill);
  cleanups.push(async () => spy.mockRestore());
  return { answered, terms, restore: () => spy.mockRestore() };
}

const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } };

it.skipIf(process.platform === "win32")("EPERM, then gone: restartUi and close wait for each helper's group and resolve", async () => {
  const s = await studio();
  const probe = groupProbeAnswersEperm((_group, call) => call <= 3);
  await s.runtime.restartUi();
  expect((await fetch(s.runtime.uiUrl + "/healthz")).status).toBe(200);
  await s.runtime.close();
  // Failure would look like: either call rejecting "Studio helper shutdown is unconfirmed for owned process group …".
  expect(probe.answered.size).toBe(3); // the first UI, its replacement and the SDK
  for (const [group, count] of probe.answered) {
    expect(count).toBe(3);
    expect(gone(group)).toBe(true);
  }
  expect(s.errors).toEqual([]);
}, 30_000);

it.skipIf(process.platform === "win32")("SIGTERM answers EPERM too (the group's members had already ended): restartUi and close still wait and resolve", async () => {
  const s = await studio();
  const probe = groupProbeAnswersEperm((_group, call) => call <= 1, { sigterm: true });
  await s.runtime.restartUi();
  expect((await fetch(s.runtime.uiUrl + "/healthz")).status).toBe(200);
  await s.runtime.close();
  // Failure would look like: either call rejecting with the signal step's own "kill EPERM".
  expect(probe.terms.size).toBe(3); // the first UI, its replacement and the SDK
  for (const group of probe.terms) expect(gone(group)).toBe(true);
  expect(s.errors).toEqual([]);
}, 30_000);

it.skipIf(process.platform === "win32")("EPERM until the deadline: close fails as incomplete, never as gone, and a later close finishes", async () => {
  const s = await studio();
  const probe = groupProbeAnswersEperm(() => true);
  const started = Date.now();
  // Failure would look like: "… unconfirmed for owned process group …" at once, or close resolving as if the groups were gone.
  await expect(s.runtime.close()).rejects.toThrow(/Studio helper shutdown is incomplete; owned process groups .* did not disappear within 5s/);
  expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
  expect(probe.answered.size).toBe(2);
  // Studio kept custody of both groups: once they answer ESRCH, the next close confirms them without signalling again.
  probe.restore();
  await s.runtime.close();
}, 30_000);
