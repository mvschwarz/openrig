// A port Node's fetch refuses to use (its blocked-port list: 1, 7, 9 …) fails before any connection is made, so the
// request was not delivered. A real refused connection (a closed port that isn't blocked) keeps its outcome.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DaemonClient, DaemonConnectionError, requestMayHaveArrived } from "../src/client.js";
import { renderDaemonTransportError } from "../src/cli-error.js";
import { allowFetchTarget } from "./fetch-guard.js";

describe("DaemonClient at a port fetch refuses", () => {
  // The test setup's fetch guard refuses well-known loopback ports. fetch itself refuses 9 and 1 before connecting, so
  // registering them lets the real fetch give its own answer and no request can leave.
  allowFetchTarget("http://127.0.0.1:9"); allowFetchTarget("http://127.0.0.1:1");
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "bad-port-"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "false");
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

  async function failure(url: string): Promise<DaemonConnectionError> {
    const err = await new DaemonClient(url).get("/healthz").then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonConnectionError);
    return err as DaemonConnectionError;
  }
  function rendered(err: unknown): { code: string; outcome: string; message: string } {
    const out: string[] = [];
    expect(renderDaemonTransportError(err, { out: (l) => out.push(l), err: () => {}, json: true })).toBe(true);
    return JSON.parse(out[0]!).error;
  }

  it.each([9, 1])("port %i: not delivered, and the message names the port and what to do", async (port) => {
    const err = await failure(`http://127.0.0.1:${port}`);
    expect(requestMayHaveArrived(err)).toBe(false);
    expect(err.message).toContain(`port ${port} is one Node's fetch refuses to connect to`);
    expect(err.message).toContain("OPENRIG_URL");
    expect(err.message).toContain("daemon.port");
    const e = rendered(err);
    expect(e.code).toBe("daemon_unreachable");
    expect(e.outcome).toBe("not_delivered");
  });

  it("fails at once rather than retrying a port that can never be used", async () => {
    vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "true");
    const t0 = Date.now();
    const err = await failure("http://127.0.0.1:9");
    expect(err.causeCode).toBe("ERR_FETCH_BAD_PORT");
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("an address that redirects to a blocked port keeps the outcome unknown: that address may have taken the request", async () => {
    const server = http.createServer((_req, res) => { res.writeHead(307, { Location: "http://127.0.0.1:9/healthz" }); res.end(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      const err = await failure(`http://127.0.0.1:${port}`);
      expect(err.causeCode).not.toBe("ERR_FETCH_BAD_PORT");
      expect(requestMayHaveArrived(err)).toBe(true);
      expect(err.message).not.toContain("refuses to connect to");
      expect(rendered(err)).toMatchObject({ code: "daemon_connection_lost", outcome: "unknown" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("control: a closed port that isn't blocked is a refused connection, as before", async () => {
    const err = await failure("http://127.0.0.1:59999");
    expect(err.causeCode).toBe("ECONNREFUSED");
    expect(requestMayHaveArrived(err)).toBe(false);
    expect(err.message).toBe("Cannot connect to the OpenRig daemon at http://127.0.0.1:59999: fetch failed (ECONNREFUSED)");
    expect(rendered(err)).toMatchObject({ code: "daemon_unreachable", outcome: "not_delivered" });
  });
});
