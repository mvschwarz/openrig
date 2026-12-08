import { listenOwnedHttpFixture, allowOwnedHttpFixture } from "./helpers/owned-http-fixture.js";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import http from "node:http";
import { DaemonClient, DaemonConnectionError, RemoteOutcomeUnconfirmedError, formatDaemonHostForUrl, remoteDaemonClient, requestMayHaveArrived } from "../src/client.js";
import { classifyHttpError } from "../src/host-registry.js";
import { runRemoteHttpOp } from "../src/remote-host-ops.js";

// Lightweight test server that echoes request info as JSON
function createEchoServer(): { server: http.Server; port: number; close: () => Promise<void> } {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, `http://localhost`);

    // POST /api/conflict -> 409 (for non-2xx test)
    if (req.method === "POST" && url.pathname === "/api/conflict") {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "already exists" }));
      return;
    }

    // GET /api/rigs/:id/spec -> text/yaml (for getText test)
    if (req.method === "GET" && url.pathname.endsWith("/spec")) {
      res.writeHead(200, { "Content-Type": "text/yaml" });
      res.end("schema_version: 1\nname: test-rig\n");
      return;
    }

    // POST /api/echo-raw -> echoes content-type and raw body (for postText test)
    if (req.method === "POST" && url.pathname === "/api/echo-raw") {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ contentType: req.headers["content-type"], body }));
      });
      return;
    }

    // Collect body for POST
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        method: req.method,
        path: url.pathname,
        body: body || null,
      }));
    });
  });

  return {
    server,
    port: 0,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("DaemonClient", () => {
  let echoServer: ReturnType<typeof createEchoServer>;
  let baseUrl: string;

  beforeAll(async () => {
    echoServer = createEchoServer();
    await new Promise<void>((resolve, rejectOwnedListen) => {
      listenOwnedHttpFixture(echoServer.server, {}).then(() => {
        allowOwnedHttpFixture(echoServer.server);
        const addr = echoServer.server.address();
        if (addr && typeof addr === "object") {
          echoServer.port = addr.port;
          baseUrl = `http://localhost:${addr.port}`;
        }
        resolve();
      }, rejectOwnedListen);
    });
  });

  afterAll(async () => {
    await echoServer.close();
  });

  // Test 1: Client constructs correct URLs from base
  it("constructs correct URLs from base", () => {
    const client = new DaemonClient("http://localhost:9999");
    expect(client.baseUrl).toBe("http://localhost:9999");
  });

  it.each(["/", "//", "/prefix/"])("registered remote URLs ending in %s reach the intended API route", async (suffix) => {
    const url = `${baseUrl}${suffix}`;
    const prefix = suffix.startsWith("/prefix") ? "/prefix" : "";
    for (const method of ["GET", "POST"] as const) {
      const result = await runRemoteHttpOp("remote", method, "/api/rigs", method === "POST" ? { name: "team" } : undefined, {
        clientFactory: (base) => new DaemonClient(base),
        hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "remote", transport: "http", url }] } }),
      }, {});
      expect(result).toMatchObject({ ok: true, data: { method, path: `${prefix}/api/rigs` } });
    }
  });

  // Issue #425: bare IPv6 literals must bracket for URL hosts.
  it("formatDaemonHostForUrl brackets bare IPv6 literals only", () => {
    expect(formatDaemonHostForUrl("::1")).toBe("[::1]");
    expect(formatDaemonHostForUrl("2001:db8::1")).toBe("[2001:db8::1]");
    expect(formatDaemonHostForUrl("[::1]")).toBe("[::1]");
    expect(formatDaemonHostForUrl("127.0.0.1")).toBe("127.0.0.1");
    expect(formatDaemonHostForUrl("localhost")).toBe("localhost");
    expect(formatDaemonHostForUrl("daemon.internal")).toBe("daemon.internal");
  });

  // Issue #425 end-to-end at the URL layer: native fetch rejects unbracketed
  // http://::1:port before contacting anyone, so assert the helper-built
  // URL parses with the right host (a live socket is covered by repo CI).
  it("builds a parseable URL from an IPv6 host", () => {
    const built = `http://${formatDaemonHostForUrl("::1")}:7433`;
    expect(() => new URL("http://::1:7433")).toThrow();
    expect(new URL(built).hostname).toBe("[::1]");
    expect(new URL(built).port).toBe("7433");
  });

  // Test 2: Client GET returns { status, data } with parsed JSON
  it("GET returns { status, data } with parsed JSON", async () => {
    const client = new DaemonClient(baseUrl);
    const res = await client.get("/api/rigs");

    expect(res.status).toBe(200);
    expect(res.data).toEqual({
      method: "GET",
      path: "/api/rigs",
      body: null,
    });
  });

  // Test 3: Client POST sends body, returns { status, data }
  it("POST sends body and returns { status, data }", async () => {
    const client = new DaemonClient(baseUrl);
    const res = await client.post("/api/rigs", { name: "test-rig" });

    expect(res.status).toBe(200);
    expect(res.data).toEqual({
      method: "POST",
      path: "/api/rigs",
      body: JSON.stringify({ name: "test-rig" }),
    });
  });

  // Test 4: Client handles connection refused -> throws DaemonConnectionError
  it("connection refused throws DaemonConnectionError", async () => {
    const client = new DaemonClient("http://localhost:1");
    await expect(client.get("/api/rigs")).rejects.toThrow(DaemonConnectionError);
  });

  it("bounded timeout throws DaemonConnectionError instead of hanging forever", async () => {
    const neverFetch: typeof fetch = ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(init.signal?.reason ?? new Error("aborted"));
      }, { once: true });
    })) as typeof fetch;
    const client = new DaemonClient("http://localhost:9999", { fetchImpl: neverFetch, timeoutMs: 20 });

    await expect(client.get("/api/rigs")).rejects.toThrow(DaemonConnectionError);
    await expect(client.get("/api/rigs")).rejects.toThrow(/timed out/i);
  });

  it("per-request timeout override can extend a long-running call", async () => {
    const delayedFetch: typeof fetch = ((url: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve(new Response(JSON.stringify({ ok: true, url: String(url) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }));
      }, 40);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal?.reason ?? new Error("aborted"));
      }, { once: true });
    })) as typeof fetch;
    const client = new DaemonClient("http://localhost:9999", { fetchImpl: delayedFetch, timeoutMs: 20 });

    await expect(client.get("/api/rigs")).rejects.toThrow(/timed out/i);

    const res = await client.get<{ ok: boolean; url: string }>("/api/rigs", { timeoutMs: 100 });
    expect(res.status).toBe(200);
    expect(res.data.ok).toBe(true);
    expect(res.data.url).toContain("/api/rigs");
  });

  describe("a per-call timeout past the 5 s default, on a controlled clock", () => {
    afterEach(() => { vi.useRealTimers(); });

    // The shipped default wait is 5 s. A call that asks for 6 s must be allowed all 6 s, so the daemon's own slow answers
    // (a send to a remote host, a usage refresh) are not cut at the default. The answer comes at 5.5 s: a client that
    // capped the call's timeout at the default would abort at 5 s and never see it.
    it("keeps a request open past the default wait and takes an answer that arrives inside the extended one", async () => {
      vi.useFakeTimers();
      const answersAt5500: typeof fetch = ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } })), 5_500);
        init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal?.reason ?? new Error("aborted")); }, { once: true });
      })) as typeof fetch;
      const client = new DaemonClient("http://localhost:9999", { fetchImpl: answersAt5500 });

      const call = client.get<{ ok: boolean }>("/api/rigs", { timeoutMs: 6_000 });
      const settled = call.then((r) => r, (e: unknown) => e);
      await vi.advanceTimersByTimeAsync(5_600);
      const got = await settled;
      expect(got).not.toBeInstanceOf(Error);
      expect((got as { data: { ok: boolean } }).data.ok).toBe(true);
    });

    it("still gives up at the extended wait when no answer comes", async () => {
      vi.useFakeTimers();
      const never: typeof fetch = ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
      })) as typeof fetch;
      const client = new DaemonClient("http://localhost:9999", { fetchImpl: never });

      const settled = client.get("/api/rigs", { timeoutMs: 6_000 }).then(() => undefined, (e: unknown) => e);
      await vi.advanceTimersByTimeAsync(5_900);
      let early = true;
      void settled.then(() => { early = false; });
      await vi.advanceTimersByTimeAsync(0);
      expect(early).toBe(true);
      await vi.advanceTimersByTimeAsync(200);
      expect(await settled).toBeInstanceOf(DaemonConnectionError);
    });
  });

  // Test 5: Client uses OPENRIG_URL env, falls back to http://127.0.0.1:7433
  it("uses OPENRIG_URL env when set, falls back to http://127.0.0.1:7433", () => {
    // Default (no env)
    const saved = process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_URL"];
    const defaultClient = new DaemonClient();
    expect(defaultClient.baseUrl).toBe("http://127.0.0.1:7433");

    // With env
    process.env["OPENRIG_URL"] = "http://custom:9000";
    const envClient = new DaemonClient();
    expect(envClient.baseUrl).toBe("http://custom:9000");

    // Cleanup
    if (saved !== undefined) {
      process.env["OPENRIG_URL"] = saved;
    } else {
      delete process.env["OPENRIG_URL"];
    }
  });

  // Test 6: CLI --version prints version string
  it("CLI --version prints version string", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const { resolve } = await import("node:path");

    const cliEntry = resolve(import.meta.dirname, "../dist/index.js");
    const result = await execFileAsync("node", [cliEntry, "--version"], {
      cwd: resolve(import.meta.dirname, ".."),
    });

    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?: \([0-9a-f]{8}(?:, dirty)?\))?$/);
  });

  // Test 7: Client non-2xx (409) -> returns { status: 409, data: errorBody }
  it("non-2xx response returns { status, data } without throwing", async () => {
    const client = new DaemonClient(baseUrl);
    const res = await client.post("/api/conflict", {});

    expect(res.status).toBe(409);
    expect(res.data).toEqual({ error: "already exists" });
  });

  // Test 8: postText sends raw text body with correct Content-Type
  it("postText sends raw text body with text/yaml Content-Type", async () => {
    const client = new DaemonClient(baseUrl);
    const yaml = "schema_version: 1\nname: test\n";
    const res = await client.postText<{ contentType: string; body: string }>("/api/echo-raw", yaml);

    expect(res.status).toBe(200);
    expect(res.data.contentType).toBe("text/yaml");
    expect(res.data.body).toBe(yaml); // Raw text, NOT JSON-stringified
  });

  // Test 9: getText returns raw text body for non-JSON content (YAML export)
  it("getText returns raw text body for text/yaml response", async () => {
    const client = new DaemonClient(baseUrl);
    const res = await client.getText("/api/rigs/r1/spec");

    expect(res.status).toBe(200);
    expect(res.data).toBe("schema_version: 1\nname: test-rig\n");
  });
});

describe("a remote's 202 unconfirmed (the daemon's convention: ok false, outcome unconfirmed)", () => {
  const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const unconfirmed = { ok: false, outcome: "unconfirmed", error: "the channel dropped with the request in flight" };
  it("a remote client throws it for every read and write, so no caller takes it as success or an empty result", async () => {
    const remote = remoteDaemonClient((base) => new DaemonClient(base, { fetchImpl: answer(202, unconfirmed) }), "http://127.0.0.1:7433/api/hosts/mini/via");
    for (const call of [() => remote.get("/api/ps"), () => remote.post("/api/queue/create", {}), () => remote.getText("/api/x")]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RemoteOutcomeUnconfirmedError);
      expect((err as Error).message).toBe("the channel dropped with the request in flight");
      expect(requestMayHaveArrived(err)).toBe(true);
      expect(classifyHttpError(err)).toBe("remote-outcome-unknown");
    }
  });
  it("a plain 202 from a remote, and any 202 from this machine's own daemon, are answers as before", async () => {
    const remote = remoteDaemonClient((base) => new DaemonClient(base, { fetchImpl: answer(202, { ok: true, queued: true }) }), "http://h:7433");
    expect((await remote.get("/api/x")).data).toEqual({ ok: true, queued: true });
    const local = new DaemonClient("http://localhost:9999", { fetchImpl: answer(202, unconfirmed) });
    expect((await local.post("/api/x", {})).status).toBe(202);
  });
});
