// An https OPENRIG_URL (an entrance in front of the daemon) through status: its origin is kept, so getDaemonUrl and the client built
// from it reach that entrance as it is, and OPENRIG_HEADERS_FILE's headers go on the /healthz probe too. Plain http is unchanged.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDaemonStatus, getDaemonUrl, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { DaemonClient } from "../src/client.js";
import { daemonCommand } from "../src/commands/daemon.js";

function statusDeps(fetch: LifecycleDeps["fetch"]): LifecycleDeps {
  const unused = (): never => { throw new Error("not used by a status probe"); };
  return { fetch, sleep: async () => {}, spawn: unused, kill: unused, readFile: () => null, writeFile: unused, removeFile: unused,
    exists: () => false, mkdirp: unused, openForAppend: unused, isProcessAlive: () => false };
}

describe("an https OPENRIG_URL through status", () => {
  let root: string, file: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "status-https-"));
    file = path.join(root, "headers");
    for (const key of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_HEADERS_FILE", "OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME"]) vi.stubEnv(key, undefined);
    vi.stubEnv("OPENRIG_HOME", path.join(root, "home")); fs.mkdirSync(path.join(root, "home"));
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  it("keeps the entrance's origin and probes it with the headers; a command's client then reaches it with them", async () => {
    fs.writeFileSync(file, "Openrig-Door-Pass: p\n", { mode: 0o600 });
    vi.stubEnv("OPENRIG_URL", "https://me.example.ts.net:8443");
    vi.stubEnv("OPENRIG_HEADERS_FILE", file);
    const probes: Array<{ url: string; init?: { headers?: Record<string, string>; redirect?: string } }> = [];
    const status = await getDaemonStatus(statusDeps(async (url, init) => { probes.push({ url, init }); return { ok: true, json: async () => ({ status: "ok" }) }; }));
    expect(status.state).toBe("running");
    expect(probes[0]!.url).toBe("https://me.example.ts.net:8443/healthz");
    expect(probes[0]!.init).toMatchObject({ headers: { "Openrig-Door-Pass": "p" }, redirect: "manual" });
    expect(getDaemonUrl(status)).toBe("https://me.example.ts.net:8443");
    // The common command shape: clientFactory(getDaemonUrl(status)).
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => { seen.push({ url: String(url), headers: { ...(init.headers as Record<string, string>) } });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); }) as unknown as typeof fetch;
    await new DaemonClient(getDaemonUrl(status), { fetchImpl }).get("/api/ps");
    expect(seen.at(-1)).toMatchObject({ url: "https://me.example.ts.net:8443/api/ps", headers: { "Openrig-Door-Pass": "p" } });
  });

  it("an unreadable headers file leaves the daemon unverified, with the reason, and is never probed without them", async () => {
    vi.stubEnv("OPENRIG_URL", "https://me.example.ts.net:8443");
    vi.stubEnv("OPENRIG_HEADERS_FILE", path.join(root, "missing"));
    let probed = 0;
    const status = await getDaemonStatus(statusDeps(async () => { probed++; return { ok: true }; }));
    expect(status).toMatchObject({ state: "unverified", origin: "https://me.example.ts.net:8443" });
    expect(status.headersFileProblem).toMatch(/not readable/);
    expect(probed).toBe(0);
    // `rig daemon status` says why, not only "unverified".
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
    try { await daemonCommand(statusDeps(async () => { probed++; return { ok: true }; })).parseAsync(["status"], { from: "user" }); }
    finally { vi.restoreAllMocks(); }
    expect(lines[0]).toMatch(/UNVERIFIED — OPENRIG_HEADERS_FILE couldn't be read, so OPENRIG_URL wasn't checked/);
    expect(lines[1]).toBe(`  ${status.headersFileProblem}`);
    expect(lines[2]).toMatch(/^  Fix: make OPENRIG_HEADERS_FILE readable/);
    expect(probed).toBe(0);
  });

  it("the entrance's own redirect (an expired pass) leaves the daemon unverified, saying renew the pass; the daemon's own failure stays unhealthy", async () => {
    fs.writeFileSync(file, "Openrig-Door-Pass: p\n", { mode: 0o600 });
    vi.stubEnv("OPENRIG_URL", "https://me.example.ts.net:8443");
    vi.stubEnv("OPENRIG_HEADERS_FILE", file);
    const redirected = await getDaemonStatus(statusDeps(async () => ({ ok: false, status: 302 })));
    expect(redirected).toMatchObject({ state: "unverified", origin: "https://me.example.ts.net:8443", entranceRedirect: 302 });
    expect(redirected).not.toHaveProperty("healthy");
    expect(await getDaemonStatus(statusDeps(async () => ({ ok: false, status: 503 })))).toMatchObject({ state: "running", healthy: false });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
    try { await daemonCommand(statusDeps(async () => ({ ok: false, status: 302 }))).parseAsync(["status"], { from: "user" }); }
    finally { vi.restoreAllMocks(); }
    expect(lines[0]).toMatch(/UNVERIFIED — OPENRIG_URL's entrance answered \/healthz with a redirect \(HTTP 302\), not followed/);
    expect(lines[1]).toMatch(/^  Fix: the pass in OPENRIG_HEADERS_FILE has likely expired/);
  });

  it("plain http keeps today's host-and-port rebuild, with no origin and no headers", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:7433");
    const probes: Array<{ init?: unknown }> = [];
    const status = await getDaemonStatus(statusDeps(async (_url, init) => { probes.push({ init }); return { ok: true, json: async () => ({ status: "ok" }) }; }));
    expect(status.origin).toBeUndefined();
    expect(getDaemonUrl(status)).toBe("http://127.0.0.1:7433");
    expect(probes[0]!.init).toBeUndefined();
  });
});
