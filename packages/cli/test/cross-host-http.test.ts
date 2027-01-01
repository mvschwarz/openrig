// OPR.0.4.6.MH4 C4 — the http transport branch + §4 target-sugar/precedence
// matrix for the four cross-host coordination verbs. Everything runs through
// the shipped depsOverride injection (mock clientFactory + hostRegistryLoader
// + crossHostRun) — no daemon, no tmux, no network, no real ~/.openrig.
//
// The LOCAL zero-regression half lives in the existing suites (send.test.ts,
// capture.test.ts, transcript.test.ts, broadcast.test.ts run the local paths
// against a real local server) and in cross-host-commands.test.ts (the ssh
// argv byte-identity) — both untouched by this slice and both must stay
// green; this file covers the NET-NEW http branch, the sugar, and the
// precedence contract.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { captureCommand, type CaptureDeps } from "../src/commands/capture.js";
import { transcriptCommand, type TranscriptDeps } from "../src/commands/transcript.js";
import { broadcastCommand, type BroadcastDeps } from "../src/commands/broadcast.js";
import { resolveCrossHostTarget, type CrossHostNetworkView } from "../src/cross-host-target.js";
import { DaemonClient, DaemonConnectionError, DaemonResponseError, DaemonTimeoutError, SENDER_IDENTITY_HEADER } from "../src/client.js";
import type { CrossHostResult } from "../src/cross-host-executor.js";
import type { HostRegistryLoadResult } from "../src/host-registry.js";

interface CapturedOutput {
  stdoutLines: string[];
  stderrLines: string[];
}

let captured: CapturedOutput;
let originalLog: typeof console.log;
let originalError: typeof console.error;

beforeEach(() => {
  captured = { stdoutLines: [], stderrLines: [] };
  originalLog = console.log;
  originalError = console.error;
  console.log = (...args: unknown[]) => { captured.stdoutLines.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { captured.stderrLines.push(args.map(String).join(" ")); };
  process.exitCode = undefined;
  delete process.env.OPENRIG_HOST_SELECTED;
  // P18: establish a RESOLVED seat so the cross-host dispatch paths render the real sender (an env-less
  // send would deliver-and-label with the `<unknown sender>` marker rather than refuse).
  vi.stubEnv("OPENRIG_SESSION_NAME", "relay@my-rig");
  vi.stubEnv("RIGGED_SESSION_NAME", "");
});

afterEach(() => {
  console.log = originalLog;
  console.error = originalError;
  // Assertions read the LIVE process.exitCode inside test bodies (the run-1
  // preflight lesson: a copy taken here is invisible to in-body assertions
  // and made the exit-code checks vacuous). This hook only resets state.
  process.exitCode = undefined;
  delete process.env.OPENRIG_HOST_SELECTED;
  vi.unstubAllEnvs();
});

// A registry with BOTH transports + a second http host for precedence cases.
const REGISTRY: HostRegistryLoadResult = {
  ok: true,
  registry: {
    hosts: [
      { id: "vps-b", transport: "http", url: "http://vps-b:7433", bearer_env: "MH4_TEST_BEARER" },
      { id: "vps-c", transport: "http", url: "http://vps-c:7433", bearer_env: "MH4_TEST_BEARER" },
      { id: "anon-b", transport: "http", url: "http://anon-b:7433" },
      { id: "vm-ssh", transport: "ssh", target: "vm-ssh.local" },
    ],
  },
};
process.env["MH4_TEST_BEARER"] = "test-token";

interface RecordedCall {
  url: string;
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  options?: { timeoutMs?: number; headers?: Record<string, string> };
}

interface MockClientHarness {
  calls: RecordedCall[];
  clientFactory: (url: string) => never;
}

function mockClient(respond: (call: RecordedCall) => { status: number; data: unknown } | Error): MockClientHarness {
  const calls: RecordedCall[] = [];
  const clientFactory = (url: string) => ({
    post: async (path: string, body?: unknown, options?: RecordedCall["options"]) => {
      const call: RecordedCall = { url, method: "POST", path, body, options };
      calls.push(call);
      const res = respond(call);
      if (res instanceof Error) throw res;
      return res;
    },
    get: async (path: string, options?: RecordedCall["options"]) => {
      const call: RecordedCall = { url, method: "GET", path, options };
      calls.push(call);
      const res = respond(call);
      if (res instanceof Error) throw res;
      return res;
    },
  }) as never;
  return { calls, clientFactory };
}

const sshRunnerNeverCalled = vi.fn(async (): Promise<CrossHostResult> => {
  throw new Error("ssh runner must not be invoked for an http host");
});

function httpDeps(harness: MockClientHarness, overrides: Partial<SendDeps & CaptureDeps & TranscriptDeps & BroadcastDeps> = {}): SendDeps & CaptureDeps & TranscriptDeps & BroadcastDeps {
  return {
    // The local-daemon probe every send makes retries with a backoff sleep; none of these cases is about it.
    lifecycleDeps: { exists: () => false, sleep: async () => {} } as never,
    clientFactory: harness.clientFactory,
    hostRegistryLoader: () => REGISTRY,
    crossHostRun: sshRunnerNeverCalled as never,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// §4 sugar/precedence — the pure helper contract
// ---------------------------------------------------------------------------

describe("resolveCrossHostTarget (§4 sugar + precedence)", () => {
  const loader = () => REGISTRY;
  // No network binding on this machine: an unknown location keeps today's pass-through (0.8.2).
  const noNetwork = async (): Promise<CrossHostNetworkView> => ({ ok: true, bindings: [] });
  const onNetwork = async (): Promise<CrossHostNetworkView> => ({ ok: true, bindings: [{ state: "active", networkId: "net7f3a9c" }] });
  const noLearned = () => ({ version: 1 as const, bindings: {} });

  it("plain 2-part target: untouched, no sugar, no hint, registry never loaded", async () => {
    const spy = vi.fn(loader);
    const r = await resolveCrossHostTarget("dev-impl@my-rig", undefined, spy);
    expect(r).toEqual({ ok: true, target: "dev-impl@my-rig", sugarHost: undefined, hint: undefined });
    expect(spy).not.toHaveBeenCalled();
  });

  it("3-part with REGISTERED suffix: host-qualified — target stripped, host extracted", async () => {
    const r = await resolveCrossHostTarget("dev-impl@my-rig@vps-b", undefined, loader, undefined, noLearned, noNetwork);
    expect(r).toEqual({ ok: true, target: "dev-impl@my-rig", sugarHost: "vps-b", hint: undefined });
    // 0.8.2: vps-b's machine id isn't known yet, so on a machine with a network binding the alias route says so beside its
    // result. Red before: the words came with no network binding too, as above.
    expect(await resolveCrossHostTarget("dev-impl@my-rig@vps-b", undefined, loader, undefined, noLearned, onNetwork)).toEqual({
      ok: true, target: "dev-impl@my-rig", sugarHost: "vps-b", hint: undefined,
      notice: "Sent through your registered host 'vps-b'. Its machine id isn't known yet, so OpenRig can't confirm it's the machine 'vps-b' on your network. To choose it explicitly, use --host vps-b. To learn its id, run rig host doctor vps-b." });
  });

  it("3-part with UNREGISTERED suffix: passes through UNCHANGED with the loud hint", async () => {
    const r = await resolveCrossHostTarget("dev-impl@my-rig@nope", undefined, loader, undefined, noLearned, noNetwork);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.target).toBe("dev-impl@my-rig@nope");
      expect(r.sugarHost).toBeUndefined();
      expect(r.hint).toContain("no registered host 'nope'");
      expect(r.hint).toContain("rig host ls");
    }
  });

  it("registry load failure: passthrough + hint (a plain-target failure mode is never added)", async () => {
    const r = await resolveCrossHostTarget("a@b@vps-b", undefined, () => ({ ok: false, error: "no file" }), undefined, noLearned, noNetwork);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.target).toBe("a@b@vps-b");
      expect(r.sugarHost).toBeUndefined();
      expect(r.hint).toContain("vps-b");
    }
  });

  it("--host X + sugar @Y, X≠Y: structured conflict", async () => {
    const r = await resolveCrossHostTarget("dev-impl@my-rig@vps-b", "vps-c", loader, undefined, noLearned);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("ambiguous host");
      expect(r.error).toContain("vps-c");
      expect(r.error).toContain("@vps-b");
    }
  });

  it("--host X + sugar @X (same host twice): fine", async () => {
    const r = await resolveCrossHostTarget("dev-impl@my-rig@vps-b", "vps-b", loader, undefined, noLearned);
    expect(r).toEqual({ ok: true, target: "dev-impl@my-rig", sugarHost: "vps-b", hint: undefined });
  });

  // 0.8.2: a fourth part is the network id (an address adds @<network id> only to leave a network), so it's no longer
  // read as a host candidate after an @-bearing name. One that isn't this machine's network is refused in words.
  it("a 4-part target names a network: not this machine's, so refused (crossing networks isn't supported yet)", async () => {
    const r = await resolveCrossHostTarget("weird@name@extra@vps-b", undefined, loader, undefined, noLearned, noNetwork);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("names the network 'vps-b'");
      expect(r.error).toContain("Crossing networks isn't supported yet.");
    }
  });
});

// ---------------------------------------------------------------------------
// send — the http branch
// ---------------------------------------------------------------------------

describe("send --host (http branch)", () => {
  it.each([false, true])("HTTP native receipts retain request IDs, uncertainty and verification limits (json=%s)", async json => {
    for (const state of ["pending", "submitted", "rejected", "unknown", "reconciled", "erased"]) {
      process.exitCode = undefined; captured.stdoutLines = []; captured.stderrLines = [];
      const unknown = ["unknown", "reconciled", "erased"].includes(state);
      const receipt = { requestId: "native-remote", stage: unknown ? "completed" : state,
        ...(state === "unknown" ? { result: { submissionUnknown: true } } : {}),
        ...(state === "reconciled" ? { reconciliation: "receiver_state_lost" } : {}), ...(state === "erased" ? { erasedAt: "2026-11-16" } : {}) };
      const h = mockClient(() => ({ status: state === "rejected" ? 409 : 200, data: { ok: state !== "rejected", runnerReceipt: receipt } }));
      await sendCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "native@r", "make test", "--verify", ...(json ? ["--json"] : [])], { from: "user" });
      expect(h.calls).toHaveLength(1);
      if (json) expect(JSON.parse(captured.stdoutLines[0]!).result.data).toMatchObject({ runnerReceipt: receipt, verified: false });
      else {
        expect(captured.stdoutLines.join("\n")).not.toContain("Sent to");
        expect(captured.stdoutLines.join("\n")).toContain("request native-remote");
        expect(captured.stdoutLines.join("\n")).toContain("Verified: no (native receipt)");
      }
      expect(process.exitCode).toBe(unknown || state === "rejected" ? 1 : undefined);
    }
  });
  it.each(["\r", "\x1b", "\t", " "])("preserves explicit byte payload and interaction options over HTTP (%#)", async text => {
    const h = mockClient(() => ({ status: 200, data: { ok: true, promptInteraction: "unverified" } }));
    await sendCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", text,
      "--dangerously-interact", "--type-without-checking", "--reason", "explicit key", "--verify"], { from: "user" });
    expect(process.exitCode).toBeUndefined();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/transport/send", body: {
      session: "dev-impl@my-rig", text, dangerouslyInteract: true, typeWithoutChecking: true, reason: "explicit key", verify: true,
    } });
    expect(sshRunnerNeverCalled).not.toHaveBeenCalled();
  });

  it("http host: POSTs the LOCAL body shape (wrapped envelope) to /api/transport/send; ssh runner never invoked; BR-1: session stays 2-part", async () => {
    const h = mockClient(() => ({ status: 200, data: { ok: true } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });

    expect(sshRunnerNeverCalled).not.toHaveBeenCalled();
    expect(h.calls.length).toBe(1);
    const call = h.calls[0]!;
    expect(call.url).toBe("http://vps-b:7433");
    expect(call.method).toBe("POST");
    expect(call.path).toBe("/api/transport/send");
    const body = call.body as Record<string, unknown>;
    expect(body.session).toBe("dev-impl@my-rig"); // BR-1: never member@rig@host
    expect(String(body.text)).toContain("To: dev-impl@my-rig");
    expect(String(body.text)).toContain("hello");
    expect(body.exactText).toBe("hello"); // the remote daemon types this if the seat is a terminal
    expect(call.options?.headers?.Authorization).toBe("Bearer test-token");
    expect(captured.stdoutLines).toContain("[via host=vps-b (http://vps-b:7433)]");
    expect(captured.stdoutLines).toContain("Sent to dev-impl@my-rig");
    expect(process.exitCode).toBeUndefined();
  });

  it("http host: a send the remote daemon kept as a queue row says so, not that it was sent (#5108)", async () => {
    const warning = "'dev-impl@my-rig' is at an interactive prompt (input box busy), so nothing was typed and the prompt was not answered. The message is kept as queue row qitem-kept-1, which the queue delivers at the seat's next turn; kept is not read.";
    const h = mockClient(() => ({ status: 200, data: { ok: true, sessionName: "dev-impl@my-rig", outcome: "queued", sent: false, verified: false,
      qitemId: "qitem-kept-1", reason: "target_needs_input", warning } }));
    await sendCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "one-way notice"], { from: "user" });
    expect(h.calls).toHaveLength(1);
    expect(captured.stdoutLines).toEqual(["[via host=vps-b (http://vps-b:7433)]", `Kept as queue row qitem-kept-1 for dev-impl@my-rig; not typed. ${warning}`]);
    expect(captured.stdoutLines.join("\n")).not.toContain("Sent to");
    expect(process.exitCode).toBeUndefined();
  });

  it("http host: tells the remote daemon the send came from another host, and prints its advisory as given", async () => {
    const advisory = "This message carries no sender identity, so dev-impl@my-rig has no way of knowing who sent it, and it created no queue task and no return route. It came from another host.";
    const h = mockClient(() => ({ status: 200, data: { ok: true, submission: "unconfirmed", warning: advisory } }));
    await sendCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "Build the login page"], { from: "user" });
    expect(h.calls).toHaveLength(1);
    expect((h.calls[0]!.body as Record<string, unknown>).fromAnotherHost).toBe(true);
    expect(captured.stdoutLines).toContain(`Advisory: ${advisory}`);
    expect(process.exitCode).toBeUndefined();
  });

  it.each(["confirmed", "unconfirmed"])("http host: reports a %s typed submission without overstating receipt", async (submission) => {
    const h = mockClient(() => ({ status: 200, data: { ok: true, submission } }));
    await sendCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    expect(h.calls).toHaveLength(1);
    expect(sshRunnerNeverCalled).not.toHaveBeenCalled();
    if (submission === "unconfirmed") {
      expect(captured.stdoutLines).toContain("Typed into dev-impl@my-rig, unconfirmed: OpenRig couldn't confirm the agent took it.");
      expect(captured.stdoutLines).not.toContain("Sent to dev-impl@my-rig");
    } else {
      expect(captured.stdoutLines).toContain("Sent to dev-impl@my-rig");
    }
    expect(process.exitCode).toBeUndefined();
  });

  // S3 wave-1 fix round 1 (r2 F2): the http cross-host leg cannot run the
  // pane-effect check from the origin host — with --verify it must say so
  // honestly instead of echoing the remote transport verdict as if verified.
  it("http host + --verify: reports the effect check as UNCHECKED (transport-level verdict only), never a silent effect claim", async () => {
    const h = mockClient(() => ({ status: 200, data: { ok: true, verified: true, outcome: "delivered" } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--verify"], { from: "user" });

    const out = captured.stdoutLines.join("\n");
    expect(out).toContain("Verified: yes"); // the remote transport verdict, still rendered
    expect(out).toMatch(/unchecked/i); // and honestly labeled as effect-unchecked
    expect(out).toMatch(/transport-level only|not verifiable from this host|does not run cross-host/i);
  });

  it("--raw skips the envelope: exact text passthrough", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "/compact", "--raw"], { from: "user" });
    const body = h.calls[0]!.body as Record<string, unknown>;
    expect(body.text).toBe("/compact");
  });

  it("anonymous (URL-only) http host: POSTs with NO Authorization header; still succeeds", async () => {
    const h = mockClient(() => ({ status: 200, data: { ok: true } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "anon-b", "dev-impl@my-rig", "hello"], { from: "user" });
    expect(h.calls.length).toBe(1);
    const headers = h.calls[0]!.options?.headers ?? {};
    expect("Authorization" in headers).toBe(false);
    expect(captured.stdoutLines).toContain("Sent to dev-impl@my-rig");
    expect(process.exitCode).toBeUndefined();
  });

  it("sugar target dev-impl@my-rig@vps-b routes http with the STRIPPED session", async () => {
    const h = mockClient((call) => call.path === "/api/network/bindings" ? { status: 200, data: { bindings: [] } } : { status: 200, data: {} });
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig@vps-b", "hello"], { from: "user" });
    // 0.8.2: vps-b's machine id isn't known, so the local daemon's network view is read first (here it lists no network
    // connections, so nothing is said; an unreadable view is said, in its own test); then the one remote call.
    expect(h.calls.map((c) => c.path)).toEqual(["/api/network/bindings", "/api/transport/send"]);
    expect((h.calls[1]!.body as Record<string, unknown>).session).toBe("dev-impl@my-rig");
    expect(h.calls[1]!.url).toBe("http://vps-b:7433");
    expect(captured.stderrLines.join("\n")).not.toContain("machine id isn't known yet");
  });

  it("--host conflict with a DIFFERENT sugar host: structured error, zero remote calls", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-c", "dev-impl@my-rig@vps-b", "hello"], { from: "user" });
    expect(h.calls.length).toBe(0);
    expect(captured.stderrLines.join("\n")).toContain("ambiguous host");
    expect(process.exitCode).toBe(1);
  });

  it("persisted selection drives the http branch when no --host and no sugar", async () => {
    process.env.OPENRIG_HOST_SELECTED = "vps-b";
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig", "hello"], { from: "user" });
    expect(h.calls.length).toBe(1);
    expect(h.calls[0]!.url).toBe("http://vps-b:7433");
  });

  it("explicit --host beats the persisted selection", async () => {
    process.env.OPENRIG_HOST_SELECTED = "vps-b";
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-c", "dev-impl@my-rig", "hello"], { from: "user" });
    expect(h.calls[0]!.url).toBe("http://vps-c:7433");
  });

  it("sugar beats the persisted selection", async () => {
    process.env.OPENRIG_HOST_SELECTED = "vps-c";
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig@vps-b", "hello"], { from: "user" });
    expect(h.calls.find((c) => c.path === "/api/transport/send")!.url).toBe("http://vps-b:7433");
  });

  it("--verify prints the REMOTE verdict verbatim (remote-authoritative, never locally synthesized)", async () => {
    const h = mockClient(() => ({ status: 200, data: { verified: true, outcome: "delivered" } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--verify"], { from: "user" });
    expect(captured.stdoutLines).toContain("Verified: yes");
    expect(captured.stdoutLines).toContain("Delivery: delivered (message landed; render confirmed)");
    expect((h.calls[0]!.body as Record<string, unknown>).verify).toBe(true);
  });

  it("--verify on a remote send its agent reported taking says so, not that the render was confirmed", async () => {
    const h = mockClient(() => ({ status: 200, data: { verified: true, outcome: "delivered", submission: "reported" } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--verify"], { from: "user" });
    expect(captured.stdoutLines).toContain("Verified: yes");
    expect(captured.stdoutLines).toContain("Delivery: delivered (the agent reported taking it)");
    expect(captured.stdoutLines.join("\n")).not.toContain("render confirmed");
  });

  it("--verify with no remote verdict field prints Verified: no (no local invention)", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--verify"], { from: "user" });
    expect(captured.stdoutLines).toContain("Verified: no");
  });

  it("remote advisory (unknown actorSession) surfaces as the non-blocking Advisory line", async () => {
    const h = mockClient(() => ({ status: 200, data: { warning: "actor session unknown on this host" } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    expect(captured.stdoutLines.some((l) => l.startsWith("Advisory:"))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("G8 auth seam: a 401 surfaces as the structured permission-gate step with the remote's own error text", async () => {
    const h = mockClient(() => ({ status: 401, data: { error: "terminal bearer mismatch" } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("permission-gate");
    expect(err).toContain("terminal bearer mismatch");
    expect(err).toContain("host=vps-b");
    expect(process.exitCode).toBe(1);
  });

  it("network failure surfaces as remote-daemon-unreachable, host named, never a hang", async () => {
    const h = mockClient(() => new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed (ECONNREFUSED)", "ECONNREFUSED"));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("remote-daemon-unreachable");
    expect(err).toContain("host=vps-b");
    expect(err).not.toContain("UNCONFIRMED");
    expect(process.exitCode).toBe(1);
  });

  it("--wait-for-idle sizes the http deadline: waitForIdleMs + the cross-host send budget", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--wait-for-idle", "30"], { from: "user" });
    expect(h.calls[0]!.options?.timeoutMs).toBe(30_000 + 60_000);
    expect((h.calls[0]!.body as Record<string, unknown>).waitForIdleMs).toBe(30_000);
  });

  it("--wait-for-idle longer than 300 s is one request to the remote carrying the whole wait", async () => {
    const h = mockClient(() => ({ status: 200, data: { ok: true } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--wait-for-idle", "400"], { from: "user" });
    expect(h.calls.map((c) => [(c.body as Record<string, unknown>).waitForIdleMs, c.options?.timeoutMs])).toEqual([[400_000, 400_000 + 60_000]]);
  });

  it("a cross-host send waits 60 s for the remote to deliver, not the 5 s read default", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    expect(h.calls[0]!.options?.timeoutMs).toBe(60_000);
  });

  it("a remote that delivers after more than the client's default wait reports the send, not a failure", { timeout: 10_000 }, async () => {
    // Reproduces the desktop finding: the remote answered /api/transport/send after the old 5 s client deadline. The
    // client's default wait is injected as 500 ms and the remote answers after 700 ms, keeping that order.
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    let sends = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url !== "/api/transport/send") { res.writeHead(404).end("{}"); return; }
        sends++;
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, sessionName: "dev-impl@my-rig" }));
        }, 700);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const deps = httpDeps(mockClient(() => ({ status: 200, data: {} })), {
        clientFactory: (u: string) => new DaemonClient(u, { timeoutMs: 500 }) as never,
        hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "slow-b", transport: "http", url }] } }),
      });
      await sendCommand(deps).parseAsync(["--host", "slow-b", "dev-impl@my-rig", "hello"], { from: "user" });
      expect(sends).toBe(1);
      expect(captured.stdoutLines).toContain("Sent to dev-impl@my-rig");
      expect(captured.stderrLines.join("\n")).not.toContain("unreachable");
      expect(process.exitCode).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it.each([
    ["timed out", new DaemonTimeoutError("The OpenRig daemon at http://vps-b:7433 did not respond in time: Request to http://vps-b:7433/api/transport/send timed out after 30000ms")],
    ["had its connection dropped", new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed (UND_ERR_SOCKET)", "UND_ERR_SOCKET")],
    ["had its connection reset", new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed (ECONNRESET)", "ECONNRESET")],
    ["failed with no cause code", new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed")],
    ["got an unreadable response", new DaemonResponseError(200, "")],
  ])("a send that %s reads as unconfirmed with check-first guidance, never as unreachable", async (_label, failure) => {
    const h = mockClient(() => failure);
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("cross-host (host=vps-b, http://vps-b:7433): http remote-outcome-unknown:");
    expect(err).toContain("Delivery UNCONFIRMED — the remote daemon may have received and delivered the message.");
    expect(err).toContain("rig capture dev-impl@my-rig --host vps-b");
    expect(err).toContain("off-screen");
    expect(err).toContain("does not prove non-delivery");
    expect(err).toContain("duplicate");
    expect(err).not.toContain("remote-daemon-unreachable");
    expect(captured.stdoutLines).not.toContain("Sent to dev-impl@my-rig");
    expect(process.exitCode).toBe(1);
  });

  it("json: an unconfirmed send carries the outcome-unknown step and the check-first action", async () => {
    const h = mockClient(() => new DaemonTimeoutError("The OpenRig daemon at http://vps-b:7433 did not respond in time"));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--json"], { from: "user" });
    const parsed = JSON.parse(captured.stdoutLines[0]!) as Record<string, any>;
    expect(parsed.result).toMatchObject({ ok: false, failedStep: "remote-outcome-unknown", outcomeUnknown: true });
    expect(parsed.error.fact).toContain("did not respond in time");
    expect(parsed.error.consequence).toContain("Delivery UNCONFIRMED");
    expect(parsed.error.action).toContain("rig capture dev-impl@my-rig --host vps-b");
    expect(process.exitCode).toBe(1);
  });

  it.each(["EHOSTDOWN", "ENETDOWN", "EHOSTUNREACH", "EPERM"])("a code the kernel can also report on a live socket (%s) reads as unconfirmed, not unreachable", async (code) => {
    const h = mockClient(() => new DaemonConnectionError(`Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed (${code})`, code));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--json"], { from: "user" });
    const parsed = JSON.parse(captured.stdoutLines[0]!) as Record<string, any>;
    expect(parsed.result).toMatchObject({ ok: false, failedStep: "remote-outcome-unknown", outcomeUnknown: true });
    expect(parsed.error.action).toContain("does not prove non-delivery");
    expect(process.exitCode).toBe(1);
  });

  it.each(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"])("a connection that never reached the remote (%s) still reads as unreachable", async (code) => {
    const h = mockClient(() => new DaemonConnectionError(`Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed (${code})`, code));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--json"], { from: "user" });
    const parsed = JSON.parse(captured.stdoutLines[0]!) as Record<string, any>;
    expect(parsed.result.failedStep).toBe("remote-daemon-unreachable");
    expect(parsed.result.outcomeUnknown).toBeUndefined();
    expect(parsed.error).toBeUndefined();
    expect(process.exitCode).toBe(1);
  });

  it("fan-out×host guard kept verbatim: --host + --rig rejected before any call", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "--rig", "my-rig", "hello"], { from: "user" });
    expect(h.calls.length).toBe(0);
    expect(captured.stderrLines.join("\n")).toContain("single-seat sends only");
    expect(process.exitCode).toBe(1);
  });

  it("unknown --host: structured unknown-host with the sugar hint appended when the target was 3-part-shaped", async () => {
    // An explicit --host is the transport choice: the address goes to that host unchanged and this machine's network bindings
    // aren't read, as before 0.8.2. Red before: an unknown location read them first, even with --host.
    const h = mockClient((call) => call.path === "/api/network/bindings" ? { status: 200, data: { bindings: [] } } : { status: 200, data: {} });
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "ghost", "dev-impl@my-rig@nope", "hello"], { from: "user" });
    expect(h.calls.map((c) => `${c.method} ${c.path}`)).toEqual([]);
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("host=ghost");
    expect(err).toContain("no registered host 'nope'");
    expect(process.exitCode).toBe(1);
  });

  // The remote found no seat by that name: the message reached no one. Red before: exit 0 without --verify, and the target's
  // unknown-location hint wasn't printed (capture printed it for the same address).
  it("a recorded send to a location the host doesn't know: Recorded, not delivered, the location hint, exit 1", async () => {
    const h = mockClient(() => ({ status: 200, data: { ok: true, outcome: "recorded", sent: false, persisted: true, outboxIds: ["outbox-fixture"],
      warning: "Message recorded in the sender outbox, not delivered. No forwarding or automatic reassignment was performed.",
      destinationStatus: { status: "missing", message: "No local rig my-rig@nope; no live seat by this name on this daemon. The row keeps the exact destination." } } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig@nope", "hello"], { from: "user" });
    expect(h.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/transport/send"]);
    expect(captured.stdoutLines.join("\n")).toContain("Recorded, not delivered to dev-impl@my-rig@nope.");
    expect(captured.stdoutLines.join("\n")).not.toContain("Sent to");
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("Destination status: No local rig my-rig@nope");
    expect(err).toContain("hint: no registered host 'nope'");
    expect(process.exitCode).toBe(1);
  });

  it("json envelope: cross_host {host, target, transport:http} + the raw result", async () => {
    const h = mockClient(() => ({ status: 200, data: { verified: true } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--json"], { from: "user" });
    const parsed = JSON.parse(captured.stdoutLines[0]!) as Record<string, any>;
    expect(parsed.cross_host).toEqual({ host: "vps-b", target: "http://vps-b:7433", transport: "http" });
    expect(parsed.result.ok).toBe(true);
    expect(parsed.result.data.verified).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// capture — the http branch
// ---------------------------------------------------------------------------

describe("capture --host (http branch)", () => {
  it("http host: POSTs the LOCAL body shape to /api/transport/capture and renders the single result under the banner", async () => {
    const h = mockClient(() => ({ status: 200, data: { content: "pane content here" } }));
    const cmd = captureCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--lines", "50"], { from: "user" });
    expect(sshRunnerNeverCalled).not.toHaveBeenCalled();
    const call = h.calls[0]!;
    expect(call.path).toBe("/api/transport/capture");
    expect(call.body).toEqual({ lines: 50, session: "dev-impl@my-rig", inputBox: true });
    expect(captured.stdoutLines).toContain("[via host=vps-b (http://vps-b:7433)]");
    expect(captured.stdoutLines).toContain("pane content here");
  });

  it("http host: a non-positive --lines posts the documented default of 20, not 0", async () => {
    const h = mockClient(() => ({ status: 200, data: { content: "pane content here" } }));
    const cmd = captureCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--lines=0"], { from: "user" });
    expect(h.calls[0]!.body).toEqual({ lines: 20, session: "dev-impl@my-rig", inputBox: true });
  });

  it("anonymous (URL-only) http host: capture POSTs with NO Authorization header; still succeeds", async () => {
    const h = mockClient(() => ({ status: 200, data: { content: "pane content here" } }));
    const cmd = captureCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "anon-b", "dev-impl@my-rig"], { from: "user" });
    expect(h.calls.length).toBe(1);
    const headers = h.calls[0]!.options?.headers ?? {};
    expect("Authorization" in headers).toBe(false);
    expect(captured.stdoutLines).toContain("pane content here");
  });

  it("multi-target (--rig/--pod) rides the http branch with per-target rendering", async () => {
    const h = mockClient(() => ({
      status: 200,
      data: { results: [
        { sessionName: "a@r", ok: true, content: "aaa" },
        { sessionName: "b@r", ok: false, error: "no pane" },
      ] },
    }));
    const cmd = captureCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "--rig", "r"], { from: "user" });
    expect((h.calls[0]!.body as Record<string, unknown>).rig).toBe("r");
    expect(captured.stdoutLines).toContain("--- a@r ---");
    expect(captured.stdoutLines).toContain("aaa");
    expect(captured.stdoutLines.join("\n")).toContain("no pane");
  });

  it("sugar target routes http with the stripped session (BR-1)", async () => {
    const h = mockClient(() => ({ status: 200, data: { content: "x" } }));
    const cmd = captureCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig@vps-b"], { from: "user" });
    expect((h.calls.find((c) => c.path === "/api/transport/capture")!.body as Record<string, unknown>).session).toBe("dev-impl@my-rig");
  });

  it("ssh host still takes the ssh shell-out (branch selection)", async () => {
    const sshCalls: { argv?: readonly string[] } = {};
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = captureCommand(httpDeps(h, {
      crossHostRun: (async (_hh: never, argv: readonly string[]) => {
        sshCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "remote pane\n", stderr: "", remoteExitCode: 0 } as CrossHostResult;
      }) as never,
    }));
    await cmd.parseAsync(["--host", "vm-ssh", "dev-impl@my-rig"], { from: "user" });
    expect(h.calls.length).toBe(0); // http client never touched for an ssh host
    expect(sshCalls.argv).toEqual(["rig", "capture", "dev-impl@my-rig"]); // no --lines: the remote's default stays the default
  });

  it("http host: an explicit --lines N cuts the remote capture to its last N lines, in text and JSON", async () => {
    const pane = Array.from({ length: 26 }, (_, i) => `row${i + 1}`).join("\n") + "\n";
    const h = mockClient(() => ({ status: 200, data: { ok: true, sessionName: "dev-impl@my-rig", content: pane, lines: 5 } }));
    await captureCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--lines", "5"], { from: "user" });
    expect(h.calls[0]!.body).toEqual({ lines: 5, session: "dev-impl@my-rig", inputBox: true });
    expect(captured.stdoutLines).toContain("row22\nrow23\nrow24\nrow25\nrow26\n");
    expect(captured.stderrLines).toContain("[rig capture: dev-impl@my-rig: 21 earlier lines not shown; last 5 shown; activity unknown: rig ps --nodes]");

    captured.stdoutLines.length = 0;
    await captureCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--lines", "5", "--json"], { from: "user" });
    const parsed = JSON.parse(captured.stdoutLines[0]!) as Record<string, any>;
    expect(parsed.result.data).toMatchObject({ lines: 5, requestedLines: 5, omittedLines: 21 });
  });
});

describe("capture --host outcome status", () => {
  it.each([false, true])("preserves HTTP-200 rig capture status with expected unavailable target and json=%s", async (json) => {
    const h = mockClient(() => ({ status: 200, data: { results: [
      { ok: true, sessionName: "one@rig", content: "kept bytes" },
      { ok: false, sessionName: "two@rig", error: "external CLI capture is not available" },
    ] } }));
    await captureCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "--rig", "rig", ...(json ? ["--json"] : [])], { from: "user" });
    expect(captured.stdoutLines.join("\n")).toContain("kept bytes");
    expect(captured.stdoutLines.join("\n")).toContain("external CLI capture is not available");
    expect(process.exitCode).toBeUndefined();
  });
  it("does not turn successful empty capture bytes into an error", async () => {
    const h = mockClient(() => ({ status: 200, data: { results: [{ ok: true, sessionName: "empty@rig", content: "" }] } }));
    await captureCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "--rig", "rig"], { from: "user" });
    expect(captured.stdoutLines.join("\n")).not.toContain("error:");
    expect(process.exitCode).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// transcript — net-new cross-host observe (http-only)
// ---------------------------------------------------------------------------

describe("transcript --host (net-new, CLI-direct GET)", () => {
  it("tail: GETs the exact local route path against the remote and renders origin shape verbatim", async () => {
    const h = mockClient(() => ({ status: 200, data: { content: "line1\nline2" } }));
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--tail", "100"], { from: "user" });
    const call = h.calls[0]!;
    expect(call.method).toBe("GET");
    expect(call.path).toBe("/api/transcripts/dev-impl%40my-rig/tail?lines=100");
    expect(captured.stdoutLines).toContain("[via host=vps-b (http://vps-b:7433)]");
    expect(captured.stdoutLines).toContain("line1");
    expect(captured.stdoutLines).toContain("line2");
  });

  it("grep: GETs the grep route and renders matches", async () => {
    const h = mockClient(() => ({ status: 200, data: { matches: ["hit one", "hit two"] } }));
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig@vps-b", "--grep", "hit"], { from: "user" });
    // After the local network view, read for vps-b, whose machine id isn't known.
    expect(h.calls.map((c) => c.path)).toEqual(["/api/network/bindings", "/api/transcripts/dev-impl%40my-rig/grep?pattern=hit"]);
    expect(captured.stdoutLines).toContain("hit one");
    expect(captured.stdoutLines).toContain("hit two");
  });

  it("an empty --grep takes precedence over --tail on the selected host", async () => {
    const h = mockClient(() => ({ status: 200, data: { matches: ["first line", "last line"] } }));
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--tail", "1", "--grep", ""], { from: "user" });
    expect(h.calls[0]!.path).toBe("/api/transcripts/dev-impl%40my-rig/grep?pattern=");
    expect(captured.stdoutLines).toEqual(["[via host=vps-b (http://vps-b:7433)]", "first line", "last line"]);
    expect(process.exitCode).toBeUndefined();
  });

  it("ssh host: the structured transport-requirement error (http-only verb, never silent)", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vm-ssh", "dev-impl@my-rig"], { from: "user" });
    expect(h.calls.length).toBe(0);
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("SSH transport");
    expect(err).toContain("host=vm-ssh");
    expect(process.exitCode).toBe(1);
  });

  it("unknown host: the same unknown-host step class as the other verbs", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "ghost", "dev-impl@my-rig"], { from: "user" });
    expect(h.calls.length).toBe(0);
    expect(captured.stderrLines.join("\n")).toContain("host=ghost");
    expect(process.exitCode).toBe(1);
  });

  it("selection-driven cross-host works for the net-new verb too", async () => {
    process.env.OPENRIG_HOST_SELECTED = "vps-b";
    const h = mockClient(() => ({ status: 200, data: { content: "x" } }));
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig", "--tail", "10"], { from: "user" });
    expect(h.calls.length).toBe(1);
    expect(h.calls[0]!.url).toBe("http://vps-b:7433");
  });

  it("arch n2: the transcript read is UNGATED — it SUCCEEDS under the exact wrong-terminal-bearer scenario that permission-gates send", async () => {
    // ONE remote posture, two verbs: /api/transport/* gates on the remote's
    // terminal bearer (401 when it differs); /api/transcripts/* is the
    // shipped ungated read route and serves the same caller fine. The proof
    // matrix must never treat the auth-fail class as uniform across verbs.
    const wrongBearerRemote = (call: RecordedCall) =>
      call.path.startsWith("/api/transport/")
        ? { status: 401, data: { error: "terminal bearer mismatch" } }
        : { status: 200, data: { content: "remote transcript line" } };

    // send: permission-gate.
    const hSend = mockClient(wrongBearerRemote);
    await sendCommand(httpDeps(hSend)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("permission-gate");
    expect(process.exitCode).toBe(1);

    // transcript against the SAME remote: succeeds, renders, exit clean —
    // and never becomes permission-gate.
    process.exitCode = undefined;
    captured.stdoutLines = [];
    captured.stderrLines = [];
    const hTranscript = mockClient(wrongBearerRemote);
    await transcriptCommand(httpDeps(hTranscript)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--tail", "5"], { from: "user" });
    expect(captured.stdoutLines).toContain("remote transcript line");
    expect(captured.stderrLines.join("\n")).not.toContain("permission-gate");
    expect(process.exitCode).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// broadcast — net-new cross-host coordinate (http-only; --host + selection, NO sugar)
// ---------------------------------------------------------------------------

describe("broadcast --host (net-new, CLI-direct POST)", () => {
  it.each([false, true])("HTTP broadcast unknown native custody has the same failing exit in either encoding (json=%s)", async json => {
    const h = mockClient(() => ({ status: 200, data: { total: 1, sent: 0, failed: 0, indeterminateNative: 1,
      results: [{ ok: true, sessionName: "native@r", runnerReceipt: { requestId: "unknown", stage: "completed", reconciliation: "receiver_state_lost" } }] } }));
    await broadcastCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "message", ...(json ? ["--json"] : [])], { from: "user" });
    expect(process.exitCode).toBe(1);
    if (json) expect(JSON.parse(captured.stdoutLines[0]!).result.data.indeterminateNative).toBe(1);
    else expect(captured.stdoutLines.join("\n")).toContain("native effect unknown");
  });
  it("http host: POSTs the LOCAL body verbatim; per-target results print verbatim; clean fan-out exits 0", async () => {
    const h = mockClient(() => ({
      status: 200,
      data: { results: [
        { sessionName: "a@remote-rig", ok: true },
        { sessionName: "b@remote-rig", ok: true },
      ], sent: 2, total: 2, failed: 0 },
    }));
    const cmd = broadcastCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "--rig", "remote-rig", "coordinate"], { from: "user" });
    const call = h.calls[0]!;
    expect(call.path).toBe("/api/transport/broadcast");
    // P21 fix (203078d7) + P18: the cross-host broadcast CARRIES the enveloped-fan-out marker (it was dropped
    // → the remote rendered raw while the local path wrapped). Its PRESENCE is the signal; its VALUE is the
    // resolved seat, or the honest "<unknown sender>" fall-open when env-less (P18 delivers-and-labels rather
    // than refusing) — and IGNORED by the daemon, which derives the From: from the auto-stamped
    // X-OpenRig-Session. Strict body + any-string marker (robust to either sender value).
    expect(call.body).toEqual({ text: "coordinate", force: undefined, rig: "remote-rig", envelopeSender: expect.any(String) });
    expect(captured.stdoutLines).toContain("[via host=vps-b (http://vps-b:7433)]");
    expect(captured.stdoutLines).toContain("a@remote-rig: sent");
    expect(captured.stdoutLines).toContain("2/2 delivered");
    expect(process.exitCode).toBeUndefined();
  });

  it("partial fan-out: per-target honesty verbatim + NON-ZERO exit (never summarized clean)", async () => {
    const h = mockClient(() => ({
      status: 200,
      data: { results: [
        { sessionName: "a@r", ok: true },
        { sessionName: "b@r", ok: false, error: "seat dead" },
      ], sent: 1, total: 2, failed: 1 },
    }));
    const cmd = broadcastCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "--rig", "r", "msg"], { from: "user" });
    expect(captured.stdoutLines.join("\n")).toContain("b@r: FAILED — seat dead");
    expect(captured.stdoutLines).toContain("1/2 delivered");
    expect(process.exitCode).toBe(1);
  });

  it("names its OWN fan-out budget at the call site (not the read-class default)", async () => {
    const h = mockClient(() => ({ status: 200, data: { results: [], sent: 0, total: 0, failed: 0 } }));
    const cmd = broadcastCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "msg"], { from: "user" });
    expect(h.calls[0]!.options?.timeoutMs).toBe(30_000);
  });

  it("a --host broadcast that timed out says it may still be running there and not to retry it whole", async () => {
    const h = mockClient(() => new DaemonTimeoutError("The OpenRig daemon at http://vps-b:7433 did not respond in time: Request to http://vps-b:7433/api/transport/broadcast timed out after 30000ms"));
    await broadcastCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "--rig", "r", "msg"], { from: "user" });
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("may still be running on vps-b");
    expect(err).toContain("Don't retry the whole broadcast");
    expect(err).toContain("A missing receipt is not proof of non-delivery");
    expect(err).toContain("relay@my-rig's outbox on vps-b (on that host: rig queue outbox-list relay@my-rig --limit 1000)");
    expect(process.exitCode).toBe(1);
  });

  it("a --host broadcast whose outcome is unknown names the outbox under the origin triple the request carried", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "dev50@v-rig");
    const home = mkdtempSync(join(tmpdir(), "origin-broadcast-hint-"));
    vi.stubEnv("OPENRIG_DB", join(home, "origin.sqlite"));
    const db = new Database(process.env.OPENRIG_DB!);
    db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT); INSERT INTO self_host_identity VALUES (1, 'origin-host')");
    db.close();
    try {
      // the connection drops after the request went out: the remote may have recorded rows under the carried sender
      const realClientFactory = (url: string) => new DaemonClient(url, {
        fetchImpl: (async () => { throw new Error("other side closed"); }) as unknown as typeof fetch,
      });
      const lifecycleDeps = { exists: () => false, fetch: async () => ({ ok: false }) } as never;
      await broadcastCommand(httpDeps(mockClient(() => ({ status: 200, data: {} })), { clientFactory: realClientFactory, lifecycleDeps }))
        .parseAsync(["--host", "vps-b", "--rig", "r", "msg"], { from: "user" });
      expect(captured.stderrLines.join("\n")).toContain(
        "dev50@v-rig@origin-host's outbox on vps-b (on that host: rig queue outbox-list dev50@v-rig@origin-host --limit 1000)");
      expect(process.exitCode).toBe(1);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("a --host --json broadcast that timed out carries the same recovery hint", async () => {
    const h = mockClient(() => new DaemonTimeoutError("The OpenRig daemon at http://vps-b:7433 did not respond in time: Request to http://vps-b:7433/api/transport/broadcast timed out after 30000ms"));
    await broadcastCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "--rig", "r", "msg", "--json"], { from: "user" });
    const out = JSON.parse(captured.stdoutLines[0]!);
    expect(out.result.outcomeUnknown).toBe(true);
    expect(out.hint).toContain("may still be running on vps-b");
    expect(out.hint).toContain("Don't retry the whole broadcast");
    expect(process.exitCode).toBe(1);
  });

  it("a senderless --host broadcast that timed out points to rig capture, not to an outbox it never got", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    const h = mockClient(() => new DaemonTimeoutError("The OpenRig daemon at http://vps-b:7433 did not respond in time: Request to http://vps-b:7433/api/transport/broadcast timed out after 30000ms"));
    await broadcastCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "--rig", "r", "msg"], { from: "user" });
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("may still be running on vps-b");
    expect(err).toContain("rig capture <seat> --host vps-b");
    expect(err).not.toContain("outbox");
    expect(process.exitCode).toBe(1);
  });

  it("--timeout <seconds> replaces the 30 s cross-host wait", async () => {
    const h = mockClient(() => ({ status: 200, data: { results: [], sent: 0, total: 0, failed: 0 } }));
    await broadcastCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "--timeout", "120", "msg"], { from: "user" });
    expect(h.calls[0]!.options?.timeoutMs).toBe(120_000);
  });

  it("the text positional is NEVER sugar-parsed: a message containing a@b@vps-b broadcasts locally intact when no host is set", async () => {
    // No --host, no selection: the local path runs. lifecycleDeps is a stub,
    // so the local path fails on daemon status — the assertion is that the
    // REMOTE client was never called and the message was not reinterpreted.
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = broadcastCommand(httpDeps(h, { lifecycleDeps: { getStatus: async () => ({ state: "stopped" }) } as never }));
    await cmd.parseAsync(["ping a@b@vps-b please"], { from: "user" }).catch(() => undefined);
    expect(h.calls.length).toBe(0);
  });

  it("ssh host: structured transport-requirement error (http-only verb)", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = broadcastCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vm-ssh", "--rig", "r", "msg"], { from: "user" });
    expect(h.calls.length).toBe(0);
    expect(captured.stderrLines.join("\n")).toContain("SSH transport");
    expect(process.exitCode).toBe(1);
  });

  it("selection-driven cross-host broadcast", async () => {
    process.env.OPENRIG_HOST_SELECTED = "vps-b";
    const h = mockClient(() => ({ status: 200, data: { results: [], sent: 0, total: 0, failed: 0 } }));
    const cmd = broadcastCommand(httpDeps(h));
    await cmd.parseAsync(["--rig", "r", "msg"], { from: "user" });
    expect(h.calls.length).toBe(1);
    expect(h.calls[0]!.url).toBe("http://vps-b:7433");
  });

  // A4 PIN 1 — THE MONEY PIN (the receipt's exact failure). A broadcast relayed over HTTP stamps the
  // ORIGIN triple member@rig@<origin selfHostId> on X-OpenRig-Session, so the remote daemon renders the
  // ORIGIN host (not its own). End-to-end through the REAL broadcast --host path: a real DaemonClient
  // stamps the header using the local durable singleton even when the target reports another id.
  it("PIN 1 (money) — broadcast --host stamps the ORIGIN triple on X-OpenRig-Session (remote renders the origin, not the destination)", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "dev50@v-rig"); // 2-part seat
    vi.stubEnv("OPENRIG_URL", "http://forwarded-endpoint:7433");
    const home = mkdtempSync(join(tmpdir(), "origin-broadcast-"));
    vi.stubEnv("OPENRIG_DB", join(home, "origin.sqlite"));
    const db = new Database(process.env.OPENRIG_DB!);
    db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT); INSERT INTO self_host_identity VALUES (1, 'origin-host')");
    db.close();
    try {
      const wire: { headers: Record<string, string> } = { headers: {} };
      const realClientFactory = (url: string) => new DaemonClient(url, {
        fetchImpl: (async (_u: string, init: RequestInit) => {
          wire.headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
          return new Response(JSON.stringify({ results: [], sent: 0, total: 0, failed: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
        }) as unknown as typeof fetch,
      });
      // A destination identity must never become the source identity.
      const lifecycleDeps = {
        exists: () => false,
        fetch: async (u: string) => (u.includes("/healthz")
          ? { ok: true, json: async () => ({ selfHostId: "destination-host" }) }
          : { ok: false }),
      } as never;
      const deps = httpDeps(mockClient(() => ({ status: 200, data: {} })), { clientFactory: realClientFactory, lifecycleDeps });
      const cmd = broadcastCommand(deps);
      await cmd.parseAsync(["--host", "vps-b", "--rig", "remote-rig", "coordinate"], { from: "user" });
      expect(wire.headers[SENDER_IDENTITY_HEADER]).toBe("dev50@v-rig@origin-host"); // ORIGIN triple, not "dev50@v-rig@vps-b"
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  // When local durable origin is unavailable, delivery continues with an explicit uncertainty marker.
  it("PIN 5 (fail-open) — local selfHostId unavailable ⇒ 2-part header, broadcast still ships", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "dev50@v-rig");
    vi.stubEnv("OPENRIG_URL", "http://local-daemon:7433");
    const wire: { headers: Record<string, string> } = { headers: {} };
    const realClientFactory = (url: string) => new DaemonClient(url, {
      fetchImpl: (async (_u: string, init: RequestInit) => {
        wire.headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
        return new Response(JSON.stringify({ results: [], sent: 0, total: 0, failed: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const lifecycleDeps = { exists: () => false, fetch: async () => ({ ok: false }) } as never; // /healthz fails ⇒ no selfHostId
    const deps = httpDeps(mockClient(() => ({ status: 200, data: {} })), { clientFactory: realClientFactory, lifecycleDeps });
    const cmd = broadcastCommand(deps);
    await cmd.parseAsync(["--host", "vps-b", "--rig", "remote-rig", "coordinate"], { from: "user" });
    expect(wire.headers[SENDER_IDENTITY_HEADER]).toBe("dev50@v-rig"); // 2-part, fail-open — no new failure mode
    expect(wire.headers["X-OpenRig-Origin-Unknown"]).toBe("true");
    expect(captured.stderrLines.join("\n")).toContain("Origin instance unknown");
  });
});

// ---------------------------------------------------------------------------
// 0.8.2 — the address steps through the three terminal verbs.
// An address is pod-seat@rig@location; @<network id> is added only to leave a network. These verbs never reach the
// network, so a location this machine doesn't know is refused when it's on one, and a network view that can't be read
// refuses nothing. Capture and transcript read this machine's own id the way send does.
// ---------------------------------------------------------------------------

describe("send, capture and transcript — the 0.8.2 address steps", () => {
  const LOCAL = "http://local-daemon:7433";
  const SELF = "host-5e1f0000";
  const NET = "net7f3a9c";
  const ROWS_REGISTRY: HostRegistryLoadResult = {
    ok: true,
    registry: {
      hosts: [
        { id: "vps-b", transport: "http", url: "http://vps-b:7433", bearer_env: "MH4_TEST_BEARER" },
        { id: "laptop", transport: "http", url: "http://laptop:7433", hostId: "host-1a2b3c4d" },
        { id: "cloud1", transport: "http", url: "http://cloud1:7433" },
      ],
    },
  };
  const ACTIVE = [{ state: "active", networkId: NET }];
  const NETWORK_WORDS = (address: string) =>
    `'${address.split("@")[2]}' isn't a machine this one knows. If \`${address}\` is on your network, give it work with \`rig queue create --destination ${address}\`.`;
  const CLOUD1_NOTICE = "Sent through your registered host 'cloud1'. Its machine id isn't known yet, so OpenRig can't confirm it's the "
    + "machine 'cloud1' on your network. To choose it explicitly, use --host cloud1. To learn its id, run rig host doctor cloud1.";
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "address-rows-"));
    vi.stubEnv("OPENRIG_HOME", home); // no learned host bindings from the machine running the test
    vi.stubEnv("OPENRIG_URL", LOCAL);
  });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  /** The local daemon answers its self-host id on /healthz, and its network bindings on GET /api/network/bindings. */
  function rowsHarness(networkBindings: unknown[], other: { status: number; data: unknown } = { status: 200, data: { content: "pane" } }) {
    const h = mockClient((call) => call.path === "/api/network/bindings" ? { status: 200, data: { bindings: networkBindings } } : other);
    const lifecycleDeps = { exists: () => false, sleep: async () => {}, fetch: async () => ({ ok: true, json: async () => ({ selfHostId: SELF }) }) } as never;
    return { h, deps: httpDeps(h, { hostRegistryLoader: () => ROWS_REGISTRY, lifecycleDeps }) };
  }
  const wire = (h: MockClientHarness) => h.calls.map((c) => `${c.method} ${c.url}${c.path}`);
  const stderr = () => captured.stderrLines.join("\n");

  it("send: a location nothing here knows, on a networked machine, is refused in words and nothing is sent", async () => {
    const { h, deps } = rowsHarness(ACTIVE);
    await sendCommand(deps).parseAsync(["orch-lead@acme@box-c", "hello"], { from: "user" });
    expect(stderr()).toContain(NETWORK_WORDS("orch-lead@acme@box-c"));
    expect(wire(h)).toEqual([`GET ${LOCAL}/api/network/bindings`]);
    expect(process.exitCode).toBe(1);
  });

  it("capture: the same refusal, nothing captured", async () => {
    const { h, deps } = rowsHarness(ACTIVE);
    await captureCommand(deps).parseAsync(["orch-lead@acme@box-c"], { from: "user" });
    expect(stderr()).toContain(NETWORK_WORDS("orch-lead@acme@box-c"));
    expect(wire(h)).toEqual([`GET ${LOCAL}/api/network/bindings`]);
    expect(process.exitCode).toBe(1);
  });

  it("transcript: a provider location like claude takes the same row, nothing read", async () => {
    const { h, deps } = rowsHarness(ACTIVE);
    await transcriptCommand(deps).parseAsync(["orch-lead@acme@claude"], { from: "user" });
    expect(stderr()).toContain(NETWORK_WORDS("orch-lead@acme@claude"));
    expect(wire(h)).toEqual([`GET ${LOCAL}/api/network/bindings`]);
    expect(process.exitCode).toBe(1);
  });

  it("capture: with no network binding, an unknown location keeps today's pass-through and hint", async () => {
    const { h, deps } = rowsHarness([], { status: 404, data: { error: "session not found" } });
    await captureCommand(deps).parseAsync(["orch-lead@acme@box-c"], { from: "user" });
    expect(wire(h)).toEqual([`GET ${LOCAL}/api/network/bindings`, `POST ${LOCAL}/api/transport/capture`]);
    expect((h.calls[1]!.body as Record<string, unknown>).session).toBe("orch-lead@acme@box-c");
    expect(stderr()).toContain("hint: no registered host 'box-c'");
    expect(process.exitCode).toBe(1);
  });

  it("capture: this machine's own id is captured here, even with another host selected", async () => {
    process.env.OPENRIG_HOST_SELECTED = "vps-b";
    const { h, deps } = rowsHarness(ACTIVE);
    await captureCommand(deps).parseAsync([`orch-lead@acme@${SELF}`], { from: "user" });
    expect(wire(h)).toEqual([`POST ${LOCAL}/api/transport/capture`]);
    expect((h.calls[0]!.body as Record<string, unknown>).session).toBe("orch-lead@acme");
    expect(captured.stdoutLines).toContain("pane");
  });

  it("transcript: this machine's own id is read here, even with another host selected", async () => {
    process.env.OPENRIG_HOST_SELECTED = "vps-b";
    const { h, deps } = rowsHarness(ACTIVE, { status: 200, data: { content: "line1\n" } });
    await transcriptCommand(deps).parseAsync([`orch-lead@acme@${SELF}`], { from: "user" });
    expect(wire(h)).toEqual([`GET ${LOCAL}/api/transcripts/orch-lead%40acme/tail?lines=50`]);
  });

  it("send: an alias whose machine id isn't known yet routes there and, on a networked machine, says so in words", async () => {
    const { h, deps } = rowsHarness(ACTIVE, { status: 200, data: {} });
    await sendCommand(deps).parseAsync(["orch-lead@acme@cloud1", "hello"], { from: "user" });
    expect(wire(h)).toEqual([`GET ${LOCAL}/api/network/bindings`, "POST http://cloud1:7433/api/transport/send"]);
    expect((h.calls[1]!.body as Record<string, unknown>).session).toBe("orch-lead@acme");
    expect(stderr()).toContain(CLOUD1_NOTICE);
  });

  // With no network binding here, 'cloud1' can't be mistaken for a machine on one, so nothing is said. Red before: the
  // words printed on a machine with no network at all.
  it("send: an alias whose machine id isn't known yet, with no network binding here, routes there with no words", async () => {
    const { h, deps } = rowsHarness([], { status: 200, data: {} });
    await sendCommand(deps).parseAsync(["orch-lead@acme@cloud1", "hello"], { from: "user" });
    expect(wire(h)).toEqual([`GET ${LOCAL}/api/network/bindings`, "POST http://cloud1:7433/api/transport/send"]);
    expect(stderr()).not.toContain("machine id isn't known yet");
  });

  // Capture and transcript read through the alias, so their words say reached, not sent.
  it("capture and transcript: an alias whose machine id isn't known yet says it was reached there", async () => {
    const reached = CLOUD1_NOTICE.replace(/^Sent /, "Reached ");
    const capture = rowsHarness(ACTIVE);
    await captureCommand(capture.deps).parseAsync(["orch-lead@acme@cloud1"], { from: "user" });
    expect(wire(capture.h)).toEqual([`GET ${LOCAL}/api/network/bindings`, "POST http://cloud1:7433/api/transport/capture"]);
    expect(stderr()).toContain(reached);
    const transcript = rowsHarness(ACTIVE, { status: 200, data: { content: "line1\n" } });
    await transcriptCommand(transcript.deps).parseAsync(["orch-lead@acme@cloud1"], { from: "user" });
    expect(wire(transcript.h)).toEqual([`GET ${LOCAL}/api/network/bindings`, "GET http://cloud1:7433/api/transcripts/orch-lead%40acme/tail?lines=50"]);
    expect(stderr()).not.toContain(CLOUD1_NOTICE);
  });

  // These verbs never reach the network, so a network view the daemon can't give refuses nothing: the target goes as it
  // does off a network, with the hint, and one line says the connections couldn't be read. Red before: refused, nothing sent.
  it("capture, send and transcript: with the network connections unreadable, an unknown location goes as before, and one line says so", async () => {
    const LINE = "This machine's network connections couldn't be read from its daemon (the daemon answered HTTP 503: starting), so "
      + "OpenRig didn't check whether 'box-c' is a machine on your network.";
    const unreadable = (other: { status: number; data: unknown }) => {
      const h = mockClient((call) => call.path === "/api/network/bindings" ? { status: 503, data: { error: "starting" } } : other);
      const lifecycleDeps = { exists: () => false, sleep: async () => {}, fetch: async () => ({ ok: true, json: async () => ({ selfHostId: SELF }) }) } as never;
      return { h, deps: httpDeps(h, { hostRegistryLoader: () => ROWS_REGISTRY, lifecycleDeps }) };
    };
    const capture = unreadable({ status: 404, data: { error: "session not found" } });
    await captureCommand(capture.deps).parseAsync(["orch-lead@acme@box-c"], { from: "user" });
    expect(wire(capture.h)).toEqual([`GET ${LOCAL}/api/network/bindings`, `POST ${LOCAL}/api/transport/capture`]);
    expect((capture.h.calls[1]!.body as Record<string, unknown>).session).toBe("orch-lead@acme@box-c");
    expect(stderr()).toContain(LINE);
    expect(stderr()).toContain("hint: no registered host 'box-c'");
    const send = unreadable({ status: 404, data: { error: "session not found" } });
    await sendCommand(send.deps).parseAsync(["orch-lead@acme@box-c", "hello"], { from: "user" });
    expect(wire(send.h)).toEqual([`GET ${LOCAL}/api/network/bindings`, `POST ${LOCAL}/api/transport/send`]);
    expect((send.h.calls[1]!.body as Record<string, unknown>).session).toBe("orch-lead@acme@box-c");
    const transcript = unreadable({ status: 200, data: { content: "line1\n" } });
    await transcriptCommand(transcript.deps).parseAsync(["orch-lead@acme@box-c"], { from: "user" });
    expect(wire(transcript.h)).toEqual([`GET ${LOCAL}/api/network/bindings`, `GET ${LOCAL}/api/transcripts/orch-lead%40acme%40box-c/tail?lines=50`]);
    expect(stderr()).not.toContain("isn't a machine this one knows");
  });

  it("send: --host naming that alias is the explicit choice, routed with no notice", async () => {
    const { h, deps } = rowsHarness(ACTIVE, { status: 200, data: {} });
    await sendCommand(deps).parseAsync(["--host", "cloud1", "orch-lead@acme", "hello"], { from: "user" });
    expect(wire(h)).toEqual(["POST http://cloud1:7433/api/transport/send"]);
    expect(stderr()).not.toContain("machine id isn't known yet");
  });

  // An alias whose known machine id is a different string routes there, and the result names that machine.
  it("send: an alias whose declared machine id differs routes there and names that machine", async () => {
    const { h, deps } = rowsHarness(ACTIVE, { status: 200, data: {} });
    await sendCommand(deps).parseAsync(["orch-lead@acme@laptop", "hello"], { from: "user" });
    expect(wire(h)).toEqual(["POST http://laptop:7433/api/transport/send"]);
    expect(stderr()).toContain("Sent through your registered host 'laptop', which is the machine 'host-1a2b3c4d', not a machine named 'laptop'. "
      + "To reach a different machine, use its address orch-lead@acme@<machine id>.");
    expect(stderr()).not.toContain("machine id isn't known yet");
  });

  describe("alias cloud1 whose learned machine id is workstation-a", () => {
    const WORDS = "Sent through your registered host 'cloud1', which is the machine 'workstation-a', not a machine named 'cloud1'. "
      + "To reach a different machine, use its address orch-lead@acme@<machine id>.";
    beforeEach(() => {
      // What `rig host doctor cloud1` learns, in this machine's host-bindings sidecar.
      writeFileSync(join(home, "host-bindings.json"), JSON.stringify({ version: 1, bindings: {
        cloud1: { hostId: "workstation-a", firstObservedAt: "2026-12-19T00:00:00Z", lastObservedAt: "2026-12-19T00:00:00Z", observedUrl: "http://cloud1:7433" },
      } }));
    });

    it("send routes to cloud1 and names the machine", async () => {
      const { h, deps } = rowsHarness(ACTIVE, { status: 200, data: {} });
      await sendCommand(deps).parseAsync(["orch-lead@acme@cloud1", "hello"], { from: "user" });
      expect(wire(h)).toEqual(["POST http://cloud1:7433/api/transport/send"]);
      expect((h.calls[0]!.body as Record<string, unknown>).session).toBe("orch-lead@acme");
      expect(stderr()).toContain(WORDS);
    });

    // A read through the alias says it was reached there; work sent says sent.
    const READ_WORDS = WORDS.replace(/^Sent /, "Reached ");

    it("capture routes to cloud1 and names the machine", async () => {
      const { h, deps } = rowsHarness(ACTIVE);
      await captureCommand(deps).parseAsync(["orch-lead@acme@cloud1"], { from: "user" });
      expect(wire(h)).toEqual(["POST http://cloud1:7433/api/transport/capture"]);
      expect((h.calls[0]!.body as Record<string, unknown>).session).toBe("orch-lead@acme");
      expect(stderr()).toContain(READ_WORDS);
      expect(stderr()).not.toContain("Sent through");
    });

    it("transcript routes to cloud1 and names the machine", async () => {
      const { h, deps } = rowsHarness(ACTIVE, { status: 200, data: { content: "line1\n" } });
      await transcriptCommand(deps).parseAsync(["orch-lead@acme@cloud1"], { from: "user" });
      expect(wire(h)).toEqual(["GET http://cloud1:7433/api/transcripts/orch-lead%40acme/tail?lines=50"]);
      expect(stderr()).toContain(READ_WORDS);
      expect(stderr()).not.toContain("Sent through");
    });
  });

  it("send: @<network id> of this machine's network is stripped, then the known machine id routes", async () => {
    const { h, deps } = rowsHarness(ACTIVE, { status: 200, data: {} });
    await sendCommand(deps).parseAsync([`orch-lead@acme@host-1a2b3c4d@${NET}`, "hello"], { from: "user" });
    expect(wire(h)).toEqual([`GET ${LOCAL}/api/network/bindings`, "POST http://laptop:7433/api/transport/send"]);
    expect((h.calls[1]!.body as Record<string, unknown>).session).toBe("orch-lead@acme");
  });

  it("send: @<network id> of another network is refused (crossing networks isn't supported yet), nothing sent", async () => {
    const { h, deps } = rowsHarness(ACTIVE);
    await sendCommand(deps).parseAsync(["orch-lead@acme@host-1a2b3c4d@net0b0b0b", "hello"], { from: "user" });
    expect(stderr()).toContain("names the network 'net0b0b0b', but this machine is connected only to 'net7f3a9c'. Crossing networks isn't supported yet.");
    expect(wire(h)).toEqual([`GET ${LOCAL}/api/network/bindings`]);
    expect(process.exitCode).toBe(1);
  });
});
