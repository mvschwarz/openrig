import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { providerCommand } from "../src/commands/provider.js";
import { DaemonClient, DaemonConnectionError, DaemonTimeoutError } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { allowFetchTarget } from "./fetch-guard.js";

// Slice-04 (OPR.0.5.0.4) seam A — the `rig provider` CLI grammar, daemon-backed via DaemonClient
// (packet 3ffa3c22 §3). These prove the CLI reaches the real routes and its --json is stable and
// param-faithful; the routes/collection/switch composition are the B/C/D production seams.

function mockLifecycleDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    ...overrides,
  };
}
function runningState(port: number): DaemonState {
  return { pid: 123, port, db: "test.sqlite", startedAt: "2026-03-26T00:00:00Z" };
}
function runningDeps(port: number): StatusDeps {
  allowFetchTarget(`http://127.0.0.1:${port}`);
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(port)) : null)),
      fetch: vi.fn(async () => ({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}
/** `logs` is both streams in the order printed; `stdout` is console.log alone. */
async function run(args: string[], deps: StatusDeps): Promise<{ logs: string[]; stdout: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const stdout: string[] = [];
  const origLog = console.log, origErr = console.error, origExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); stdout.push(a.join(" ")); };
  console.error = (...a: unknown[]) => logs.push(a.join(" "));
  try {
    await providerCommand(deps).parseAsync(["node", "rig", ...args]);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = origExit;
  return { logs, stdout, exitCode };
}

// What the daemon's precheck says, before a running Claude seat is touched, when its pane session can't take its token step.
const PANE_SESSION_WARNING = "This seat's Claude subscription token (forecast): when this was checked, the tmux session has no OpenRig "
  + "identity (OPENRIG_NODE_ID or OPENRIG_SESSION_NAME is unset), so the pane wasn't proven to be this seat's. If that's still so when a "
  + "relaunch builds its launch, the launch leaves the token step out and Claude starts without the token, on whatever credential it would "
  + "otherwise receive, which may be another account. The launch checks again and reports what it did; a switch doesn't stop for this.";

describe("rig provider CLI grammar (daemon-backed)", () => {
  let server: http.Server;
  let port: number;
  const seen: Array<{ url: string; method: string; body: string }> = [];

  const FOUR_BLOCK = {
    accounts: [{ accountId: "cdx-a", label: "Codex A", provider: "codex", authState: "active", profileRef: "p-a", asOf: "2026-08-03T12:00:00.000Z" }],
    bindings: [
      {
        accountId: null,
        seatSession: "seat-9",
        rigName: "r3",
        boundAt: null,
        bindingSource: null,
        anomalies: [{ kind: "seat_with_no_account", seat: "seat-9", evidence: "no bound account", asOf: "2026-08-03T12:00:00.000Z" }],
      },
      // The current daemon: a null placement carries no anomaly.
      { accountId: null, seatSession: "cx-1", rigName: "r3", boundAt: null, bindingSource: null, runtime: "codex", anomalies: [] },
      {
        accountId: null, seatSession: "cl-1", rigName: "r3", boundAt: null, bindingSource: null, runtime: "claude-code",
        configured: { source: "claude_token", label: "team-a", note: "n" }, anomalies: [],
      },
      // Two seats on one registry profile still share it.
      ...["sh-1", "sh-2"].map((seatSession) => ({
        accountId: "cdx-a", seatSession, rigName: "r3", boundAt: "2026-08-03T12:00:00.000Z", bindingSource: "codex_auth_seat_registry", runtime: "codex",
        anomalies: [{ kind: "same_account_on_n_seats", count: 2, seats: ["sh-1", "sh-2"], evidence: "account cdx-a bound on 2 seats: sh-1, sh-2", asOf: "2026-08-03T12:00:00.000Z" }],
      })),
    ],
    signals: [{ provider: "codex", accountRef: "cdx-a", sourceClass: "unknown", authority: "unknown", asOf: "2026-08-03T12:00:00.000Z", unknownReason: "codex_app_server_unavailable", automationUse: "do_not_automate" }],
    // S-C: the S-A host-usage rollup rows the status verb now renders (arrive via /status verbatim).
    hostUsage: [
      { host: "local", provider: "claude", state: "ok", windows: [{ window: "five_hour", usedPercent: 10, asOf: "2026-08-03T12:00:00.000Z", seatSession: "seat-c" }], provenance: { basis: "one_account_per_host_deployment_invariant", note: "host==account is a deployment invariant of this rig (one account per host); no account identity is read or emitted." }, anomalies: [], evidenceSeats: ["seat-c"], asOf: "2026-08-03T12:00:00.000Z" },
      { host: "local", provider: "codex", state: "limited", resetsAt: "2026-08-03T13:00:00.000Z", windows: [{ window: "primary", usedPercent: 100, resetsAt: "2026-08-03T13:00:00.000Z", asOf: "2026-08-03T12:00:00.000Z", seatSession: "seat-x" }], provenance: { basis: "one_account_per_host_deployment_invariant", note: "host==account is a deployment invariant of this rig (one account per host); no account identity is read or emitted." }, anomalies: [], evidenceSeats: ["seat-x"], asOf: "2026-08-03T12:00:00.000Z" },
      { host: "local", provider: "codex", state: "explicit_unknown", unknownReason: "codex profile present but no usage meter", windows: [], provenance: { basis: "one_account_per_host_deployment_invariant", note: "host==account is a deployment invariant of this rig (one account per host); no account identity is read or emitted." }, anomalies: [], evidenceSeats: [], asOf: "2026-08-03T12:00:00.000Z" },
      { host: "local", provider: "claude", state: "explicit_unknown", unknownReason: "conflicting seat windows falsify the one-account-per-host invariant", windows: [], provenance: { basis: "one_account_per_host_deployment_invariant", note: "host==account is a deployment invariant of this rig (one account per host); no account identity is read or emitted." }, anomalies: [{ kind: "conflicting_seat_windows", window: "five_hour", seats: ["a@rig", "b@rig"], evidence: "a=20% vs b=90% at same asOf", asOf: "2026-08-03T12:00:00.000Z" }], evidenceSeats: ["a@rig", "b@rig"], asOf: "2026-08-03T12:00:00.000Z" },
    ],
    asOf: "2026-08-03T12:00:00.000Z",
  };

  it.each([{ selector: ["--account-home", "/accounts/selected"] }, { selector: ["--clear-account-home"] }])("does not silently ignore an API-key selector combined with $selector", async ({ selector }) => {
    const before = seen.length;
    const result = await run(["switch", "--seat", "dev-a@rig", ...(selector.includes("--clear-account-home") ? [] : ["--to-account", "api"]), "--api-key-file", "/synthetic/key",
      ...selector, "--reason", "Integration test"], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(seen.length).toBe(before);
  });

  it.each([false, true])("preflights and submits a Pi account change (clear=%s)", async clear => {
    const before = seen.length;
    const result = await run(["switch", "--seat", "pi-seat@rig", ...(clear ? ["--clear-account-home"] : ["--to-account", "work", "--account-home", "/accounts/pi"]), "--reason", "Pi budget", "--json"], runningDeps(port));
    expect(result.exitCode ?? 0).toBe(0);
    const calls = seen.slice(before);
    expect(JSON.parse(calls.find(c => c.url.startsWith("/api/seat/set-runtime/"))!.body)).toMatchObject({ runtime: "pi", dryRun: true });
    expect(JSON.parse(calls.find(c => c.url === "/api/provider/switch")!.body)).toMatchObject(clear ? { clearAccountHome: true } : { accountHome: "/accounts/pi" });
  });

  it("switches to a selected account home without sending credential values", async () => {
    const result = await run(["switch", "--seat", "dev-a@rig", "--to-account", "api-account", "--account-home", "/accounts/api",
      "--reason", "Plan limit", "--model", "gpt-5.5", "--json"], runningDeps(port));
    expect(result.exitCode).toBeFalsy();
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ seat: "dev-a@rig", toAccount: "api-account", accountHome: "/accounts/api",
      reason: "Plan limit", model: "gpt-5.5", dryRun: false });
    expect(JSON.parse(result.logs.at(-1)!)).toMatchObject({ ok: true });
  });

  it("returns to configured defaults through an acknowledged read-only clear plan", async () => {
    const before = seen.length;
    const args = ["switch", "--seat", "dev-a@rig", "--clear-account-home", "--reason", "Plan reset"];
    const dry = await run([...args, "--dry-run", "--json"], runningDeps(port));
    expect(dry.exitCode).toBeFalsy();
    expect(JSON.parse(dry.logs[0]!)).toMatchObject({ accountHome: null, dryRun: true });
    expect(seen.slice(before).some(r => r.url === "/api/provider/switch")).toBe(false);
    const result = await run(args, runningDeps(port));
    expect(result.exitCode).toBeFalsy();
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ seat: "dev-a@rig", clearAccountHome: true, reason: "Plan reset", dryRun: false });
  });

  it("refuses a clear that an older daemon does not explicitly acknowledge", async () => {
    const before = seen.length;
    const result = await run(["switch", "--seat", "old-daemon@rig", "--clear-account-home", "--reason", "Plan reset", "--json"], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0]!)).toMatchObject({ code: "account_home_switch_unavailable" });
    expect(seen.slice(before).some(r => r.url === "/api/provider/switch")).toBe(false);
  });

  it.each([{ selectors: ["--stored-login"] }, { selectors: ["--to-account", "other"] }, { selectors: ["--token-file", "/tokens/new"] }, { selectors: ["--account-home", "/accounts/new"] }])("refuses conflicting clear selectors $selectors before requesting a switch", async ({ selectors }) => {
    const before = seen.length;
    const result = await run(["switch", "--seat", "dev-a@rig", "--clear-account-home", "--reason", "Plan reset", ...selectors], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(seen.length).toBe(before);
  });

  it("a clear without its reason names the required flag without asking for a conflicting account selector", async () => {
    const before = seen.length;
    const result = await run(["switch", "--seat", "dev-a@rig", "--clear-account-home"], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(result.logs).toContain("Pass --reason with --clear-account-home.");
    expect(seen.length).toBe(before);
  });

  it("requires a reason before starting an account-home switch", async () => {
    const before = seen.length;
    const result = await run(["switch", "--seat", "dev-a@rig", "--to-account", "api-account", "--account-home", "/accounts/api"], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(seen.length).toBe(before);
  });

  it.each(["success", "failure", "recovery", "quiet"].flatMap(outcome =>
    [false, true].map(clear => ({ outcome, clear }))))("account-home warning is printed once: $outcome, clear=$clear", async ({ outcome, clear }) => {
    const warning = "Claude Auto is unavailable; this launch uses its normal permission behavior.";
    const result = await run(["switch", "--seat", "warning-" + outcome + "@rig",
      ...(clear ? ["--clear-account-home"] : ["--to-account", "work", "--account-home", "/accounts/work"]),
      "--reason", "Plan limit"], runningDeps(port));
    expect(result.logs.filter(line => line === "Warning: " + warning)).toHaveLength(outcome === "quiet" ? 0 : 1);
    expect(result.exitCode).toBe(outcome === "failure" || outcome === "recovery" ? 1 : 0);
  });

  it("reports pending account-home recovery with its instruction instead of success", async () => {
    const result = await run(["switch", "--seat", "dev-a@rig", "--to-account", "recovery-pending", "--account-home", "/accounts/api",
      "--reason", "Plan limit"], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(result.logs.join("\n")).toContain("Recovery is still pending");
    expect(result.logs.join("\n")).toContain("rig seat set-runtime dev-a@rig --recover");
    expect(result.logs.join("\n")).not.toContain("A fresh conversation carries the handover");
  });

  it("prints refusal recovery instructions even without warnings", async () => {
    const result = await run(["switch", "--seat", "dev-a@rig", "--to-account", "recovery-refused", "--account-home", "/accounts/api",
      "--reason", "Plan limit"], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(result.logs).toContain("The staged successor could not be retired.");
    expect(result.logs).toContain("Run rig seat set-runtime dev-a@rig --recover.");
    expect(result.logs.join("\n")).not.toContain("A fresh conversation carries the handover");
  });

  it("a completed account-home switch says the successor confirmed, and what happened to the seat's queue", async () => {
    const result = await run(["switch", "--seat", "dev-a@rig", "--to-account", "api-account", "--account-home", "/accounts/api",
      "--reason", "Plan limit"], runningDeps(port));
    expect(result.exitCode).toBeFalsy();
    expect(result.logs).toContain("Account-home switch for dev-a@rig: /accounts/api.");
    expect(result.logs).toContain("The successor confirmed the handover: \"picking up the review\"");
    expect(result.logs).toContain("Queue: 2 open rows stay addressed to the seat; 1 claims moved to the successor.");
    expect(result.logs.join("\n")).not.toContain("not verified until a real tool turn");
  });

  it("an older daemon's switch result says the queue counts weren't reported, not zero", async () => {
    const result = await run(["switch", "--seat", "dev-a@rig", "--to-account", "older-daemon", "--account-home", "/accounts/api",
      "--reason", "Plan limit"], runningDeps(port));
    expect(result.exitCode).toBeFalsy();
    expect(result.logs).toContain("A fresh conversation carries the handover; the account is not verified until a real tool turn.");
    expect(result.logs).toContain("Queue: the daemon didn't report the seat's open rows or moved claims.");
    expect(result.logs.join("\n")).not.toMatch(/0 open rows|0 claims moved/);
  });

  it("shows account-home dry-run settings, cleared choices and costs without requesting a switch", async () => {
    const before = seen.length;
    const args = ["switch", "--seat", "dev-a@rig", "--to-account", "api-account", "--account-home", "/accounts/api",
      "--reason", "Plan limit", "--dry-run"];
    const result = await run(args, runningDeps(port));
    const output = result.logs.join("\n");
    expect(output).toContain("Nothing changed.");
    expect(output).toContain("  model: gpt-5.5 (as given)");
    expect(output).toContain("  effort: none (the runtime's default)");
    expect(output).toContain("  Codex profile: fast (the seat's own choice, kept)");
    expect(output).toContain("Cleared from codex: Codex profile old-profile.");
    expect(output).toContain("A fresh conversation carries only the handover.");
    expect(result.exitCode).toBeFalsy();
    expect(seen.slice(before).some(request => request.url === "/api/provider/switch")).toBe(false);
    const json = JSON.parse((await run([...args, "--json"], runningDeps(port))).logs[0]!);
    expect(json).toMatchObject({ dryRun: true, settings: { model: { value: "gpt-5.5", source: "explicit" } },
      dropped: [{ setting: "Codex profile", value: "old-profile" }], costs: ["A fresh conversation carries only the handover."] });
  });

  it("sends only an API-key file reference through the existing switch and precheck endpoints", async () => {
    const args = ["--seat", "dev-a@rig", "--to-account", "cdx-a", "--api-key-file", "/synthetic/api-key", "--json"];
    await run(["switch", ...args], runningDeps(port));
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ seat: "dev-a@rig", toAccount: "cdx-a", apiKeyFile: "/synthetic/api-key", forceUnsafe: false });
    await run(["precheck", ...args], runningDeps(port));
    expect(new URL(seen.at(-1)!.url, "http://localhost").searchParams.get("apiKeyFile")).toBe("/synthetic/api-key");
    const before = seen.length;
    expect((await run(["switch", ...args, "--stored-login"], runningDeps(port))).exitCode).toBe(1);
    expect(seen.length).toBe(before);
  });

  let codexLegStatus = 200;
  let rigRereadFailure: 404 | 500 | "unscoped" | "dropped" | undefined;

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      seen.push({ url: req.url ?? "", method: req.method ?? "", body });
      const send = (code: number, obj: unknown) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      const path = (req.url ?? "").split("?")[0];
      if (path?.startsWith("/api/seat/status/")) return send(200, { runtime: path.includes("pi-seat") ? "pi" : "codex" });
      if (path?.startsWith("/api/seat/set-runtime/")) {
        const request = JSON.parse(body);
        if (path.includes("old-daemon")) return send(200, { ok: true, dryRun: true });
        return send(200, { ok: true, dryRun: true, accountHome: request.clearAccountHome ? null : request.accountHome, from: "codex", to: "codex",
          settings: { model: { value: "gpt-5.5", source: "explicit" }, effort: { value: null, source: "native_default" },
            codexConfigProfile: { value: "fast", source: "kept" } },
          dropped: [{ setting: "Codex profile", value: "old-profile" }], costs: ["A fresh conversation carries only the handover."],
          ...(request.tokenFile ? { accountToken: { label: request.accountLabel, tokenFile: request.tokenFile } } : {}) });
      }
      // #2771: rig=alpha (or its id, rig-a) is applied, rig=nope is refused, and any other value stands for a daemon that
      // ignores it.
      if ((req.url ?? "").includes("rig=nope")) return send(404, { error: "unknown_rig", message: "no rig nope" });
      // Only the read after a refresh asks by id; a test sets how that one fails.
      if (rigRereadFailure && (req.url ?? "").includes("rig=rig-a")) {
        if (rigRereadFailure === "dropped") return void req.socket.destroy();
        if (rigRereadFailure === "unscoped") return send(200, FOUR_BLOCK);
        return send(rigRereadFailure, { error: "unknown_rig", message: "rig alpha is gone" });
      }
      // A Claude leg answers 200 and fails; a Codex leg reads, unless a test sets it to an HTTP error.
      if (path === "/api/provider/usage/refresh" && codexLegStatus !== 200 && JSON.parse(body).provider === "codex") return send(codexLegStatus, { error: "boom" });
      if (path === "/api/provider/usage/refresh") return send(200, { refresh: JSON.parse(body).provider === "claude"
        ? { outcome: "failed", reason: "timeout", detail: "no answer" } : { outcome: "ok" } });
      if (path === "/api/provider/usage/hosts/refresh") return send(200, { refresh: [], view: { hosts: [{ hostId: "b", status: "ok", usage: "served" }] } });
      if (path === "/api/provider/usage/hosts") return send(200, { hosts: [{ hostId: "b", status: "ok", usage: "served" }] });
      const scoped = /rig=(alpha|rig-a)\b/.test(req.url ?? "") ?{ scope: { rigId: "rig-a", rigName: "alpha", note: "one rig's view" } } : {};
      if (path === "/api/provider/status") return send(200, { ...FOUR_BLOCK, ...scoped });
      if (path === "/api/provider/accounts") {
        if ((req.url ?? "").includes("provider=bad")) return send(404, { error: "unknown provider: bad" });
        return send(200, { accounts: FOUR_BLOCK.accounts });
      }
      if (path === "/api/provider/bindings") return send(200, { bindings: FOUR_BLOCK.bindings });
      if (path === "/api/provider/signals") return send(200, { signals: FOUR_BLOCK.signals, ...scoped });
      if (path === "/api/provider/precheck" && (req.url ?? "").includes("toAccount=forecast")) return send(200, { safe: true,
        claude: { label: "forecast", tokenFile: "/synthetic/work.token", checked: [], notChecked: [], warnings: [PANE_SESSION_WARNING] } });
      if (path === "/api/provider/precheck") return send(200, { safe: false, reasons: ["target_needs_reauth"] });
      if (path === "/api/provider/switch") {
        const request = JSON.parse(body);
        if (request.seat?.startsWith("warning-")) {
          const outcome = request.seat.slice("warning-".length).split("@")[0];
          return send(outcome === "failure" ? 409 : 200, { ok: outcome !== "failure", recoveryPending: outcome === "recovery",
            message: outcome === "failure" ? "The successor did not resume." : undefined,
            warnings: outcome === "quiet" ? [] : ["Claude Auto is unavailable; this launch uses its normal permission behavior."] });
        }
        if (body.includes("bad")) return send(400, { error: "invalid target account" });
        if (JSON.parse(body).toAccount === "recovery-refused") return send(409, { ok: false, recoveryPending: true,
          message: "The staged successor could not be retired.", guidance: "Run rig seat set-runtime dev-a@rig --recover." });
        if (JSON.parse(body).toAccount === "recovery-pending") return send(200, { ok: true, changed: true,
          recoveryPending: true, warnings: ["Run rig seat set-runtime dev-a@rig --recover before retrying."] });
        // An older daemon's result: no confirmation and no queue counts.
        if (JSON.parse(body).toAccount === "older-daemon") return send(200, { ok: true, changed: true, recoveryPending: false });
        if (JSON.parse(body).accountHome || JSON.parse(body).clearAccountHome) return send(200, { ok: true, changed: true, recoveryPending: false,
          confirmation: { note: "picking up the review", at: "2026-12-10T10:43:57.000Z" }, openRows: 2, claimsMoved: 1 });
        return send(200, { outcome: "succeeded" });
      }
      return send(500, { error: "not found" });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => server.close());

  it("status --json emits the four-block read model verbatim", async () => {
    const { logs, exitCode } = await run(["status", "--json"], runningDeps(port));
    expect(exitCode).toBeFalsy();
    const out = JSON.parse(logs.join("\n"));
    expect(out).toEqual(FOUR_BLOCK);
  });

  it.each(["signals", "status"])("%s --rig sends the rig, and prints nothing when the daemon ignored it", async (verb) => {
    seen.length = 0;
    const applied = await run([verb, "--rig", "alpha", "--json"], runningDeps(port));
    expect(seen.map((r) => r.url)).toEqual([`/api/provider/${verb}?rig=alpha`]);
    expect(JSON.parse(applied.logs.join("\n")).scope.rigId).toBe("rig-a");
    const older = await run([verb, "--rig", "older", "--json"], runningDeps(port));
    expect(older.exitCode).toBe(1);
    expect(older.logs).toEqual([expect.stringContaining("didn't confirm it applied --rig")]);
  });

  it("status --rig --refresh refreshes, then shows the rig view and says the windows are left out", async () => {
    seen.length = 0;
    const { logs, exitCode } = await run(["status", "--rig", "alpha", "--refresh", "--provider", "codex"], runningDeps(port));
    expect(exitCode).toBeFalsy();
    // The second read asks by the rig's id, so a name that moved to another rig meanwhile can't change the view.
    expect(seen.map((r) => r.url)).toEqual(["/api/provider/status?rig=alpha", "/api/provider/usage/refresh", "/api/provider/status?rig=rig-a"]);
    expect(logs).toContain("RIG alpha (rig-a): one rig's view");
    expect(logs).toContainEqual(expect.stringContaining("this rig view leaves usage windows out"));
  });

  it.each([[[]], [["--json"]]])("status --rig --refresh %j names a leg that failed", async (extra) => {
    const { logs, exitCode } = await run(["status", "--rig", "alpha", "--refresh", ...extra], runningDeps(port));
    expect(exitCode).toBe(1);
    expect(logs.filter((line) => line.includes("failed"))).toEqual(["refresh claude failed: timeout (no answer)"]);
  });

  it("status --rig --refresh names a leg the daemon answered with an HTTP error", async () => {
    codexLegStatus = 500;
    try {
      const { logs, exitCode } = await run(["status", "--rig", "alpha", "--refresh", "--provider", "codex"], runningDeps(port));
      expect(exitCode).toBe(2);
      expect(logs).toContain("boom");
      expect(logs).toContain("refresh codex failed (HTTP 500)");
    } finally {
      codexLegStatus = 200;
    }
  });

  it("status --rig with a token probe says, before the turn is spent, that the rig view doesn't show its result", async () => {
    const { logs, exitCode } = await run(["status", "--rig", "alpha", "--refresh", "--provider", "claude",
      "--claude-token-file", "/synthetic/work.token", "--credential-label", "work"], runningDeps(port));
    expect(exitCode).toBe(1);
    expect(logs).toContainEqual(expect.stringContaining("the token probe's result isn't shown here"));
    expect(logs).toContain("refresh claude failed: timeout (no answer)");
  });

  it.each([["--all-hosts"], ["--hosts", "b"], ["--all-hosts", "--refresh"]])("status --rig %s shows the rig view, then usage across hosts marked host-wide", async (...extra) => {
    const refreshed = extra.includes("--refresh");
    const note = expect.stringContaining("this rig view leaves usage windows out");
    seen.length = 0;
    const text = await run(["status", "--rig", "alpha", ...extra], runningDeps(port));
    expect(text.exitCode).toBeFalsy();
    // A refresh is followed by a second read of the rig view, which is the one printed.
    if (refreshed) {
      expect(seen.map((r) => r.url)).toEqual(["/api/provider/status?rig=alpha", "/api/provider/usage/hosts/refresh", "/api/provider/status?rig=rig-a"]);
      expect(text.logs).toContainEqual(note);
    } else expect(text.logs).not.toContainEqual(note);
    const rig = text.logs.indexOf("RIG alpha (rig-a): one rig's view");
    const hostWide = text.logs.findIndex((line) => line.startsWith("HOST-WIDE: usage across hosts"));
    expect(rig).toBeGreaterThanOrEqual(0);
    expect(hostWide).toBeGreaterThan(rig);
    expect(text.logs.slice(hostWide)).toContainEqual(expect.stringContaining("USAGE ACROSS HOSTS"));
    const json = await run(["status", "--rig", "alpha", ...extra, "--json"], runningDeps(port));
    expect(json.logs).toContainEqual(expect.stringContaining("host-wide"));
    if (refreshed) expect(json.logs).toContainEqual(note);
    // Stdout is the one JSON document: every note goes to stderr.
    expect(JSON.parse(json.stdout.join("\n"))).toMatchObject({ hosts: [{ hostId: "b" }], rigView: { scope: { rigId: "rig-a" } } });
  });

  it.each([
    { failure: 404 as const, exit: 1, says: "rig alpha is gone" },
    { failure: 500 as const, exit: 2, says: "rig alpha is gone" },
    { failure: "unscoped" as const, exit: 1, says: "didn't confirm it applied --rig, so no rig view is printed" },
    { failure: "dropped" as const, exit: 1, says: "Cannot connect to the OpenRig daemon at" },
  ])("status --rig --all-hosts --refresh still prints usage across hosts when the second rig read fails ($failure)", async ({ failure, exit, says }) => {
    rigRereadFailure = failure;
    try {
      const text = await run(["status", "--rig", "alpha", "--all-hosts", "--refresh"], runningDeps(port));
      expect(text.exitCode).toBe(exit);
      expect(text.logs).toContainEqual(expect.stringContaining(says));
      expect(text.logs).toContainEqual(expect.stringContaining("the rig view couldn't be read again"));
      expect(text.stdout).toContainEqual(expect.stringContaining("USAGE ACROSS HOSTS"));
      expect(text.stdout).toContainEqual(expect.stringContaining("HOST-WIDE: usage across hosts"));
      expect(text.stdout.filter((line) => line.startsWith("RIG "))).toEqual([]);
      const json = await run(["status", "--rig", "alpha", "--all-hosts", "--refresh", "--json"], runningDeps(port));
      expect(json.exitCode).toBe(exit);
      expect(json.logs).toContainEqual(expect.stringContaining("host-wide"));
      const out = JSON.parse(json.stdout.join("\n"));
      expect(out).toMatchObject({ hosts: [{ hostId: "b" }] });
      expect(out).not.toHaveProperty("rigView");
    } finally {
      rigRereadFailure = undefined;
    }
  });

  it.each([["--refresh"], ["--all-hosts"]])("status --rig with %s starts nothing for a rig the daemon refuses", async (flag) => {
    seen.length = 0;
    const { logs, exitCode } = await run(["status", "--rig", "nope", flag], runningDeps(port));
    expect(exitCode).toBe(1);
    expect(logs).toEqual(["no rig nope"]);
    expect(seen.map((r) => r.url)).toEqual(["/api/provider/status?rig=nope"]);
  });

  it("accounts --provider passes the filter as a query param and --json emits the block", async () => {
    seen.length = 0;
    const { logs } = await run(["accounts", "--provider", "codex", "--json"], runningDeps(port));
    expect(seen.some((r) => r.url.includes("/api/provider/accounts") && r.url.includes("provider=codex"))).toBe(true);
    expect(JSON.parse(logs.join("\n"))).toEqual({ accounts: FOUR_BLOCK.accounts });
  });

  it("precheck --seat --to-account passes params and --json emits the safety verdict", async () => {
    seen.length = 0;
    const { logs, exitCode } = await run(["precheck", "--seat", "s1", "--to-account", "cdx-b", "--json"], runningDeps(port));
    const req = seen.find((r) => r.url.includes("/api/provider/precheck"));
    expect(req).toBeDefined();
    expect(req!.url).toContain("seat=s1");
    expect(req!.url).toContain("toAccount=cdx-b");
    expect(JSON.parse(logs.join("\n"))).toEqual({ safe: false, reasons: ["target_needs_reauth"] });
    // an unsafe precheck exits nonzero so scripts can gate.
    expect(exitCode).toBe(1);
  });

  it("precheck prints a Claude seat's warning, found before anything is touched, under its safe verdict", async () => {
    const { logs, exitCode } = await run(["precheck", "--seat", "dev-a@rig", "--to-account", "forecast", "--token-file", "/synthetic/work.token"], runningDeps(port));
    expect(logs).toContain("SAFE");
    expect(logs).toContain(`warning: ${PANE_SESSION_WARNING}`);
    expect(exitCode).toBeFalsy();
  });

  it("switch POSTs seat/to-account and --json emits the outcome", async () => {
    seen.length = 0;
    const { logs } = await run(["switch", "--seat", "s1", "--to-account", "cdx-b", "--json"], runningDeps(port));
    const req = seen.find((r) => r.url.includes("/api/provider/switch") && r.method === "POST");
    expect(req).toBeDefined();
    const sentBody = JSON.parse(req!.body);
    expect(sentBody).toMatchObject({ seat: "s1", toAccount: "cdx-b" });
    expect(JSON.parse(logs.join("\n"))).toEqual({ outcome: "succeeded" });
  });

  it("a 4xx on a read is an ERROR (prints daemon payload, exit 1) — never accepted as success", async () => {
    const { logs, exitCode } = await run(["accounts", "--provider", "bad", "--json"], runningDeps(port));
    expect(exitCode).toBe(1);
    expect(logs.join(" ")).toMatch(/unknown provider/i);
  });

  it("a 4xx on switch is an ERROR (prints payload, exit 1) — never outcome-undefined exit-0 success", async () => {
    const { logs, exitCode } = await run(["switch", "--seat", "s1", "--to-account", "bad", "--json"], runningDeps(port));
    expect(exitCode).toBe(1);
    expect(logs.join(" ")).toMatch(/invalid target/i);
  });

  it("status (human) renders the §3 projection: account rows, first-class anomaly flags, signal summary", async () => {
    const { logs } = await run(["status"], runningDeps(port));
    const out = logs.join("\n");
    expect(out).toContain("ACCOUNTS");
    expect(out).toContain("Codex A");
    expect(out).toContain("(codex)");
    expect(out).toContain("ANOMALIES");
    expect(out).toContain("  ! same account on 2 seats: sh-1, sh-2");
    // An older daemon's kind-only seat_with_no_account (seat-9) is decoded and not flagged: no registry placement
    // isn't evidence the seat has no account. The current daemon's null placements carry nothing to flag.
    for (const seat of ["seat-9", "cx-1", "cl-1"]) expect(out).not.toContain(seat);
    expect(out).not.toMatch(/no bound account|no Codex registry placement/);
    expect(out).toMatch(/SIGNALS \(1;/); // freshest-signal summary
  });

  // ── S-C: host-usage rollup rendered on the EXISTING `provider status` verb (no new verb) ──
  it("S-C human: a HOST USAGE section renders the rollup rows (state / window granularity / resets_at)", async () => {
    const out = (await run(["status"], runningDeps(port))).logs.join("\n");
    expect(out).toContain("HOST USAGE");
    expect(out).toMatch(/claude\s+ok/);
    expect(out).toMatch(/codex\s+limited/);
    expect(out).toContain("2026-08-03T13:00:00.000Z"); // resets_at surfaced for the limited row
    expect(out).toMatch(/five_hour|primary/); // C3 window granularity present, never normalized away
  });

  it("S-C human: explicit_unknown renders as 'unknown' + reason — never blank, never ok", async () => {
    const out = (await run(["status"], runningDeps(port))).logs.join("\n");
    expect(out).toMatch(/codex\s+unknown/);
    expect(out).toContain("codex profile present but no usage meter");
  });

  it("#5537 human: a host row prints its reason and each reading with its time", async () => {
    const before = FOUR_BLOCK.hostUsage;
    const unknownReason = "stale_reading: seat-c's five_hour window was last read at 2026-08-03T12:00:00.000Z";
    FOUR_BLOCK.hostUsage = [{ ...before[0]!, state: "explicit_unknown", unknownReason }] as typeof before;
    try {
      const out = (await run(["status"], runningDeps(port))).logs.join("\n");
      expect(out).toContain(`  claude  unknown  (${unknownReason})  [five_hour 10% read 2026-08-03T12:00:00.000Z]`);
    } finally { FOUR_BLOCK.hostUsage = before; }
  });

  it("S-C human: the conflict anomaly renders both-facts-visible (never a silent merge)", async () => {
    const out = (await run(["status"], runningDeps(port))).logs.join("\n");
    expect(out.toLowerCase()).toContain("conflict");
    expect(out).toContain("a@rig");
    expect(out).toContain("b@rig");
  });

  it("S-C human: the deployment-invariant provenance label is visible", async () => {
    const out = (await run(["status"], runningDeps(port))).logs.join("\n");
    expect(out.toLowerCase()).toMatch(/deployment invariant|one account per host/);
  });

  it("S-C PARITY: --json carries the SAME hostUsage rows the human render shows (values must ARRIVE)", async () => {
    const out = JSON.parse((await run(["status", "--json"], runningDeps(port))).logs.join("\n"));
    expect(out.hostUsage).toEqual(FOUR_BLOCK.hostUsage);
  });

  it("S-C BELT: the human status render emits NO account identifier at the CLI altitude", async () => {
    const out = (await run(["status"], runningDeps(port))).logs.join("\n");
    expect(out).not.toContain("cdx-a"); // the accounts-block id never leaks into the host-usage render
    expect(out).not.toContain("accountId");
    expect(out).not.toContain("accountRef");
  });

  it("reports honestly when the daemon is not running", async () => {
    const downDeps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps({ exists: vi.fn(() => false), fetch: vi.fn(async () => { throw new Error("refused"); }) }),
      clientFactory: (u) => new DaemonClient(u),
    };
    const { logs, exitCode } = await run(["status", "--json"], downDeps);
    expect(exitCode).toBe(1);
    expect(logs.join(" ")).toMatch(/not running/i);
  });
});

describe("rig provider switch --seat tells the person what follows", () => {
  function switchDeps(post: (path: string, body: unknown, opts?: { timeoutMs?: number }) => Promise<unknown>): StatusDeps {
    return { ...runningDeps(1), clientFactory: () => ({ post }) as never };
  }

  it("waits as long as a seat restart does, and prints each peer's home and the restart a same-home peer needs", async () => {
    let timeoutMs: number | undefined;
    const deps = switchDeps(async (_path, _body, opts) => {
      timeoutMs = opts?.timeoutMs;
      return { status: 200, data: { outcome: "rebind_in_progress", seat: { home: "/h", account: "work", loginChanged: true, undo: "rig auth switch --codex-home /h before-switch-123", peers: [
        { logicalId: "dev.qa", sessionName: "dev-qa@rig", home: "same", effect: "Not restarted.", step: "rig seat restart dev-qa@rig --keep-conversation" },
        { logicalId: "dev.guard", sessionName: "dev-guard@rig", home: "different", effect: "Not restarted; uses a different Codex home." },
        { logicalId: "dev.pi", sessionName: null, home: "unknown", effect: "Not restarted; its Codex home could not be observed." },
      ] } } };
    });
    const { logs } = await run(["switch", "--seat", "s1", "--to-account", "work"], deps);
    expect(timeoutMs).toBe(120_000);
    expect(logs).toContain("to restore the home's saved credential bytes: rig auth switch --codex-home /h before-switch-123");
    expect(logs.join("\n")).toContain("undo restores saved credential bytes only; sign-in is unverified.");
    expect(logs.join("\n")).toContain("may expire, be revoked, or be superseded by refresh elsewhere");
    expect(logs.join("\n")).toContain("Restart the affected seat and use the existing account verification; fresh sign-in may be required.");
    expect(logs).toContain("peer on this home: dev-qa@rig: Not restarted.");
    expect(logs).toContain("  then: rig seat restart dev-qa@rig --keep-conversation");
    expect(logs).toContain("seat on another home: dev-guard@rig: Not restarted; uses a different Codex home.");
    expect(logs).toContain("seat, home unknown: dev.pi: Not restarted; its Codex home could not be observed.");
  });

  it("a CLI timeout reports the switch as unknown, with how to check it before running it again", async () => {
    const deps = switchDeps(async () => { throw new DaemonTimeoutError("timed out"); });
    const { logs, exitCode } = await run(["switch", "--seat", "s1", "--to-account", "work"], deps);
    expect(exitCode).toBe(1);
    expect(logs[0]).toBe("unknown: switch_outcome_unknown");
    expect(logs.join("\n")).toContain("rig seat restart s1 --keep-conversation --plan");
    // A switch still queued behind another on the home hasn't restarted anything, so an eligible plan isn't the end of it.
    expect(logs.join("\n")).toContain("queued behind another switch on the same Codex home");
    expect(logs.join("\n")).toMatch(/lastRestart that finished after \d{4}-\d{2}-\d{2}T/);
    expect(logs.join("\n")).toContain("don't run the switch again");
  });

  it("a Claude seat's switch prints a token that didn't take effect, the launch's warnings, and what to do after an unknown relaunch", async () => {
    const warning = "dev-a@rig: This seat's Claude subscription token (work) wasn't applied: the seat's pane shell can't run the token step.";
    const notApplied = switchDeps(async () => ({ status: 200, data: { outcome: "rebind_in_progress", message: "Relaunched dev-a@rig in its own pane.",
      seat: { account: "work", tokenFile: "/tokens/work", conversation: "conv-1", loginChanged: true, tokenApplied: false, warnings: [warning], undo: null, peers: [] } } }));
    const shown = (await run(["switch", "--seat", "dev-a@rig", "--to-account", "work", "--token-file", "/tokens/work"], notApplied)).logs;
    expect(shown).toContain(`Claude token: "work", read from /tokens/work (reference saved; the token didn't take effect)`);
    expect(shown).toContain(`warning: ${warning}`);
    const unknown = switchDeps(async () => ({ status: 200, data: { outcome: "unknown", reasons: ["relaunch_failed"], message: "Its process may have been ended.",
      seat: { account: "work", tokenFile: "/tokens/work", loginChanged: true, undo: null, peers: [],
        restart: { recoveryCommand: "rig launch rig dev.a --snapshot-id snap-1", remainingStep: "If the pane shows no running Claude, stop the seat first." } } } }));
    const after = await run(["switch", "--seat", "dev-a@rig", "--to-account", "work", "--token-file", "/tokens/work"], unknown);
    expect(after.exitCode).toBe(1);
    expect(after.logs).toContain("recovery: rig launch rig dev.a --snapshot-id snap-1");
    expect(after.logs).toContain("If the pane shows no running Claude, stop the seat first.");
  });

  // #5311: the seat was relaunched, but a switch whose token didn't take effect must not read as switched to a script.
  it("a Claude seat's switch exits 1 when its token didn't take effect, and 0 when it did or OpenRig couldn't tell", async () => {
    const reporting = (tokenApplied: boolean | null) => switchDeps(async () => ({ status: 200, data: { outcome: "rebind_in_progress", message: "Relaunched dev-a@rig in its own pane.",
      seat: { account: "work", tokenFile: "/tokens/work", conversation: "conv-1", loginChanged: true, tokenApplied, warnings: [], undo: null, peers: [] } } }));
    const args = ["switch", "--seat", "dev-a@rig", "--to-account", "work", "--token-file", "/tokens/work"];
    expect((await run(args, reporting(false))).exitCode).toBe(1);
    expect((await run([...args, "--json"], reporting(false))).exitCode).toBe(1);
    expect((await run(args, reporting(true))).exitCode).toBeFalsy();
    const unknown = await run(args, reporting(null));
    expect(unknown.exitCode).toBeFalsy();
    expect(unknown.logs).toContain(`Claude token: "work", read from /tokens/work (reference saved; whether the token took effect is unknown)`);
  });

  it("a Claude seat's switch prints which effort its relaunch used, and why", async () => {
    const effort = "kept the running effort high: the seat has no effort choice of its own.";
    const kept = switchDeps(async () => ({ status: 200, data: { outcome: "rebind_in_progress", message: "Relaunched dev-a@rig in its own pane.",
      seat: { account: "work", tokenFile: "/tokens/work", conversation: "conv-1", loginChanged: true, tokenApplied: true, effort, undo: null, peers: [] } } }));
    expect((await run(["switch", "--seat", "dev-a@rig", "--to-account", "work", "--token-file", "/tokens/work"], kept)).logs).toContain(`effort: ${effort}`);
  });
});

describe("rig provider account add|list|remove (#3625)", () => {
  let server: http.Server;
  let port: number;
  const seen: Array<{ url: string; method: string; body: string }> = [];
  const TOKEN = { provider: "claude", label: "max-1", kind: "claude_token_file", file: "/keys/max-1", codexHome: null, login: null, createdAt: "2026-11-20T21:00:00.000Z" };
  const CODEX = { provider: "codex", label: "work", kind: "codex_saved_login", file: null, codexHome: "/homes/codex-a", login: "work", createdAt: "2026-11-20T21:00:00.000Z" };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ url: req.url ?? "", method: req.method ?? "", body });
        const reply = (status: number, data: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
        if (req.method === "GET" && req.url?.startsWith("/api/provider/account-refs")) {
          return reply(200, { accounts: req.url.includes("provider=codex") ? [CODEX] : req.url.includes("empty") ? [] : [TOKEN, CODEX] });
        }
        if (req.method === "POST" && req.url === "/api/provider/account-refs") {
          const sent = JSON.parse(body) as { provider: string; label: string; apiKeyFile?: string };
          if (sent.label === "open") return reply(400, { ok: false, code: "reference_unusable", message: "the API-key file must be private (0600 or 0400) and at most 8192 bytes. Nothing was stored." });
          if (sent.label === "loose") return reply(201, { ok: true, account: { ...TOKEN, label: "loose", file: "/keys/loose" },
            warnings: ["the token file /keys/loose can be read by group or others (mode 0644); 0600 or 0400 is recommended"] });
          if (sent.apiKeyFile) return reply(201, { ok: true, account: { ...TOKEN, label: "api", kind: "claude_api_key_file", file: "/keys/api" } });
          return reply(201, { ok: true, account: sent.provider === "codex" ? CODEX : TOKEN });
        }
        if (req.method === "DELETE" && req.url === "/api/provider/account-refs/claude/max-1") return reply(200, { ok: true, account: TOKEN });
        if (req.method === "DELETE" && req.url === "/api/provider/account-refs/claude/assigned") {
          return reply(200, { ok: true, account: { ...TOKEN, label: "assigned" }, assignedTo: ["rig fleet (claude)"], warning: "assigned was assigned to rig fleet (claude). Those seats and their credentials are as they were, and status shows the reference as missing until the label is added again or another account is assigned (rig provider assign <rig> --provider claude --account <label>)." });
        }
        if (req.method === "DELETE") return reply(404, { ok: false, code: "not_found", message: "There's no claude account labelled nope." });
        reply(404, { error: "not found" });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => server.close());

  it("add sends the label and reference, and says it was checked, not read", async () => {
    const claude = await run(["account", "add", "max-1", "--provider", "claude", "--token-file", "/keys/max-1"], runningDeps(port));
    expect(claude.exitCode).toBeFalsy();
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/api/provider/account-refs" });
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ provider: "claude", label: "max-1", tokenFile: "/keys/max-1" });
    expect(claude.logs).toEqual(["Added the claude account max-1: the token file /keys/max-1.", "Checked that the file exists and isn't empty; it wasn't read."]);

    const loose = await run(["account", "add", "loose", "--provider", "claude", "--token-file", "/keys/loose"], runningDeps(port));
    expect(loose.exitCode).toBeFalsy();
    expect(loose.logs).toEqual(["Added the claude account loose: the token file /keys/loose.", "Checked that the file exists and isn't empty; it wasn't read.",
      "Warning: the token file /keys/loose can be read by group or others (mode 0644); 0600 or 0400 is recommended."]);

    const key = await run(["account", "add", "api", "--provider", "claude", "--api-key-file", "/keys/api"], runningDeps(port));
    expect(key.exitCode).toBeFalsy();
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ provider: "claude", label: "api", apiKeyFile: "/keys/api" });
    expect(key.logs.at(-1)).toBe("Checked that the file exists, is private and isn't empty; it wasn't read.");

    const codex = await run(["account", "add", "work", "--provider", "codex", "--codex-home", "/homes/codex-a", "--login", "work", "--json"], runningDeps(port));
    expect(codex.exitCode).toBeFalsy();
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ provider: "codex", label: "work", codexHome: "/homes/codex-a", login: "work" });
    expect(JSON.parse(codex.logs[0]!)).toEqual({ ok: true, account: CODEX });
  });

  it("a refused add prints the daemon's reason and exits 1, in JSON too", async () => {
    const human = await run(["account", "add", "open", "--provider", "claude", "--api-key-file", "/keys/open"], runningDeps(port));
    expect(human.exitCode).toBe(1);
    expect(human.logs).toEqual(["the API-key file must be private (0600 or 0400) and at most 8192 bytes. Nothing was stored."]);
    const json = await run(["account", "add", "open", "--provider", "claude", "--api-key-file", "/keys/open", "--json"], runningDeps(port));
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.logs[0]!)).toMatchObject({ ok: false, code: "reference_unusable" });
  });

  it.each([
    [[], "Name the provider"],
    [["--provider", "pi", "--token-file", "/k"], "--provider must be claude or codex"],
    [["--provider", "claude"], "one of --token-file <path> or --api-key-file <path>"],
    [["--provider", "claude", "--token-file", "/k", "--api-key-file", "/k"], "one of --token-file <path> or --api-key-file <path>"],
    [["--provider", "claude", "--token-file", "/k", "--login", "w"], "not --codex-home or --login"],
    [["--provider", "codex", "--codex-home", "/h"], "needs --codex-home <dir> and --login <name>"],
    [["--provider", "codex", "--codex-home", "/h", "--login", "w", "--token-file", "/k"], "not a token or API-key file"],
  ])("add checks its own options before anything goes out: %j", async (flags, message) => {
    const before = seen.length;
    const result = await run(["account", "add", "x", ...flags], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(result.logs.join("\n")).toContain(message);
    expect(result.logs.join("\n")).toContain("Nothing was stored.");
    expect(seen.length).toBe(before);
  });

  it("list prints one line per account with its reference, filters by provider, and says when there are none", async () => {
    const all = await run(["account", "list"], runningDeps(port));
    expect(all.logs).toEqual(["claude  max-1  the token file /keys/max-1", "codex  work  the login work saved in /homes/codex-a"]);
    const codex = await run(["account", "list", "--provider", "codex", "--json"], runningDeps(port));
    expect(seen.at(-1)!.url).toBe("/api/provider/account-refs?provider=codex");
    expect(JSON.parse(codex.logs[0]!)).toEqual({ accounts: [CODEX] });
    expect((await run(["account", "list", "--provider", "pi"], runningDeps(port))).exitCode).toBe(1);
  });

  it("remove names the provider, says the file is left alone, and an unknown label exits 1", async () => {
    const removed = await run(["account", "remove", "max-1", "--provider", "claude"], runningDeps(port));
    expect(removed.exitCode).toBeFalsy();
    expect(seen.at(-1)).toMatchObject({ method: "DELETE", url: "/api/provider/account-refs/claude/max-1" });
    expect(removed.logs[0]).toBe("Removed the claude account max-1. Its file is left as it is, and seats already switched to it keep their own reference.");
    const assigned = await run(["account", "remove", "assigned", "--provider", "claude"], runningDeps(port));
    expect(assigned.exitCode).toBeFalsy();
    expect(assigned.logs).toEqual(["Removed the claude account assigned. Its file is left as it is, and seats already switched to it keep their own reference.",
      "Warning: assigned was assigned to rig fleet (claude). Those seats and their credentials are as they were, and status shows the reference as missing until the label is added again or another account is assigned (rig provider assign <rig> --provider claude --account <label>)."]);
    const unknown = await run(["account", "remove", "nope", "--provider", "claude"], runningDeps(port));
    expect(unknown.exitCode).toBe(1);
    expect(unknown.logs).toEqual(["There's no claude account labelled nope."]);
    const before = seen.length;
    expect((await run(["account", "remove", "max-1"], runningDeps(port))).exitCode).toBe(1);
    expect(seen.length).toBe(before);
  });

  it("--help says only the reference is kept, how adding checks it, and what --host does", async () => {
    const help = providerCommand(runningDeps(port)).commands.find((c) => c.name() === "account")!;
    let text = "";
    help.configureOutput({ writeOut: (s) => (text += s) });
    help.outputHelp();
    expect(text).toContain("Only the reference is kept");
    expect(text).toContain("A refusal says why and stores nothing");
    expect(text).toContain("With --host, the command runs on that registered machine");
    expect(text).toMatch(/add \[options\] <label>/);
  });
});

describe("rig provider assign (#3625 slices 2 and 3: the plan, and applying it)", () => {
  let server: http.Server;
  let port: number;
  const seen: string[] = [];
  const PLAN = {
    daemon: "host-a", rig: "fleet", provider: "codex", account: { label: "team", kind: "codex_saved_login", reference: "the login team saved in /homes/a" },
    includeOverrides: false,
    rows: [
      { seat: "c1@fleet", runtime: "codex", current: "the login in /homes/a", effect: "change", precheck: { safe: true, reasons: [] },
        continuity: "in place: the seat restarts on the same conversation", activity: "running", notes: ["busy (working): a switch interrupts work in flight"] },
      { seat: "c2@fleet", runtime: "codex", current: "saved login other (seat registry)", effect: "kept_override", override: "the saved login other (seat registry)", activity: "idle" },
      { seat: "c3@fleet", runtime: "codex", current: "saved login team (seat registry)", effect: "unchanged", activity: "idle" },
      { seat: "cl@fleet", runtime: "claude-code", current: "the login in /h/.claude", effect: "not_affected", activity: "idle", notes: ["a claude-code seat: a codex assignment doesn't touch it"] },
    ],
    codexHomes: [{ home: "/homes/a", seats: [{ seat: "c1@fleet", rig: "fleet", effect: "would restart" }, { seat: "p@other", rig: "other", effect: "not restarted; needs rig seat restart p@other --keep-conversation --reason <text>" }] }],
    intent: { label: "team", reference: "the login team saved in /homes/a", requestedBy: "lead@fleet", at: "2026-11-21T07:00:00.000Z" },
    digest: "0123456789ab",
    note: "A plan only: nothing was changed.",
  };
  PLAN.rows[2] = { ...PLAN.rows[2]!, lastResult: { kind: "switched", label: "team", detail: "restarted in place", at: "2026-11-21T07:00:00.000Z" } } as never;
  const REPORT = { daemon: "host-a", rig: "fleet", provider: "codex", account: { label: "team", reference: "the login team saved in /homes/a" }, digest: "0123456789ab",
    results: [
      { seat: "c1@fleet", kind: "switched", detail: "Restarted c1@fleet in place on \"team\"", activity: "running", at: "t" },
      { seat: "c2@fleet", kind: "unchanged", detail: "kept (seat override): the saved login other (seat registry)", activity: "idle", at: "t" },
      { seat: "c4@fleet", kind: "unknown", detail: "skipped: home outcome unknown", recovery: "rig seat restart c4@fleet --keep-conversation", activity: "idle", at: "t" },
    ],
    otherRigPeers: [{ seat: "p@other", rig: "other", home: "/homes/a", command: "rig seat restart p@other --keep-conversation" }],
  };
  const posted: unknown[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const reply = (status: number, data: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      if (req.url?.includes("account=nope")) return reply(404, { ok: false, code: "unknown_account", message: "There's no codex account labelled nope on this daemon (rig provider account list --provider codex lists them)." });
      if (req.url?.startsWith("/api/provider/assignment-plan")) return reply(200, { ok: true, plan: PLAN });
      if (req.url === "/api/provider/assignment-apply") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          const parsed = JSON.parse(body) as { plan: string };
          posted.push(parsed);
          if (parsed.plan === "ffffffffffff") return reply(409, { ok: false, code: "plan_changed", digest: "0123456789ab", message: "The plan for rig fleet changed since plan ffffffffffff was shown. Nothing changed." });
          reply(200, { ok: true, report: REPORT });
        });
        return;
      }
      reply(404, { error: "not found" });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => server.close());

  it("asks the daemon for the plan and prints each seat, the shared home's peers and that nothing changed", async () => {
    const result = await run(["assign", "fleet", "--provider", "codex", "--account", "team", "--include-overrides", "--account-home", "/prepared"], runningDeps(port));
    expect(result.exitCode).toBeFalsy();
    expect(seen.at(-1)).toBe("GET /api/provider/assignment-plan?rig=fleet&provider=codex&account=team&includeOverrides=1&accountHome=%2Fprepared");
    expect(result.logs).toEqual([
      "Plan 0123456789ab on host-a: rig fleet's codex seats to team (the login team saved in /homes/a).",
      "The rig's codex assignment: team (the login team saved in /homes/a), applied 2026-11-21T07:00:00.000Z by lead@fleet.",
      "c1@fleet: from the login in /homes/a; precheck safe; in place: the seat restarts on the same conversation; activity running",
      "  busy (working): a switch interrupts work in flight",
      "c2@fleet: kept (seat override): the saved login other (seat registry); --include-overrides moves it too",
      "c3@fleet: unchanged, already on team",
      "  last applied: switched (team, 2026-11-21T07:00:00.000Z): restarted in place",
      "cl@fleet: not affected (a claude-code seat: a codex assignment doesn't touch it)",
      "Codex home /homes/a: one switch; every seat on it:",
      "  c1@fleet (rig fleet): would restart",
      "  p@other (rig other): not restarted; needs rig seat restart p@other --keep-conversation --reason <text>",
      "A plan only: nothing was changed. Apply exactly this plan with: rig provider assign fleet --provider codex --account team --include-overrides --account-home /prepared --apply --plan 0123456789ab",
    ]);
  });

  it("--json is the daemon's answer; an unknown label exits 1 with the reason", async () => {
    const json = await run(["assign", "fleet", "--provider", "codex", "--account", "team", "--json"], runningDeps(port));
    expect(JSON.parse(json.logs[0]!)).toEqual({ ok: true, plan: PLAN });
    const unknown = await run(["assign", "fleet", "--provider", "codex", "--account", "nope"], runningDeps(port));
    expect(unknown.exitCode).toBe(1);
    expect(unknown.logs).toEqual(["There's no codex account labelled nope on this daemon (rig provider account list --provider codex lists them)."]);
  });

  it.each([
    [["--account", "team"], "Name the provider"],
    [["--provider", "codex"], "Name the account"],
    [["--provider", "claude", "--account", "a", "--account-home", "/h"], "--account-home is for Codex seats"],
  ])("checks its own options before asking: %j", async (flags, message) => {
    const before = seen.length;
    const result = await run(["assign", "fleet", ...flags], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(result.logs.join("\n")).toContain(message);
    expect(seen.length).toBe(before);
  });

  it("--apply --plan applies the reviewed plan and prints each seat's result; a failed or unknown seat exits 1", async () => {
    const result = await run(["assign", "fleet", "--provider", "codex", "--account", "team", "--apply", "--plan", "0123456789ab"], runningDeps(port));
    expect(posted.at(-1)).toEqual({ rig: "fleet", provider: "codex", account: "team", plan: "0123456789ab" });
    expect(result.logs).toEqual([
      "Applied plan 0123456789ab on host-a: rig fleet's codex seats to team (the login team saved in /homes/a).",
      'c1@fleet: switched: Restarted c1@fleet in place on "team"',
      "  it was working when it was reached: work in flight, including background commands, didn't carry over",
      "c2@fleet: unchanged: kept (seat override): the saved login other (seat registry)",
      "c4@fleet: unknown: skipped: home outcome unknown",
      "  recovery: rig seat restart c4@fleet --keep-conversation",
      "p@other (rig other): not restarted; it shares /homes/a, so restart it yourself: rig seat restart p@other --keep-conversation",
      "Each result is reported on its own: nothing was rolled back or retried.",
    ]);
    expect(result.exitCode).toBe(1);
    const json = await run(["assign", "fleet", "--provider", "codex", "--account", "team", "--apply", "--plan", "0123456789ab", "--json"], runningDeps(port));
    expect(JSON.parse(json.logs[0]!)).toEqual({ ok: true, report: REPORT });
  });

  it("a plan that changed is refused with the daemon's reason, and nothing changed", async () => {
    const result = await run(["assign", "fleet", "--provider", "codex", "--account", "team", "--apply", "--plan", "ffffffffffff"], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(result.logs).toEqual(["The plan for rig fleet changed since plan ffffffffffff was shown. Nothing changed."]);
  });

  it.each([
    [["--apply"], "--apply needs --plan <digest>"],
    [["--plan", "0123456789ab"], "--plan names the plan to apply: add --apply"],
    [["--apply", "--plan", "abc"], "--plan is the 12-character digest the plan showed"],
  ])("checks --apply and --plan before asking: %j", async (flags, message) => {
    const before = seen.length;
    const result = await run(["assign", "fleet", "--provider", "codex", "--account", "team", ...flags], runningDeps(port));
    expect(result.exitCode).toBe(1);
    expect(result.logs.join("\n")).toContain(message);
    expect(seen.length).toBe(before);
  });

  it("waits 120 s for each seat that changes or restarts on a switching home; a timeout says the apply may still be running, and how to see its results", async () => {
    let waited: number | undefined;
    // c1 changes; c3 is already on the account but shares c1's home, so it restarts too. p@other isn't restarted.
    const shown = { ...PLAN, codexHomes: [{ home: "/homes/a", seats: [...PLAN.codexHomes[0]!.seats, { seat: "c3@fleet", rig: "fleet", effect: "would restart" }] }] };
    const deps = { ...runningDeps(1), clientFactory: () => ({
      get: async () => ({ status: 200, data: { ok: true, plan: shown } }),
      post: async (_p: string, _b: unknown, o?: { timeoutMs?: number }) => { waited = o?.timeoutMs; throw new DaemonTimeoutError("timed out"); },
    }) as never };
    const result = await run(["assign", "fleet", "--provider", "codex", "--account", "team", "--apply", "--plan", "0123456789ab"], deps);
    expect(waited).toBe(2 * 120_000 + 30_000);
    expect(result.exitCode).toBe(1);
    expect(result.logs.join("\n")).toContain("The apply may still be running, seat by seat, so don't run it again");
    expect(result.logs.join("\n")).toContain("rig provider assign fleet --provider codex --account team");
    // With --json, stdout carries the outcome too.
    const stdout: string[] = [];
    const origLog = console.log, origErr = console.error;
    console.log = (...a: unknown[]) => stdout.push(a.join(" "));
    console.error = () => {};
    try { await providerCommand(deps).parseAsync(["node", "rig", "assign", "fleet", "--provider", "codex", "--account", "team", "--apply", "--plan", "0123456789ab", "--json"]); }
    finally { console.log = origLog; console.error = origErr; process.exitCode = undefined; }
    expect(JSON.parse(stdout[0]!)).toMatchObject({ ok: false, code: "apply_outcome_unknown", digest: "0123456789ab", check: "rig provider assign fleet --provider codex --account team" });
  });

  // Review findings on #3679: what the apply's output says, the printed command, --host, and a lost connection.
  const fake = (post: () => Promise<unknown>, plan: unknown = PLAN) => ({ ...runningDeps(1), clientFactory: () => ({
    get: async () => ({ status: 200, data: { ok: true, plan } }), post }) as never });
  const reportWith = (results: unknown[]) => async () => ({ status: 200, data: { ok: true, report: { ...REPORT, results, otherRigPeers: [] } } });

  it("says work didn't carry over only for a seat it relaunched or restarted, and may not have for an unknown one", async () => {
    const result = (seat: string, kind: string, activity: string) => ({ seat, kind, detail: "d", activity, at: "t" });
    const { logs } = await run(["assign", "fleet", "--provider", "codex", "--account", "team", "--apply", "--plan", "0123456789ab"], fake(reportWith([
      result("kept@fleet", "unchanged", "running"), result("refused@fleet", "failed_before_effect", "needs_input"), result("mac@fleet", "unsupported", "running"),
      result("moved@fleet", "switched", "running"), result("lost@fleet", "unknown", "needs_input")])));
    expect(logs.filter((l) => l.startsWith("  it was"))).toEqual([
      "  it was working when it was reached: work in flight, including background commands, didn't carry over",
      "  it was waiting for input when it was reached: work in flight, including background commands, may not have carried over",
    ]);
    expect(logs[logs.indexOf("moved@fleet: switched: d") + 1]).toMatch(/^  it was working/);
  });

  // #5311: as for one switch, a Claude seat whose token didn't take effect makes the apply exit 1; one it couldn't tell doesn't.
  it("exits 1 when a Claude seat's token didn't take effect, though it reads switched; not when it couldn't be told", async () => {
    const result = (seat: string, tokenApplied?: boolean | null) => ({ seat, kind: "switched", detail: "d", activity: "idle", at: "t",
      ...(tokenApplied !== undefined ? { tokenApplied } : {}) });
    const apply = ["assign", "fleet", "--provider", "codex", "--account", "team", "--apply", "--plan", "0123456789ab"];
    expect((await run(apply, fake(reportWith([result("on@fleet", true), result("off@fleet", false)])))).exitCode).toBe(1);
    expect((await run([...apply, "--json"], fake(reportWith([result("off@fleet", false)])))).exitCode).toBe(1);
    expect((await run(apply, fake(reportWith([result("on@fleet", true), result("maybe@fleet", null), result("codex@fleet")])))).exitCode).toBeFalsy();
  });

  it("quotes a value with a space in the apply command it prints", async () => {
    const { logs } = await run(["assign", "fleet", "--provider", "codex", "--account", "team", "--account-home", "/homes/My Team"], fake(async () => undefined));
    expect(logs.at(-1)).toBe("A plan only: nothing was changed. Apply exactly this plan with: rig provider assign fleet --provider codex --account team --account-home '/homes/My Team' --apply --plan 0123456789ab");
  });

  it.runIf(process.platform === "win32")("prints an apply command with a PowerShell-literal account home", async () => {
    const home = String.raw`C:\Users\O'Neil\My Team`;
    const { logs } = await run(["assign", "fleet", "--provider", "codex", "--account", "team", "--account-home", home], fake(async () => undefined));

    expect(logs.at(-1)).toContain(`--account-home '${home.replace("O'Neil", "O''Neil")}' --apply --plan 0123456789ab`);
  });

  it("with --host, the plan is that machine's, and the apply command from here keeps --host; the remote command never gets it", async () => {
    const argvs: Array<readonly string[]> = [];
    const remote = { host: { hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "vm-a", transport: "ssh" as const, target: "vm-a.local" }] } }),
      crossHostRun: async (_h: unknown, argv: readonly string[]) => { argvs.push(argv); return { ok: true as const, failedStep: "none" as const, stdout: "", stderr: "", remoteExitCode: 0 }; },
      selfHostId: async () => undefined } } as never;
    const runOn = async (args: string[]) => {
      const logs: string[] = [];
      const origLog = console.log, origErr = console.error;
      console.log = (...a: unknown[]) => logs.push(a.join(" ")); console.error = () => {};
      try { await providerCommand(runningDeps(1), remote).parseAsync(["node", "rig", ...args]); }
      finally { console.log = origLog; console.error = origErr; process.exitCode = undefined; }
      return logs;
    };
    expect(await runOn(["assign", "fleet", "--provider", "codex", "--account", "team", "--host", "vm-a"])).toEqual([
      "This plan is on vm-a. To apply it from this machine: rig provider assign fleet --provider codex --account team --host vm-a --apply --plan <the digest above>"]);
    expect(argvs.at(-1)).toEqual(["rig", "provider", "assign", "fleet", "--provider", "codex", "--account", "team"]);
    expect(await runOn(["assign", "fleet", "--provider", "codex", "--account", "team", "--host", "vm-a", "--json"])).toEqual([]);
  });

  it("status --rig with --host asks that machine for the same rig", async () => {
    const argvs: Array<readonly string[]> = [];
    const remote = { host: { hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "vm-a", transport: "ssh" as const, target: "vm-a.local" }] } }),
      crossHostRun: async (_h: unknown, argv: readonly string[]) => { argvs.push(argv); return { ok: true as const, failedStep: "none" as const, stdout: "", stderr: "", remoteExitCode: 0 }; },
      selfHostId: async () => undefined } } as never;
    const origLog = console.log, origErr = console.error;
    console.log = () => {}; console.error = () => {};
    try { await providerCommand(runningDeps(1), remote).parseAsync(["node", "rig", "status", "--rig", "alpha", "--host", "vm-a"]); }
    finally { console.log = origLog; console.error = origErr; process.exitCode = undefined; }
    expect(argvs).toEqual([["rig", "provider", "status", "--rig", "alpha"]]);
  });

  it("a connection lost after the apply was sent is an unknown outcome; one refused before it left is a plain failure", async () => {
    const lost = await run(["assign", "fleet", "--provider", "codex", "--account", "team", "--apply", "--plan", "0123456789ab"],
      fake(async () => { throw new DaemonConnectionError("socket hang up", "ECONNRESET"); }));
    expect(lost.exitCode).toBe(1);
    expect(lost.logs.join("\n")).toContain("The CLI lost the connection to the daemon before its answer. The apply may still be running, seat by seat, so don't run it again");
    await expect(run(["assign", "fleet", "--provider", "codex", "--account", "team", "--apply", "--plan", "0123456789ab"],
      fake(async () => { throw new DaemonConnectionError("connect ECONNREFUSED", "ECONNREFUSED"); }))).rejects.toThrow("ECONNREFUSED");
  });
});

describe("rig provider status shows each seat against its rig's assignment (#3625 slice 4)", () => {
  const intended = { label: "max-2", reference: "the token file /keys/max-2", requestedBy: "lead@fleet", at: "2026-11-21T08:00:00.000Z" };
  const switched = { kind: "switched", label: "max-2", detail: "Relaunched a@fleet on max-2", at: "2026-11-21T08:00:00.000Z" };
  const seatRow = (seatSession: string, assignment: unknown, configured: unknown = { source: "claude_token", label: "max-2", note: "n" }) =>
    ({ accountId: null, seatSession, rigName: "fleet", boundAt: null, bindingSource: null, runtime: "claude-code", configured, anomalies: [], assignment });
  const MODEL = { accounts: [], signals: [], asOf: "2026-11-21T08:01:00.000Z", bindings: [
    seatRow("a@fleet", { provider: "claude", state: "follows", intended, applied: switched }),
    seatRow("b@fleet", { provider: "claude", state: "override", intended, applied: { ...switched, detail: "Relaunched b@fleet on max-2" },
      override: 'its own token file /keys/max-3 ("max-3")' }, { source: "claude_token", label: "max-3", note: "n" }),
    seatRow("c@fleet", { provider: "claude", state: "not_applied", intended, applied: null }),
    seatRow("u@fleet", { provider: "claude", state: "not_applied", intended,
      applied: { kind: "unknown", label: "max-2", detail: "didn't report a resumed conversation", at: "t", recovery: "rig launch fleet dev.u --snapshot-id s1" } }),
    { ...seatRow("h@fleet", { provider: "codex", state: "follows", intended, applied: switched, asApplied: true }, { source: "default_login", home: "/homes/a", homeNote: "n" }), runtime: "codex" },
    seatRow("e@fleet", { provider: "claude", state: "not_applied", intended, applied: { ...switched, label: "max-1", detail: "Relaunched e@fleet on max-1" } }),
    seatRow("f@fleet", { provider: "claude", state: "not_applied", intended,
      applied: { kind: "failed_before_effect", label: "max-2", detail: "relaunch_no_pane: no pane", at: "t" } }),
    { ...seatRow("x@other", { provider: "claude", state: "no_assignment", intended: null, applied: null }), rigName: "other" },
  ] };
  const deps = (get: (path: string) => unknown) => ({ ...runningDeps(1), clientFactory: () => ({ get: async (p: string) => ({ status: 200, data: get(p) }) }) as never });

  it("prints the rig's assignment, where each seat's configuration stands against it, and its last result; a seat with none prints nothing", async () => {
    const { logs } = await run(["status"], deps(() => MODEL));
    const at = logs.indexOf("ASSIGNMENTS (configured account against the rig's assignment; not proof of the login a running session uses)");
    expect(at).toBeGreaterThan(-1);
    const rig = "    assignment: rig fleet's claude seats to max-2 (the token file /keys/max-2), set 2026-11-21T08:00:00.000Z by lead@fleet; ";
    expect(logs.slice(at + 1)).toEqual([
      "  a@fleet  claude-code  configured: token max-2 (its credential file, as the rig is assigned)",
      `${rig}this seat is configured as assigned`,
      "    last applied: switched (max-2, 2026-11-21T08:00:00.000Z): Relaunched a@fleet on max-2",
      "  b@fleet  claude-code  configured: token max-3 (the seat's own credential file)",
      `${rig}this seat is configured with its own choice: its own token file /keys/max-3 ("max-3")`,
      "    last applied: switched (max-2, 2026-11-21T08:00:00.000Z): Relaunched b@fleet on max-2",
      "  c@fleet  claude-code  configured: token max-2 (the seat's own credential file)",
      `${rig}not applied to this seat yet`,
      "  u@fleet  claude-code  configured: token max-2 (the seat's own credential file)",
      `${rig}this seat isn't known to be configured as assigned: its last result is unknown and may have moved it (see its recovery)`,
      "    last applied: unknown (max-2, t): didn't report a resumed conversation",
      "      recovery: rig launch fleet dev.u --snapshot-id s1",
      "  h@fleet  codex  configured: default login (/homes/a)",
      "    assignment: rig fleet's codex seats to max-2 (the token file /keys/max-2), set 2026-11-21T08:00:00.000Z by lead@fleet; this seat is still as the apply of max-2 left its home",
      "    last applied: switched (max-2, 2026-11-21T08:00:00.000Z): Relaunched a@fleet on max-2",
      "  e@fleet  claude-code  configured: token max-2 (the seat's own credential file)",
      `${rig}this seat isn't configured as assigned yet: its last result moved it to max-1, an earlier assignment`,
      "    last applied: switched (max-1, 2026-11-21T08:00:00.000Z): Relaunched e@fleet on max-1",
      "  f@fleet  claude-code  configured: token max-2 (the seat's own credential file)",
      `${rig}this seat isn't configured as assigned: its last result didn't move it`,
      "    last applied: failed-before-effect (max-2, t): relaunch_no_pane: no pane",
    ]);
    // A label is the operator's name for a reference: never worded as the login a session uses.
    expect(logs.join("\n")).not.toMatch(/signed in|logged in|is using|running on|runs as/i);
  });

  it("says when the assigned label's reference has been removed", async () => {
    const model = { ...MODEL, bindings: [seatRow("a@fleet", { provider: "claude", state: "follows", intended, applied: switched, referenceMissing: true })] };
    const { logs } = await run(["status"], deps(() => model));
    expect(logs.slice(logs.findIndex((l) => l.startsWith("  a@fleet")) + 1)).toEqual([
      "    assignment: rig fleet's claude seats to max-2 (the token file /keys/max-2), set 2026-11-21T08:00:00.000Z by lead@fleet; this seat is configured as assigned",
      "    reference missing: max-2 was removed from this daemon's claude accounts, so this seat is compared only with what an apply left it; add the label again or assign another account",
      "    last applied: switched (max-2, 2026-11-21T08:00:00.000Z): Relaunched a@fleet on max-2",
    ]);
  });

  it("with the seat accounts served (usage windows on), the same lines sit under each seat; --json is the daemon's answer, assignment included", async () => {
    const withSeats = { ...MODEL, seatAccounts: MODEL.bindings.slice(0, 1).map((b) => ({ seatSession: b.seatSession, rigName: b.rigName, runtime: b.runtime,
      configured: b.configured, allowance: { linked: false, reason: "not linked" }, assignment: b.assignment })) };
    const { logs } = await run(["status"], deps(() => withSeats));
    expect(logs).not.toContain("ASSIGNMENTS (configured account against the rig's assignment; not proof of the login a running session uses)");
    const seat = logs.indexOf("  a@fleet  claude-code  configured: token max-2 (its credential file, as the rig is assigned) · allowance not linked");
    expect(logs.slice(seat + 1, seat + 4)).toEqual(["    n", "    allowance not linked: not linked",
      "    assignment: rig fleet's claude seats to max-2 (the token file /keys/max-2), set 2026-11-21T08:00:00.000Z by lead@fleet; this seat is configured as assigned"]);
    const json = await run(["status", "--json"], deps(() => MODEL));
    expect(JSON.parse(json.logs[0]!)).toEqual(MODEL);
  });

  it("an assignment set from a caller that isn't a seat says so in the readable lines; --json keeps the daemon's null", async () => {
    const unnamed = { ...intended, requestedBy: null };
    const model = { ...MODEL, bindings: [seatRow("a@fleet", { provider: "claude", state: "follows", intended: unnamed, applied: switched })] };
    const { logs } = await run(["status"], deps(() => model));
    expect(logs).toContain("    assignment: rig fleet's claude seats to max-2 (the token file /keys/max-2), set 2026-11-21T08:00:00.000Z by a caller that isn't a seat; this seat is configured as assigned");
    const json = await run(["status", "--json"], deps(() => model));
    expect(JSON.parse(json.logs[0]!).bindings[0].assignment.intended.requestedBy).toBeNull();
    const plan = { daemon: "host-a", rig: "fleet", provider: "claude", account: { label: "max-2", reference: "the token file /keys/max-2" }, includeOverrides: false,
      rows: [], codexHomes: [], digest: "0123456789ab", note: "", intent: unnamed };
    const planned = await run(["assign", "fleet", "--provider", "claude", "--account", "max-2"], deps(() => ({ ok: true, plan })));
    expect(planned.logs).toContain("The rig's claude assignment: max-2 (the token file /keys/max-2), applied 2026-11-21T08:00:00.000Z by a caller that isn't a seat.");
  });

  it("a seat that follows the assignment in its own file or home reads as the assignment, not as its own choice", async () => {
    const home = { source: "default_login", home: "/homes/succ", homeFrom: "account-switch", homeNote: "n" };
    const model = { ...MODEL, bindings: [
      { ...seatRow("p@fleet", { provider: "codex", state: "follows", intended, applied: { ...switched, kind: "pending_successor" } }, home), runtime: "codex" },
      { ...seatRow("q@fleet", { provider: "codex", state: "override", intended, applied: null, override: "its account home /homes/succ" }, home), runtime: "codex" }] };
    const { logs } = await run(["status"], deps(() => model));
    expect(logs).toContain("  p@fleet  codex  configured: the seat's home (/homes/succ, from its account-switch env, as the rig is assigned)");
    expect(logs).toContain("  q@fleet  codex  configured: the seat's own home (/homes/succ, from its account-switch env)");
  });

  it("--all-hosts prints each host's seats with their assignment, and an ssh host points at status --host", async () => {
    const view = { hosts: [
      { hostId: "local", status: "ok", usage: "served", readAt: "t" },
      { hostId: "vm-a", status: "unsupported-transport", usage: "unavailable", usageReason: "not read", readAt: null,
        error: "host 'vm-a' is ssh-declared; usage across hosts needs an http registry entry (url; bearer optional). Its seats and assignments: rig provider status --host vm-a" },
    ], items: [], skipped: [], registry: { state: "read" },
    seatAccounts: [{ hostId: "local", seats: [{ seatSession: "a@fleet", rigName: "fleet", runtime: "claude-code", configured: { source: "claude_token", label: "max-2", note: "n" },
      allowance: { linked: false, reason: "not linked" }, assignment: { provider: "claude", state: "follows", intended, applied: switched } }] }] };
    const { logs } = await run(["status", "--all-hosts"], deps((p) => (String(p).startsWith("/api/provider/usage/hosts") ? view : {})));
    expect(logs.join("\n")).toContain("Its seats and assignments: rig provider status --host vm-a");
    expect(logs).toContain("SEATS on local (configured account; not proof of the login a running session uses)");
    expect(logs).toContain("    assignment: rig fleet's claude seats to max-2 (the token file /keys/max-2), set 2026-11-21T08:00:00.000Z by lead@fleet; this seat is configured as assigned");
  });

  it("the plan words a seat that's unchanged only as an apply left its home, not as already on the account", async () => {
    const plan = { daemon: "host-a", rig: "fleet", provider: "codex", account: { label: "team", reference: "the login team saved in /homes/a" }, includeOverrides: false,
      rows: [{ seat: "h@fleet", runtime: "codex", current: "the login in /homes/a", effect: "unchanged", activity: "idle", asApplied: true,
        notes: ["the login active in /homes/a isn't read: if it was switched since (by hand, rig provider switch, or another rig's apply on the same home), this plan doesn't see it and won't move this seat again"] },
        { seat: "r@fleet", runtime: "codex", current: "saved login team (seat registry)", effect: "unchanged", activity: "idle" },
        { seat: "x@fleet", runtime: "codex", current: "saved login team (seat registry)", effect: "unchanged", activity: "idle",
          precheck: { safe: false, reasons: ["seat_restart_refused"], message: "pane_unverified: no bound pane" } }],
      codexHomes: [], digest: "0123456789ab", note: "" };
    const { logs } = await run(["assign", "fleet", "--provider", "codex", "--account", "team"], deps(() => ({ ok: true, plan })));
    expect(logs).toContain("h@fleet: unchanged: still as the apply of team left its home");
    // What the plan can't see for that seat is said under it.
    expect(logs[logs.indexOf("h@fleet: unchanged: still as the apply of team left its home") + 1]).toBe("  the login active in /homes/a isn't read: if it was switched since (by hand, rig provider switch, or another rig's apply on the same home), this plan doesn't see it and won't move this seat again");
    expect(logs).toContain("r@fleet: unchanged, already on team");
    // An unchanged seat that restarts with its switched home shows its restart's precheck when it's unsafe.
    const x = logs.indexOf("x@fleet: unchanged, already on team; activity idle");
    expect(logs.slice(x + 1, x + 3)).toEqual(["  precheck UNSAFE: seat_restart_refused", "  pane_unverified: no bound pane"]);
    expect(logs[logs.indexOf("r@fleet: unchanged, already on team") + 1]).not.toMatch(/precheck/);
  });

  it("the text plan shows a busy seat that restarts with its switched home: its restart note and what it's doing", async () => {
    const restarts = "already on team; moves with its home: the switch makes team the active login of /homes/a, which this seat runs on, so it restarts with it";
    const plan = { daemon: "host-a", rig: "fleet", rigId: "rig-fleet", provider: "codex", account: { label: "team", reference: "the login team saved in /homes/a" }, includeOverrides: false,
      rows: [{ seat: "busy@fleet", runtime: "codex", current: "saved login team (seat registry)", effect: "unchanged", activity: "running",
        precheck: { safe: true, reasons: [] }, notes: [restarts] }],
      codexHomes: [], digest: "0123456789ab", note: "" };
    const { logs } = await run(["assign", "fleet", "--provider", "codex", "--account", "team"], deps(() => ({ ok: true, plan })));
    const at = logs.indexOf("busy@fleet: unchanged, already on team; activity running");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(logs[at + 1]).toBe(`  ${restarts}`);
  });

  it("--host doesn't combine with --all-hosts or --hosts, and asks nothing", async () => {
    const get = vi.fn();
    for (const extra of [["--all-hosts"], ["--hosts", "b"]]) {
      const result = await run(["status", "--host", "vm-a", ...extra], { ...runningDeps(1), clientFactory: () => ({ get }) as never });
      expect(result.exitCode).toBe(1);
      expect(result.logs.join("\n")).toContain("--host runs status on one machine");
    }
    expect(get).not.toHaveBeenCalled();
  });
});
