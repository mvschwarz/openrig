import { it, expect } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { startStudioRuntime } from "../src/domain/studio-runtime.js";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  return port;
}

it("a protected UI root does not block owned-helper readiness or UI restart when health is ready", async () => {
  const dir = await mkdtemp(join(tmpdir(), "studio-runtime-health-"));
  let runtime: Awaited<ReturnType<typeof startStudioRuntime>> | undefined;
  try {
    const uiPort = await freePort(), sdkPort = await freePort();
    const helper = join(dir, "helper.mjs"), config = join(dir, "ui.json");
    await writeFile(config, JSON.stringify({ port: uiPort }));
    await writeFile(helper, `
      import http from 'node:http';
      import fs from 'node:fs';
      const [flag, value] = process.argv.slice(2);
      const port = flag === '--port' ? Number(value) : JSON.parse(fs.readFileSync(value)).port;
      http.createServer((req, res) => {
        const health = req.url === '/healthz';
        res.writeHead(health ? 200 : 503, {'content-type':'text/plain'});
        res.end(health ? 'ok' : 'Sign-in unavailable');
      }).listen(port, '127.0.0.1');
    `);
    const errors: Error[] = [];
    runtime = await startStudioRuntime({ uiEntry: helper, uiConfig: config, uiPort,
      sdkEntry: helper, sdkPort, studioDir: dir, environment: { PATH: process.env.PATH },
      onError: error => errors.push(error) });
    expect((await fetch(runtime.uiUrl)).status).toBe(503);
    expect((await fetch(runtime.uiUrl + "/healthz")).status).toBe(200);
    await runtime.restartUi();
    expect((await fetch(runtime.uiUrl)).status).toBe(503);
    expect((await fetch(runtime.uiUrl + "/healthz")).status).toBe(200);
    expect(errors).toEqual([]);
  } finally {
    await runtime?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);
