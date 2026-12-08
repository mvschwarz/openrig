// OPENRIG_HEADERS_FILE: extra headers for the OPENRIG_URL daemon (a sign-in door's pass in front of it, kept current in the file),
// in hosts.yaml headers_file's format, read at every request. Only for OPENRIG_URL: never an explicit address or the local daemon.
// A file that can't be read fails the request; with the headers, a redirect isn't followed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient, DaemonConnectionError } from "../src/client.js";

describe("OPENRIG_HEADERS_FILE", () => {
  let root: string, home: string, file: string;
  const seen: Array<{ url: string; headers: Record<string, string>; redirect?: string }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), headers: { ...(init.headers as Record<string, string>) }, redirect: init.redirect as string | undefined });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "client-headers-file-"));
    home = path.join(root, "home"); fs.mkdirSync(home);
    file = path.join(root, "headers");
    for (const key of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_HEADERS_FILE", "OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME", "RIGGED_HOME"]) vi.stubEnv(key, undefined);
    vi.stubEnv("OPENRIG_HOME", home);
    seen.length = 0;
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

  it("sends the file's headers to the OPENRIG_URL daemon, re-read at each request, and doesn't follow a redirect", async () => {
    fs.writeFileSync(file, "Openrig-Door-Pass: first\n", { mode: 0o600 });
    vi.stubEnv("OPENRIG_URL", "https://me.example.ts.net:8443");
    vi.stubEnv("OPENRIG_HEADERS_FILE", file);
    const client = new DaemonClient(undefined, { fetchImpl });
    await client.get("/api/ps");
    expect(seen[0]!.url).toBe("https://me.example.ts.net:8443/api/ps");
    expect(seen[0]!.headers["Openrig-Door-Pass"]).toBe("first");
    expect(seen[0]!.redirect).toBe("manual");
    fs.writeFileSync(file, "Openrig-Door-Pass: renewed\n");
    await client.get("/api/ps");
    expect(seen[1]!.headers["Openrig-Door-Pass"]).toBe("renewed");
  });

  it("an unreadable or refused file fails the request: nothing is sent without its configured headers", async () => {
    vi.stubEnv("OPENRIG_URL", "https://me.example.ts.net:8443");
    vi.stubEnv("OPENRIG_HEADERS_FILE", path.join(root, "missing"));
    await expect(new DaemonClient(undefined, { fetchImpl }).get("/api/ps")).rejects.toThrow(DaemonConnectionError);
    fs.writeFileSync(file, "Authorization: Bearer nope\n");
    vi.stubEnv("OPENRIG_HEADERS_FILE", file);
    await expect(new DaemonClient(undefined, { fetchImpl }).get("/api/ps")).rejects.toThrow(/can't set Authorization/);
    expect(seen).toHaveLength(0);
  });

  it("decided by origin: OPENRIG_URL's own origin passed on explicitly (rig send) gets them; any other address, or no OPENRIG_URL, never", async () => {
    fs.writeFileSync(file, "Openrig-Door-Pass: p\n", { mode: 0o600 });
    vi.stubEnv("OPENRIG_HEADERS_FILE", file);
    await new DaemonClient("http://127.0.0.1:7433", { fetchImpl }).get("/api/ps");   // no OPENRIG_URL at all
    vi.stubEnv("OPENRIG_URL", "https://me.example.ts.net:8443");
    await new DaemonClient("http://127.0.0.1:7433", { fetchImpl }).get("/api/ps");   // another address
    await new DaemonClient("https://me.example.ts.net", { fetchImpl }).get("/api/ps"); // same host, another port: another origin
    for (const s of seen) { expect(s.headers["Openrig-Door-Pass"]).toBeUndefined(); expect(s.redirect).not.toBe("manual"); }
    seen.length = 0;
    await new DaemonClient("https://me.example.ts.net:8443/", { fetchImpl }).get("/api/ps");
    expect(seen[0]!.headers["Openrig-Door-Pass"]).toBe("p");
  });

  it("a redirect from the entrance is said as one, not as an unreadable answer", async () => {
    fs.writeFileSync(file, "Openrig-Door-Pass: old\n", { mode: 0o600 });
    vi.stubEnv("OPENRIG_URL", "https://me.example.ts.net:8443");
    vi.stubEnv("OPENRIG_HEADERS_FILE", file);
    const redirecting = (async () => new Response("", { status: 303, headers: { location: "/.openrig/signin/start" } })) as unknown as typeof fetch;
    await expect(new DaemonClient(undefined, { fetchImpl: redirecting }).get("/api/ps")).rejects.toThrow(/redirected \(HTTP 303\); not followed.*credential renewed/);
  });
});
