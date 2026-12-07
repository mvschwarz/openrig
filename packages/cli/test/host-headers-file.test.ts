import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRemoteHttpOp } from "../src/remote-host-ops.js";
import { hostRequestHeaders, type HttpHostEntry } from "../src/host-registry.js";
import type { DaemonClient } from "../src/client.js";
import { doctorLegs, type DoctorDeps } from "../src/commands/host.js";

// A host's extra request headers (hosts.yaml headers_file) on the CLI's cross-host calls: sent to that host only, a
// redirect not followed, and no value in a result or error. CANARY stands for a service-token value.
const CANARY = "canary-secret-7f3a";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function hostWith(headersText?: string): HttpHostEntry {
  const dir = mkdtempSync(join(tmpdir(), "host-headers-"));
  dirs.push(dir);
  const host: HttpHostEntry = { id: "gw", transport: "http", url: "https://gw.example", bearer_file: join(dir, "token") };
  writeFileSync(host.bearer_file!, "tok-1\n", { mode: 0o600 });
  if (headersText !== undefined) {
    host.headers_file = join(dir, "gw.headers");
    writeFileSync(host.headers_file, headersText, { mode: 0o600 });
  }
  return host;
}

function fakeClient(status: number) {
  const calls: Array<{ path: string; options: Record<string, unknown> | undefined }> = [];
  const client = { get: async (path: string, options?: Record<string, unknown>) => { calls.push({ path, options }); return { status, data: status < 300 ? { ok: true } : null }; },
    post: async (path: string, _body: unknown, options?: Record<string, unknown>) => { calls.push({ path, options }); return { status, data: null }; } };
  return { calls, clientFactory: () => client as unknown as DaemonClient };
}

describe("hostRequestHeaders", () => {
  it("returns the bearer and the extra headers, saying extras are present", () => {
    expect(hostRequestHeaders(hostWith(`CF-Access-Client-Id: id\nCF-Access-Client-Secret: ${CANARY}\n`))).toEqual({ ok: true, extra: true,
      headers: { Authorization: "Bearer tok-1", "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": CANARY } });
    expect(hostRequestHeaders(hostWith())).toEqual({ ok: true, extra: false, headers: { Authorization: "Bearer tok-1" } });
  });

  it("a file that can't be used fails, naming the file and not the value", () => {
    const result = hostRequestHeaders(hostWith(`Authorization: ${CANARY}`));
    expect(result).toMatchObject({ ok: false, failedStep: "permission-gate" });
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(JSON.stringify(result)).toContain("gw.headers");
  });
});

describe("runRemoteHttpOp with a host's headers file", () => {
  it("sends the headers to that host and asks for no redirect to be followed", async () => {
    const host = hostWith(`CF-Access-Client-Secret: ${CANARY}\n`);
    const fake = fakeClient(200);
    const result = await runRemoteHttpOp("gw", "GET", "/api/ps", undefined,
      { clientFactory: fake.clientFactory, hostRegistryLoader: () => ({ ok: true, registry: { hosts: [host], pullReceivers: [] } }) }, {});
    expect(result.ok).toBe(true);
    expect(fake.calls[0]!.options).toMatchObject({ headers: { Authorization: "Bearer tok-1", "CF-Access-Client-Secret": CANARY }, redirect: "manual" });
  });

  it("a redirect is reported as not followed, with no value in the result", async () => {
    const host = hostWith(`CF-Access-Client-Secret: ${CANARY}\n`);
    const fake = fakeClient(302);
    const result = await runRemoteHttpOp("gw", "POST", "/api/transport/send", { text: "hi" },
      { clientFactory: fake.clientFactory, hostRegistryLoader: () => ({ ok: true, registry: { hosts: [host], pullReceivers: [] } }) }, {});
    expect(result).toMatchObject({ ok: false, error: "redirected (HTTP 302); not followed, so this host's extra headers didn't go to another address" });
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  it("a host without a headers file keeps today's request: the bearer only, fetch's own redirect handling", async () => {
    const fake = fakeClient(200);
    await runRemoteHttpOp("gw", "GET", "/api/ps", undefined,
      { clientFactory: fake.clientFactory, hostRegistryLoader: () => ({ ok: true, registry: { hosts: [hostWith()], pullReceivers: [] } }) }, {});
    expect(fake.calls[0]!.options).toEqual({ headers: { Authorization: "Bearer tok-1" } });
  });
});

describe("rig host doctor with a headers file", () => {
  const doctorDeps = (status: number, seen: Array<{ url: string; headers?: Record<string, string>; redirect?: string }>): DoctorDeps => ({
    run: async () => { throw new Error("unused ssh transport"); },
    httpGet: async (url, headers, redirect) => { seen.push({ url, headers, redirect }); return { status, body: "{}" }; },
    tcpProbe: async () => "unknown",
  });

  it("sends the headers without following a redirect, and warns, never fails, when other users can read the file", async () => {
    const host = hostWith(`CF-Access-Client-Secret: ${CANARY}\n`);
    chmodSync(host.headers_file!, 0o644);
    const seen: Array<{ url: string; headers?: Record<string, string>; redirect?: string }> = [];
    const rows = await doctorLegs(host, doctorDeps(200, seen));
    expect(seen[0]).toMatchObject({ url: "https://gw.example/healthz", redirect: "manual", headers: { "CF-Access-Client-Secret": CANARY } });
    const warning = rows.find((row) => row.step === "headers-file");
    if (process.platform !== "win32") expect(warning).toMatchObject({ status: "warn", fix: `chmod 600 ${host.headers_file}` });
    expect(rows.some((row) => row.status === "fail")).toBe(false);
    expect(JSON.stringify(rows)).not.toContain(CANARY);
  });

  it("a redirect on healthz is a failure that says it wasn't followed", async () => {
    const host = hostWith(`CF-Access-Client-Secret: ${CANARY}\n`);
    const rows = await doctorLegs(host, doctorDeps(302, []));
    expect(rows).toContainEqual(expect.objectContaining({ step: "transport-reachability", status: "fail",
      detail: "healthz redirected (HTTP 302); not followed, so this host's extra headers didn't go to another address" }));
    expect(rows.find((row) => row.step === "headers-file")).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain(CANARY);
  });
});
