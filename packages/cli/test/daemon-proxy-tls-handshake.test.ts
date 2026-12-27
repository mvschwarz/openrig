import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { Worker } from "node:worker_threads";
import { DaemonClient, DaemonConnectionError, DaemonTimeoutError } from "../src/client.js";

// Node 22.24.0 (nodejs/node#67606, reported as #68144) fails a request with "socket hang up" when the socket it is handed
// already holds unread bytes. Through the sandbox's proxy, a busy CLI could be handed the daemon's TLS socket with the
// daemon's handshake reply already waiting. The daemon and the proxy run on a worker thread here, so they keep answering
// while a test holds its own thread the way a busy machine does.

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

interface Stats { connects: number; requests: number; openTunnels: number; daemonBytes: number }

function certificate() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-proxy-tls-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const keyFile = path.join(root, "key.pem");
  const certFile = path.join(root, "certificate.pem");
  // Through the proxy, https-proxy-agent checks a daemon given by IP against "localhost", so the certificate names both.
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"], { stdio: "ignore" });
  return { key: fs.readFileSync(keyFile, "utf8"), cert: fs.readFileSync(certFile, "utf8") };
}

/** How a test holds this thread on the daemon's TLS connection over the tunnel, and the session tickets it received. */
interface TunnelTls { holdAfterStartMs?: number; holdAsFinishingMs?: number; tickets: number }

/** Wraps tls.connect for one test. With `ca`, each TLS connection the client makes (the daemon's through the tunnel, and an
 *  HTTPS proxy's own) trusts the fixture's certificate through tls.connect's `ca` option, with verification on; this works
 *  on every supported Node, unlike changing the process-wide default certificates. On the daemon's connection over the
 *  tunnel it can hold this thread, as a busy machine would:
 *  - holdAfterStartMs: right after the TLS handshake starts, so the daemon's handshake reply arrives meanwhile (the
 *    reproduction in nodejs/node#68144);
 *  - holdAsFinishingMs: as the handshake finishes, before the request takes the socket, counting the session tickets the
 *    daemon sends. Were the client's last handshake message already on the wire by then, the tickets would arrive meanwhile
 *    and trip Node's check the same way the handshake reply did. */
function wrapTlsConnect(ca: string | undefined): TunnelTls {
  const connect = tls.connect as (...args: unknown[]) => tls.TLSSocket;
  const tunnel: TunnelTls = { tickets: 0 };
  const busy = (ms: number) => {
    const until = Date.now() + ms;
    while (Date.now() < until);
  };
  vi.spyOn(tls, "connect").mockImplementation(((...args: unknown[]) => {
    const options = args[0];
    if (ca && options && typeof options === "object" && (options as tls.ConnectionOptions).ca === undefined) {
      args[0] = { ...(options as tls.ConnectionOptions), ca };
    }
    const socket = connect(...args);
    if ((args[0] as tls.ConnectionOptions | undefined)?.socket) {
      const finishing = tunnel.holdAsFinishingMs;
      if (finishing !== undefined) {
        socket.on("session", () => { tunnel.tickets++; });
        socket.once("secureConnect", () => process.nextTick(() => busy(finishing)));
      }
      if (tunnel.holdAfterStartMs !== undefined) busy(tunnel.holdAfterStartMs);
    }
    return socket;
  }) as typeof tls.connect);
  return tunnel;
}

async function fixture(daemon: "https" | "http" | "silent", proxy: "http" | "https" = "http", { trusted = true } = {}) {
  const { key, cert } = certificate();
  const tunnel = wrapTlsConnect(trusted ? cert : undefined);
  const worker = new Worker(new URL("./fixtures/sandbox-proxy-worker.mjs", import.meta.url), { workerData: { key, cert, daemon, proxy } });
  cleanup.push(() => worker.terminate());
  const { daemonPort, proxyPort } = await new Promise<{ daemonPort: number; proxyPort: number }>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  const proxyUrl = `${proxy}://127.0.0.1:${proxyPort}`;
  vi.stubEnv("SANDBOX_RUNTIME", "1");
  for (const name of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"]) vi.stubEnv(name, proxyUrl);
  vi.stubEnv("NO_PROXY", "localhost,127.0.0.1,::1");
  vi.stubEnv("no_proxy", "localhost,127.0.0.1,::1");
  const stats = () => new Promise<Stats>((resolve) => {
    worker.once("message", (message: { stats: Stats }) => resolve(message.stats));
    worker.postMessage("stats");
  });
  return { url: `${daemon === "http" ? "http" : "https"}://127.0.0.1:${daemonPort}`, stats, tunnel };
}

describe("the daemon's TLS connection through the sandbox's proxy", () => {
  it.each(["http", "https"] as const)("reaches the daemon from a client busy as the handshake finishes (%s proxy)", async (proxy) => {
    const f = await fixture("https", proxy);
    f.tunnel.holdAsFinishingMs = 20;
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) {
      outcomes.push(await new DaemonClient(f.url, { timeoutMs: 5_000 }).get("/healthz")
        .then((response) => String(response.status), (error: unknown) => String(error)));
    }
    expect(outcomes).toEqual(["200", "200", "200"]);
    expect(f.tunnel.tickets).toBeGreaterThan(0);
    expect(await f.stats()).toMatchObject({ connects: 3, requests: 3 });
  });

  it.each(["http", "https"] as const)("reaches the daemon from a busy client (%s proxy)", async (proxy) => {
    const f = await fixture("https", proxy);
    f.tunnel.holdAfterStartMs = 20;
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) {
      outcomes.push(await new DaemonClient(f.url, { timeoutMs: 5_000 }).get("/healthz")
        .then((response) => String(response.status), (error: unknown) => String(error)));
    }
    expect(outcomes).toEqual(["200", "200", "200"]);
    expect(await f.stats()).toMatchObject({ connects: 3, requests: 3 });
  });

  it.each(["http", "https"] as const)("ends a request canceled during the TLS handshake as canceled and closes its proxy connection (%s proxy)", async (proxy) => {
    const f = await fixture("silent", proxy);
    const controller = new AbortController();
    const result = new DaemonClient(f.url, { timeoutMs: 10_000 }).get("/healthz", { signal: controller.signal })
      .catch((error: unknown) => error);
    // The handshake has started: the client's first TLS message reached the daemon, which never answers it.
    await expect.poll(async () => (await f.stats()).daemonBytes).toBeGreaterThan(0);
    controller.abort();
    const error = await result;
    expect(error).toBeInstanceOf(DaemonConnectionError);
    expect(error).not.toBeInstanceOf(DaemonTimeoutError);
    expect(String(error)).toMatch(/abort/i);
    await expect.poll(async () => (await f.stats()).openTunnels).toBe(0);
    expect(await f.stats()).toMatchObject({ connects: 1, requests: 0 });
  });

  it("closes the proxy connection when the deadline passes during the TLS handshake", async () => {
    const f = await fixture("silent");
    await expect(new DaemonClient(f.url, { timeoutMs: 300 }).get("/healthz")).rejects.toBeInstanceOf(DaemonTimeoutError);
    await expect.poll(async () => (await f.stats()).openTunnels).toBe(0);
    expect(await f.stats()).toMatchObject({ connects: 1, requests: 0 });
  });

  it("reports a daemon certificate that fails verification as that certificate error, not a proxy failure", async () => {
    const f = await fixture("https", "http", { trusted: false });
    const error = await new DaemonClient(f.url, { timeoutMs: 5_000 }).get("/healthz").catch((error: unknown) => error);
    expect(error).toBeInstanceOf(DaemonConnectionError);
    expect((error as DaemonConnectionError).causeCode).toBe("DEPTH_ZERO_SELF_SIGNED_CERT");
    expect(String(error)).toMatch(/self-signed certificate/);
    expect(String(error)).not.toMatch(/sandbox proxy|ESANDBOXPROXY/i);
    expect(await f.stats()).toMatchObject({ connects: 1, requests: 0 });
  });

  it("uses an HTTPS proxy's own connection for an HTTP daemon without waiting on a second handshake", async () => {
    const f = await fixture("http", "https");
    expect((await new DaemonClient(f.url, { timeoutMs: 5_000 }).get("/healthz")).status).toBe(200);
    expect(await f.stats()).toMatchObject({ connects: 1, requests: 1 });
  });
});
