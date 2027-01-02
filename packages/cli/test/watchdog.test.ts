import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { WatchdogDeps } from "../src/commands/watchdog.js";
import { runProgram } from "../src/cli-error.js";
import { createProgram } from "../src/index.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({
      state: "running",
      healthy: true,
      pid: 1234,
      port: 7433,
    })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

interface StubResponse {
  status: number;
  data: unknown;
}

function makeDeps(opts?: {
  routes?: Record<string, StubResponse>;
}): {
  deps: WatchdogDeps;
  calls: Array<{ method: string; path: string; body?: unknown }>;
} {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const routes = opts?.routes ?? {};
  return {
    calls,
    deps: {
      lifecycleDeps: {} as WatchdogDeps["lifecycleDeps"],
      clientFactory: () =>
        ({
          get: vi.fn(async (path: string) => {
            calls.push({ method: "GET", path });
            return routes[`GET ${path}`] ?? { status: 200, data: {} };
          }),
          getText: vi.fn(async (path: string) => {
            calls.push({ method: "GET", path });
            return { status: 200, data: "" };
          }),
          post: vi.fn(async (path: string, body: unknown) => {
            calls.push({ method: "POST", path, body });
            return routes[`POST ${path}`] ?? { status: 201, data: {} };
          }),
          delete: vi.fn(async (path: string) => {
            calls.push({ method: "DELETE", path });
            return { status: 204, data: null };
          }),
          postText: vi.fn(async (path: string) => {
            calls.push({ method: "POST", path });
            return { status: 200, data: "" };
          }),
          postExpectText: vi.fn(async (path: string) => {
            calls.push({ method: "POST", path });
            return { status: 200, data: "" };
          }),
        }) as unknown as ReturnType<WatchdogDeps["clientFactory"]>,
    },
  };
}

describe("rig watchdog CLI (PL-004 Phase C)", () => {
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...a) => logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => errors.push(a.join(" ")));
    process.exitCode = undefined;
  });

  afterEach(() => vi.unstubAllEnvs());

  it("defaults to the seat rig, including jobs registered there for another rig, even with an older daemon", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "maker@alpha");
    const jobs = [
      { jobId: "incoming", state: "active", targetSession: "maker@alpha", registeredBySession: "ops@beta" },
      { jobId: "outgoing", state: "active", targetSession: "maker@beta", registeredBySession: "ops@alpha" },
      { jobId: "other", state: "active", targetSession: "maker@beta", registeredBySession: "ops@beta" },
    ];
    const { deps, calls } = makeDeps({ routes: { "GET /api/watchdog/list?state=active&rig=alpha": { status: 200, data: jobs } } });
    await createProgram({ watchdogDeps: deps }).parseAsync(["node", "rig", "watchdog", "list", "--full", "--json"]);
    expect(calls[0]?.path).toBe("/api/watchdog/list?state=active&rig=alpha");
    expect(JSON.parse(logs.at(-1)!).map((job: { jobId: string }) => job.jobId)).toEqual(["incoming", "outgoing"]);
    expect(errors.join("\n")).toMatch(/alpha.*--all-rigs/);
  });

  it.each([
    { flags: ["-A"], query: "state=active" },
    { flags: ["--all-rigs"], query: "state=active" },
    { flags: ["--target", "maker@beta"], query: "state=active&target=maker%40beta" },
    { flags: ["--all-rigs", "--rig", "beta", "--target", "maker@beta"], query: "state=active&target=maker%40beta&rig=beta" },
  ])("honors explicit watchdog selectors $flags", async ({ flags, query }) => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "maker@alpha");
    const { deps, calls } = makeDeps({ routes: { [`GET /api/watchdog/list?${query}`]: { status: 200, data: [] } } });
    await createProgram({ watchdogDeps: deps }).parseAsync(["node", "rig", "watchdog", "list", ...flags]);
    expect(calls[0]?.path).toBe(`/api/watchdog/list?${query}`);
  });

  it("watchdog is registered with all v1 subcommands", () => {
    const { deps } = makeDeps();
    const program = createProgram({ watchdogDeps: deps });
    const cmd = program.commands.find((c) => c.name() === "watchdog");
    expect(cmd).toBeDefined();
    const subs = cmd!.commands.map((c) => c.name()).sort();
    expect(subs).toContain("register");
    expect(subs).toContain("list");
    expect(subs).toContain("show");
    expect(subs).toContain("status");
    expect(subs).toContain("stop");
    expect(subs).toContain("fulfill");
    expect(subs).toContain("pause");
    expect(subs).toContain("resume");
  });

  it("register POSTs /api/watchdog/register with spec file contents + structured fields", async () => {
    const { deps, calls } = makeDeps({
      routes: {
        "POST /api/watchdog/register": {
          status: 201,
          data: { jobId: "01J..." },
        },
      },
    });
    const tmp = mkdtempSync(join(tmpdir(), "wd-cli-"));
    const spec = join(tmp, "spec.yaml");
    const yaml =
      "policy: periodic-reminder\ntarget: alice@rig\ninterval_seconds: 60\ncontext:\n  target:\n    session: alice@rig\n  message: ping\n";
    writeFileSync(spec, yaml);
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node",
      "rig",
      "watchdog",
      "register",
      "--spec",
      spec,
      "--policy",
      "periodic-reminder",
      "--target-session",
      "alice@rig",
      "--interval-seconds",
      "60",
      "--registered-by",
      "ops@kernel",
      "--json",
    ]);
    const call = calls.find((c) => c.path === "/api/watchdog/register");
    expect(call).toBeDefined();
    const body = call!.body as Record<string, unknown>;
    expect(body.policy).toBe("periodic-reminder");
    expect(body.specYaml).toBe(yaml);
    expect(body.targetSession).toBe("alice@rig");
    expect(body.intervalSeconds).toBe(60);
    expect(body.registeredBySession).toBe("ops@kernel");
  });

  // PL-004 Phase D: registration-rejection assertion REPLACED with
  // positive registration-accept. workflow-keepalive is now an
  // accepted policy.
  // Cadence flags keep today's parseInt reading; a value whose number changes (or isn't a number)
  // gets a stderr warning naming the flag, the value as typed and what it is read as.
  async function registerWith(cadence: string[], opts?: { json?: boolean; response?: StubResponse }) {
    const { deps, calls } = makeDeps({
      routes: { "POST /api/watchdog/register": opts?.response ?? { status: 201, data: { jobId: "01J..." } } },
    });
    const tmp = mkdtempSync(join(tmpdir(), "wd-cli-"));
    const spec = join(tmp, "spec.yaml");
    writeFileSync(spec, "policy: artifact-pool-ready\n");
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "watchdog", "register", "--spec", spec, "--policy", "artifact-pool-ready",
      "--target-session", "alice@rig", "--registered-by", "ops@kernel", ...cadence, ...(opts?.json ? ["--json"] : []),
    ]);
    const call = calls.find((c) => c.path === "/api/watchdog/register");
    return { body: call?.body as Record<string, unknown> | undefined };
  }

  const CADENCE_FLAGS = [
    ["--interval-seconds", "intervalSeconds"],
    ["--active-wake-interval-seconds", "activeWakeIntervalSeconds"],
    ["--scan-interval-seconds", "scanIntervalSeconds"],
  ] as const;
  const withInterval = (flag: string, value: string) =>
    flag === "--interval-seconds" ? [flag, value] : ["--interval-seconds", "60", flag, value];

  for (const [flag, field] of CADENCE_FLAGS) {
    it.each([["5m", 5], ["1.5", 1], ["1e3", 1], ["30s", 30], ["10x", 10]])(
      `${flag} %s warns on stderr and still sends today's parsed value %d`,
      async (value, sent) => {
        const { body } = await registerWith(withInterval(flag, value));
        expect(body![field]).toBe(sent);
        expect(errors).toEqual([`Warning: ${flag} '${value}' is being interpreted as ${sent} seconds.`]);
      },
    );

    it(`${flag} abc warns that it is not a number and still sends today's NaN (null on the wire)`, async () => {
      const { body } = await registerWith(withInterval(flag, "abc"));
      expect(Number.isNaN(body![field])).toBe(true);
      expect(errors).toEqual([`Warning: ${flag} 'abc' is not a number.`]);
    });

    it.each(["5", "05", "0", "-5"])(`${flag} %s matches the number sent, so it stays quiet`, async (value) => {
      const { body } = await registerWith(withInterval(flag, value));
      expect(body![field]).toBe(Number.parseInt(value, 10));
      expect(errors).toEqual([]);
    });
  }

  it("omitted optional cadences stay omitted and quiet", async () => {
    const { body } = await registerWith(["--interval-seconds", "60"]);
    expect(body!.activeWakeIntervalSeconds).toBeUndefined();
    expect(body!.scanIntervalSeconds).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it("a required abc still gets today's daemon refusal; --json stdout stays clean JSON and the exit is non-zero", async () => {
    const refusal = { error: "intervalSeconds is required" };
    await registerWith(["--interval-seconds", "abc"], { json: true, response: { status: 400, data: refusal } });
    expect(logs.map((line) => JSON.parse(line))).toEqual([refusal]);
    expect(process.exitCode).toBe(1);
    expect(errors).toEqual(["Warning: --interval-seconds 'abc' is not a number."]);
    expect(errors.join("\n")).not.toMatch(/registered/i);
  });

  it("--json keeps stdout to the daemon's JSON when a warning is printed", async () => {
    await registerWith(["--interval-seconds", "5m"], { json: true });
    expect(logs.map((line) => JSON.parse(line))).toEqual([{ jobId: "01J..." }]);
    expect(errors).toEqual(["Warning: --interval-seconds '5m' is being interpreted as 5 seconds."]);
    expect(process.exitCode).toBeUndefined();
  });

  it("register accepts workflow-keepalive (Phase D enum extension surfaces 201 + job_id)", async () => {
    const { deps, calls } = makeDeps({
      routes: {
        "POST /api/watchdog/register": {
          status: 201,
          data: { jobId: "01J...", policy: "workflow-keepalive", state: "active" },
        },
      },
    });
    const tmp = mkdtempSync(join(tmpdir(), "wd-cli-"));
    const spec = join(tmp, "spec.yaml");
    writeFileSync(
      spec,
      "policy: workflow-keepalive\ntarget:\n  session: alice@rig\ninterval_seconds: 1800\ncontext:\n  workflow_instance_id: 01ABC\n",
    );
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node",
      "rig",
      "watchdog",
      "register",
      "--spec",
      spec,
      "--policy",
      "workflow-keepalive",
      "--target-session",
      "alice@rig",
      "--interval-seconds",
      "1800",
      "--registered-by",
      "ops@kernel",
      "--json",
    ]);
    const call = calls.find((c) => c.path === "/api/watchdog/register");
    expect(call).toBeDefined();
    const body = call!.body as Record<string, unknown>;
    expect(body.policy).toBe("workflow-keepalive");
    // exit code unchanged since 201 is success.
    expect(process.exitCode).toBeUndefined();
  });

  it("register help lists workflow-keepalive as an accepted policy", () => {
    const { deps } = makeDeps();
    const program = createProgram({ watchdogDeps: deps });
    const watchdog = program.commands.find((c) => c.name() === "watchdog");
    const register = watchdog?.commands.find((c) => c.name() === "register");
    expect(register).toBeDefined();
    expect(register!.helpInformation()).toContain("workflow-keepalive");
    expect(register!.helpInformation()).toMatch(/queue block.*wake-watchdog/i);
  });

  it("registers a context threshold without a spec file", async () => {
    const { deps, calls } = makeDeps();
    const tmp = mkdtempSync(join(tmpdir(), "wd-cli-context-"));
    const transcript = join(tmp, "session.jsonl");
    writeFileSync(transcript, "1234");
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node",
      "rig",
      "watchdog",
      "register",
      "--policy",
      "context-usage-threshold",
      "--target-session",
      "alice@rig",
      "--threshold-mb",
      "1.5",
      "--watched-file",
      transcript,
      "--interval-seconds",
      "60",
      "--registered-by",
      "ops@kernel",
      "--message",
      "Prepare continuity now",
      "--json",
    ]);
    const request = calls.find((call) => call.path === "/api/watchdog/register");
    expect(request?.body).toMatchObject({
      policy: "context-usage-threshold",
      targetSession: "alice@rig",
      thresholdBytes: 1_500_000,
      watchedFilePath: transcript,
    });
    expect((request?.body as { specYaml: string }).specYaml).toContain("Prepare continuity now");
  });

  it.each([
    ["4.1", 4_100_000],
    ["8.2", 8_200_000],
    ["16.4", 16_400_000],
    ["2.05", 2_050_000],
    ["0.000001", 1],
    ["4.100000000", 4_100_000],
    ["9007199253.740999", 9_007_199_253_740_999],
  ])("registers --threshold-mb %s as exactly %i bytes", async (mb, bytes) => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "register", "--policy", "context-usage-threshold", "--target-session", "alice@rig",
      "--threshold-mb", mb, "--interval-seconds", "60", "--registered-by", "ops@kernel", "--json"]);
    const request = calls.find((call) => call.path === "/api/watchdog/register");
    expect(request?.body).toMatchObject({ policy: "context-usage-threshold", thresholdBytes: bytes });
  });

  it("registers token and percent context thresholds without a spec or transcript", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node",
      "rig",
      "watchdog",
      "register",
      "--policy",
      "context-usage-threshold",
      "--target-session",
      "alice@rig",
      "--threshold-tokens",
      "600000",
      "--interval-seconds",
      "60",
      "--registered-by",
      "ops@kernel",
      "--json",
    ]);
    const request = calls.find((call) => call.path === "/api/watchdog/register");
    expect(request?.body).toMatchObject({
      policy: "context-usage-threshold",
      targetSession: "alice@rig",
      thresholdTokens: 600_000,
      thresholdBytes: undefined,
    });
    expect((request?.body as { specYaml: string }).specYaml).toContain("threshold_tokens: 600000");

    const percentDeps = makeDeps();
    const percentProgram = createProgram({ watchdogDeps: percentDeps.deps });
    percentProgram.exitOverride();
    await percentProgram.parseAsync([
      "node",
      "rig",
      "watchdog",
      "register",
      "--policy",
      "context-usage-threshold",
      "--target-session",
      "alice@rig",
      "--threshold-percent",
      "70",
      "--interval-seconds",
      "60",
      "--registered-by",
      "ops@kernel",
      "--json",
    ]);
    const percentRequest = percentDeps.calls.find((call) => call.path === "/api/watchdog/register");
    expect(percentRequest?.body).toMatchObject({ thresholdPercent: 70 });
  });

  it("rejects mixing threshold units", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await program.parseAsync([
        "node",
        "rig",
        "watchdog",
        "register",
        "--policy",
        "context-usage-threshold",
        "--target-session",
        "alice@rig",
        "--threshold-tokens",
        "600000",
        "--threshold-percent",
        "70",
        "--interval-seconds",
        "60",
        "--registered-by",
        "ops@kernel",
      ]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }
    expect(calls.find((call) => call.path === "/api/watchdog/register")).toBeUndefined();
  });

  it("registers a count and a floor threshold without a spec, and says who should register them", async () => {
    for (const [flag, value, body, yaml] of [
      ["--threshold-compactions", "3", { thresholdCompactions: 3 }, "threshold_compactions: 3"],
      ["--threshold-floor-tokens", "60000", { thresholdFloorTokens: 60000 }, "threshold_floor_tokens: 60000"],
    ] as const) {
      const { deps, calls } = makeDeps();
      const program = createProgram({ watchdogDeps: deps });
      program.exitOverride();
      await program.parseAsync(["node", "rig", "watchdog", "register", "--policy", "context-usage-threshold", "--target-session", "alice@rig",
        flag, value, "--interval-seconds", "60", "--registered-by", "ops@kernel", "--json"]);
      const request = calls.find((call) => call.path === "/api/watchdog/register");
      expect(request?.body).toMatchObject({ policy: "context-usage-threshold", targetSession: "alice@rig", thresholdBytes: undefined, ...body });
      expect((request?.body as { specYaml: string }).specYaml).toContain(yaml);
    }
    const { deps } = makeDeps();
    const register = createProgram({ watchdogDeps: deps }).commands.find((c) => c.name() === "watchdog")?.commands.find((c) => c.name() === "register");
    const help = register?.helpInformation() ?? "";
    expect(help).toContain("--threshold-compactions");
    expect(help).toContain("--threshold-floor-tokens");
    let text = "";
    register?.configureOutput({ writeOut: (str) => { text += str; } });
    register?.outputHelp();
    expect(text).toMatch(/Register it from the owner or orchestrator\s+seat/);
    expect(text).toMatch(/once per occupant/);
    // The continuity action and the notice are both: the action runs first, then the notice is sent (not one or the other).
    expect(text).toMatch(/sends a notice and, if the spec\s+declares a continuity_action, runs that first/);
    expect(text).not.toMatch(/notice \(or the spec/);
    expect(text).toMatch(/adopted or attached without a recorded OpenRig launch/);
  });

  it.each([
    [["--threshold-compactions", "3", "--threshold-floor-tokens", "1000"]],
    [["--threshold-compactions", "3", "--threshold-tokens", "1000"]],
    [["--threshold-floor-tokens", "1000", "--threshold-percent", "50"]],
    [["--threshold-compactions", "0"]],
    [["--threshold-compactions", "1.5"]],
    [["--threshold-compactions", "abc"]],
    [["--threshold-floor-tokens", "-5"]],
    [["--threshold-floor-tokens", String(2 ** 60)]],
    [["--threshold-mb", "4.1000001"]],
    [["--threshold-mb", "0.0000001"]],
    [["--threshold-mb", "4.10000000000000001"]],
    [["--threshold-mb", "abc"]],
  ])("rejects %j before calling the daemon", async (flags) => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await program.parseAsync(["node", "rig", "watchdog", "register", "--policy", "context-usage-threshold", "--target-session", "alice@rig",
        ...flags, "--interval-seconds", "60", "--registered-by", "ops@kernel"]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }
    expect(calls.find((call) => call.path === "/api/watchdog/register")).toBeUndefined();
  });

  it("teaches conservative calibration and the margin rationale in register help", () => {
    const { deps } = makeDeps();
    const program = createProgram({ watchdogDeps: deps });
    const watchdog = program.commands.find((command) => command.name() === "watchdog");
    const register = watchdog?.commands.find((command) => command.name() === "register");
    const help = register?.helpInformation() ?? "";
    expect(help).toContain("context-usage-threshold");
    expect(help).toMatch(/113K.*153K.*tokens.*MB/i);
    expect(help).toMatch(/margin.*protection/i);
  });

  it("list asks the daemon for active jobs by default", async () => {
    const { deps, calls } = makeDeps({
      routes: { "GET /api/watchdog/list?state=active": { status: 200, data: { jobs: [], nextAfter: null } } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "list", "--json"]);
    expect(calls.map((c) => c.path)).toEqual(["/api/watchdog/list?state=active"]);
    expect(JSON.parse(logs.at(-1)!)).toEqual([]);
  });

  it("list --state and --target are sent to the daemon, and only its matching jobs are shown", async () => {
    const job = { jobId: "stopped-job", policy: "periodic-reminder", specYaml: "policy: periodic-reminder\nmessage: m",
      targetSession: "worker@rig", intervalSeconds: 60, state: "stopped" };
    const { deps, calls } = makeDeps({
      routes: { "GET /api/watchdog/list?state=stopped%2Cterminal&target=worker%40rig": { status: 200, data: { jobs: [job], nextAfter: null } } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "list", "--state", "stopped,terminal", "--target", "worker@rig", "--full", "--json"]);
    expect(calls.map((c) => c.path)).toEqual(["/api/watchdog/list?state=stopped%2Cterminal&target=worker%40rig"]);
    expect(JSON.parse(logs.at(-1)!)).toEqual([job]);
  });

  it("list --all --target asks for that target in every state", async () => {
    const { deps, calls } = makeDeps({
      routes: { "GET /api/watchdog/list?target=worker%40rig": { status: 200, data: { jobs: [], nextAfter: null } } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "list", "--all", "--target", "worker@rig", "--json"]);
    expect(calls.map((c) => c.path)).toEqual(["/api/watchdog/list?target=worker%40rig"]);
  });

  it("list filters an older daemon's complete array the same way", async () => {
    const base = { policy: "periodic-reminder", specYaml: "policy: periodic-reminder\nmessage: m", intervalSeconds: 60 };
    const jobs = [
      { ...base, jobId: "other-policy", policy: "artifact-pool-ready", targetSession: "worker@rig", state: "stopped" },
      { ...base, jobId: "a", targetSession: "worker@rig", state: "stopped" },
      { ...base, jobId: "b", targetSession: "other@rig", state: "stopped" },
      { ...base, jobId: "c", targetSession: "worker@rig", state: "active" },
    ];
    const { deps } = makeDeps({
      // A daemon from before filtering ignores the query and sends the complete array.
      routes: { "GET /api/watchdog/list?state=stopped&target=worker%40rig&policy=periodic-reminder": { status: 200, data: jobs } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "list", "--state", "stopped", "--target", "worker@rig",
      "--policy", "periodic-reminder", "--full", "--json"]);
    expect(JSON.parse(logs.at(-1)!)).toEqual([jobs[1]]);
  });

  it("list --state with a misspelt state gives the daemon's own answer without asking, so an older daemon can't show an empty list", async () => {
    const { deps, calls } = makeDeps({
      // An older daemon would ignore the query and send every job, which a misspelt state would then filter to nothing.
      routes: { "GET /api/watchdog/list?state=stoppd": { status: 200, data: [{ jobId: "a", state: "stopped" }] } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "list", "--state", "stoppd,active", "--json"]);
    expect(calls).toEqual([]);
    expect(JSON.parse(logs.at(-1)!)).toEqual(
      { error: "state_invalid", message: "state must be one of active, stopped or terminal", states: ["stoppd"] });
    expect(process.exitCode).toBe(1);
  });

  it("list --state with an empty selection filters no state, as the daemon does", async () => {
    const base = { policy: "periodic-reminder", specYaml: "policy: periodic-reminder\nmessage: m", intervalSeconds: 60, targetSession: "worker@rig" };
    const jobs = [{ ...base, jobId: "a", state: "stopped" }, { ...base, jobId: "c", state: "active" }];
    const { deps, calls } = makeDeps({
      // An older daemon's complete array: nothing is filtered out here.
      routes: { "GET /api/watchdog/list?state=%2C": { status: 200, data: jobs } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "list", "--state", ",", "--full", "--json"]);
    expect(calls.map((c) => c.path)).toEqual(["/api/watchdog/list?state=%2C"]);
    expect(JSON.parse(logs.at(-1)!)).toEqual(jobs);
    expect(process.exitCode).toBeUndefined();
  });

  it("list defaults to at most 100 active compact jobs", async () => {
    const jobs = Array.from({ length: 101 }, (_, index) => ({
      jobId: `job-${index}`,
      policy: "periodic-reminder",
      specYaml: `policy: periodic-reminder\nmessage: ${"x".repeat(1_000)}`,
      targetSession: `worker-${index}@rig`,
      intervalSeconds: 60,
      lastEvaluationAt: "2026-09-02T06:00:00.000Z",
      lastFireAt: null,
      actionable: index === 100,
      lastActionableAt: index === 100 ? "2026-09-02T06:00:00.000Z" : null,
      state: "active",
      registeredBySession: "ops@rig",
      registeredAt: "2026-09-02T05:00:00.000Z",
    }));
    jobs.push({
      ...jobs[0],
      jobId: "stopped-job",
      state: "stopped",
    });
    const { deps } = makeDeps({
      // An older daemon's complete array, so the stopped job is filtered here.
      routes: { "GET /api/watchdog/list?state=active": { status: 200, data: jobs } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "list", "--json"]);

    const result = JSON.parse(logs.at(-1)!) as Array<Record<string, unknown>>;
    expect(result).toHaveLength(100);
    expect(result.every((job) => job.state === "active")).toBe(true);
    expect(result[0]).toEqual({
      jobId: "job-100",
      policy: "periodic-reminder",
      targetSession: "worker-100@rig",
      intervalSeconds: 60,
      lastEvaluationAt: "2026-09-02T06:00:00.000Z",
      lastFireAt: null,
      actionable: true,
      lastActionableAt: "2026-09-02T06:00:00.000Z",
      state: "active",
      registeredAt: "2026-09-02T05:00:00.000Z",
    });
    expect(result[0]).not.toHaveProperty("specYaml");
    expect(result.some((job) => job.jobId === "stopped-job")).toBe(false);
    expect(errors.at(-1)).toMatch(/Showing 100 of 101.*--all --full/);
  });

  it.each([
    { flags: [], count: 101 },
    { flags: ["--full", "--limit", "1"], count: 1 },
  ])("list --policy returns $count matches from a daemon page with flags $flags", async ({ flags, count }) => {
    const jobs = Array.from({ length: 101 }, (_, index) => ({
      jobId: `job-${index}`,
      policy: "periodic-reminder",
      state: "active",
      specYaml: "policy: periodic-reminder\nmessage: ping",
      actionable: index === 100,
    }));
    const path = "/api/watchdog/list?state=active&policy=periodic-reminder";
    const { deps, calls } = makeDeps({
      routes: { [`GET ${path}`]: { status: 200, data: { jobs, nextAfter: null } } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "list", "--policy", "periodic-reminder", "--json", ...flags]);

    expect(calls.map((c) => c.path)).toEqual([path]);
    const result = JSON.parse(logs.at(-1)!);
    expect(result).toHaveLength(count);
    if (flags.includes("--full")) {
      expect(result).toEqual([jobs[100]]);
      expect(errors.at(-1)).toMatch(/Showing 1 of 101/);
    } else {
      expect(result.map((job: { jobId: string }) => job.jobId)).toEqual(jobs.map((job) => job.jobId));
      expect(result[0]).not.toHaveProperty("specYaml");
      expect(errors).toEqual([]);
    }
  });

  it("list keeps a job's invalid spec in the compact output, and adds nothing to the others", async () => {
    const invalid = { code: "spec_invalid", field: null, message: "watchdog spec must be a YAML mapping", since: "2026-11-29T05:00:00.000Z", count: 7 };
    const job = { jobId: "bad-job", policy: "periodic-reminder", specYaml: "- not\n- a mapping\n", targetSession: "worker@rig",
      intervalSeconds: 60, state: "active" };
    const { deps } = makeDeps({
      routes: { "GET /api/watchdog/list?state=active": { status: 200, data: { jobs: [{ ...job, invalid }, { ...job, jobId: "good-job" }], nextAfter: null } } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "list", "--json"]);

    const result = JSON.parse(logs.at(-1)!) as Array<Record<string, unknown>>;
    expect(result.find((j) => j.jobId === "bad-job")?.invalid).toEqual(invalid);
    expect(result.find((j) => j.jobId === "good-job")).not.toHaveProperty("invalid");
  });

  it("list --all --full preserves the complete legacy record", async () => {
    const jobs = [
      {
        jobId: "active-job",
        policy: "periodic-reminder",
        specYaml: "policy: periodic-reminder\nmessage: full record",
        targetSession: "worker@rig",
        intervalSeconds: 60,
        state: "active",
      },
      {
        jobId: "stopped-job",
        policy: "periodic-reminder",
        specYaml: "policy: periodic-reminder\nmessage: stopped history",
        targetSession: "worker@rig",
        intervalSeconds: 60,
        state: "stopped",
      },
    ];
    const { deps } = makeDeps({
      routes: { "GET /api/watchdog/list": { status: 200, data: jobs } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node",
      "rig",
      "watchdog",
      "list",
      "--all",
      "--full",
      "--json",
    ]);

    expect(JSON.parse(logs.at(-1)!)).toEqual(jobs);
  });

  it("show GETs /api/watchdog/:jobId", async () => {
    const { deps, calls } = makeDeps({
      routes: { "GET /api/watchdog/job-1": { status: 200, data: { jobId: "job-1" } } },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "show", "job-1", "--json"]);
    expect(calls.find((c) => c.path === "/api/watchdog/job-1")).toBeDefined();
  });

  it("status GETs /api/watchdog/:jobId/status", async () => {
    const { deps, calls } = makeDeps({
      routes: {
        "GET /api/watchdog/job-1/status": {
          status: 200,
          data: { job: { jobId: "job-1" }, recentHistory: [] },
        },
      },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "status", "job-1", "--json"]);
    expect(calls.find((c) => c.path === "/api/watchdog/job-1/status")).toBeDefined();
  });

  it("fulfill POSTs the occurrence, its evidence and reason, and prints the daemon's words; its help says it's never a delivery", async () => {
    const { deps, calls } = makeDeps({
      routes: { "POST /api/watchdog/job-1/fulfill": { status: 200, data: { ok: true, said: "Recorded: its retries stop, and the job keeps its schedule; no reminder is recorded as delivered." } } },
    });
    const logs: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "watchdog", "fulfill", "job-1", "--occurrence", "watchdog-occurrence-abc",
      "--evidence", "journal read back", "--reason", "covered by the lead", "--completed-at", "2026-12-31T14:11:34Z"]);
    log.mockRestore();
    const call = calls.find((c) => c.path === "/api/watchdog/job-1/fulfill");
    expect(call?.body).toEqual({ occurrence: "watchdog-occurrence-abc", evidence: "journal read back", reason: "covered by the lead", completedAt: "2026-12-31T14:11:34Z" });
    expect(logs).toEqual(["Recorded: its retries stop, and the job keeps its schedule; no reminder is recorded as delivered."]);
    const fulfill = createProgram({ watchdogDeps: deps }).commands.find((c) => c.name() === "watchdog")!.commands.find((c) => c.name() === "fulfill")!;
    expect(fulfill.description()).toMatch(/never a delivered reminder/);
  });

  it("stop POSTs /api/watchdog/:jobId/stop with reason", async () => {
    const { deps, calls } = makeDeps({
      routes: {
        "POST /api/watchdog/job-1/stop": { status: 200, data: { state: "stopped" } },
      },
    });
    const program = createProgram({ watchdogDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node",
      "rig",
      "watchdog",
      "stop",
      "job-1",
      "--reason",
      "tester stop",
      "--json",
    ]);
    const call = calls.find((c) => c.path === "/api/watchdog/job-1/stop");
    expect(call).toBeDefined();
    expect((call!.body as { reason: string }).reason).toBe("tester stop");
  });

  describe("update", () => {
    async function runUpdate(args: string[], response: StubResponse = { status: 200, data: { job: { jobId: "job-1" } } }) {
      const { deps, calls } = makeDeps({ routes: { "POST /api/watchdog/job-1/update": response } });
      const program = createProgram({ watchdogDeps: deps });
      program.exitOverride();
      await program.parseAsync(["node", "rig", "watchdog", "update", "job-1", ...args]);
      return calls.filter((c) => c.path === "/api/watchdog/job-1/update");
    }

    it("sends only the interval it was given", async () => {
      const calls = await runUpdate(["--interval-seconds", "600", "--json"]);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body).toEqual({ intervalSeconds: 600 });
    });

    it("sends the message and the spec file contents when given", async () => {
      const spec = join(mkdtempSync(join(tmpdir(), "wd-cli-")), "spec.yaml");
      writeFileSync(spec, "policy: periodic-reminder\nmessage: hi\n");
      const calls = await runUpdate(["--message", "new words", "--spec", spec, "--json"]);
      expect(calls[0]!.body).toEqual({ message: "new words", specYaml: "policy: periodic-reminder\nmessage: hi\n" });
    });

    it("sends nothing and fails when no field is given", async () => {
      expect(await runUpdate(["--json"])).toEqual([]);
      expect(errors.join("\n")).toMatch(/--interval-seconds|--message|--spec/);
      expect(process.exitCode).toBe(1);
    });

    it("says on the command what it cannot change and when the interval takes effect", () => {
      const { deps } = makeDeps();
      const update = createProgram({ watchdogDeps: deps }).commands.find((c) => c.name() === "watchdog")!
        .commands.find((c) => c.name() === "update");
      expect(update).toBeDefined();
      const help = update!.helpInformation() + (update!.description() ?? "");
      expect(help).toMatch(/last evaluation/i);
      expect(help).toMatch(/stopped|finished/i);
    });

    it("exits non-zero when the daemon refuses", async () => {
      await runUpdate(["--interval-seconds", "5", "--json"], { status: 409, data: { error: "job_stopped" } });
      expect(process.exitCode).toBe(1);
    });
  });

  describe("pause and resume (#5132)", () => {
    async function run(args: string[], routes: Record<string, StubResponse> = {}) {
      const { deps, calls } = makeDeps({ routes });
      const program = createProgram({ watchdogDeps: deps });
      program.exitOverride();
      await program.parseAsync(["node", "rig", "watchdog", ...args]);
      return calls;
    }
    const sub = (name: string) => {
      const { deps } = makeDeps();
      return createProgram({ watchdogDeps: deps }).commands.find((c) => c.name() === "watchdog")!
        .commands.find((c) => c.name() === name)!;
    };

    it("keeps the help text the review asked for: --state, HH:MM's local time, --rig across hosts, resume's selector", () => {
      const flat = (t: string) => t.replace(/\s+/g, " ");
      const list = flat(sub("list").helpInformation());
      expect(list).toContain("Only jobs in these states (active, stopped, terminal; comma-separated), chosen by the daemon");
      const pause = sub("pause");
      expect(flat(pause.helpInformation())).toContain("HH:MM (this machine's local time)");
      let after = "";
      pause.configureOutput({ writeOut: (t) => { after += t; } });
      pause.outputHelp();
      expect(flat(after)).toContain("local time of the machine running this command");
      expect(flat(after)).toContain("member@rig@host, is not matched by --rig rig");
      const resume = sub("resume").description();
      expect(resume).toContain("a plain reminder paused by its id is resumed too");
      expect(resume).toContain("a job the selector wouldn't pause");
    });

    it("pauses one job with no end and no other field", async () => {
      expect(await run(["pause", "job-1", "--json"])).toEqual([{ method: "POST", path: "/api/watchdog/job-1/pause", body: {} }]);
    });

    it("sends an ISO time with the machine's timezone, or a duration as seconds", async () => {
      const at = await run(["pause", "job-1", "--until", "2026-12-25T09:00:00-05:00", "--json"]);
      expect(at[0]!.body).toEqual({ until: "2026-12-25T09:00:00-05:00", timezone: expect.any(String) });
      const hours = await run(["pause", "job-1", "--until", "12h", "--json"]);
      expect(hours[0]!.body).toEqual({ forSeconds: 43200 });
      const clock = await run(["pause", "job-1", "--until", "09:00", "--json"]);
      expect(clock[0]!.body).toEqual({ until: "09:00", timezone: expect.any(String) });
    });

    it("refuses a duration the --wake-after form doesn't take, before any daemon call", async () => {
      const { deps, calls } = makeDeps();
      const err: string[] = [];
      let exitCode = 0;
      await runProgram(createProgram({ watchdogDeps: deps }), ["node", "rig", "watchdog", "pause", "job-1", "--until", "7d"],
        { out: () => {}, err: (line) => err.push(line), exit: (code) => { exitCode = code; } });
      expect(err.join("\n")).toContain("must be a positive integer with an optional s, m or h suffix (for example 90s, 15m, 168h)");
      expect(exitCode).not.toBe(0);
      expect(calls).toEqual([]);
    });

    it("sends the reason", async () => {
      expect((await run(["pause", "job-1", "--reason", "parked", "--json"]))[0]!.body).toEqual({ reason: "parked" });
    });

    it("pauses by rig or by seat through the selector route", async () => {
      expect((await run(["pause", "--rig", "team", "--json"]))[0]).toMatchObject({ path: "/api/watchdog/pause", body: { rig: "team" } });
      expect((await run(["pause", "--session", "orch@team", "--json"]))[0]).toMatchObject({ path: "/api/watchdog/pause", body: { session: "orch@team" } });
    });

    it("needs exactly one of a job id, --rig and --session, and calls nothing otherwise", async () => {
      expect(await run(["pause", "--json"])).toEqual([]);
      expect(errors.join("\n")).toContain("Give one of <jobId>, --rig <rig> or --session <seat>");
      expect(process.exitCode).toBe(1);
      expect(await run(["pause", "job-1", "--rig", "team", "--json"])).toEqual([]);
      expect(await run(["resume", "--json"])).toEqual([]);
    });

    it("says so on stderr when a rig or seat has nothing to pause, and still exits 0", async () => {
      await run(["pause", "--rig", "team", "--json"], { "POST /api/watchdog/pause": { status: 200, data: { matched: 0, paused: [], skipped: [] } } });
      expect(errors.join("\n")).toContain("No active watchdog job wakes a seat in rig team");
      expect(process.exitCode).toBeUndefined();
    });

    it("resumes one job, or every paused job of a rig or seat", async () => {
      expect(await run(["resume", "job-1", "--json"])).toEqual([{ method: "POST", path: "/api/watchdog/job-1/resume", body: {} }]);
      expect((await run(["resume", "--rig", "team", "--json"]))[0]).toMatchObject({ path: "/api/watchdog/resume", body: { rig: "team" } });
    });

    it("exits non-zero when the daemon refuses", async () => {
      await run(["pause", "job-1", "--json"], { "POST /api/watchdog/job-1/pause": { status: 409, data: { error: "job_stopped" } } });
      expect(process.exitCode).toBe(1);
    });

    it("list keeps pausedAt and pausedUntil on a paused job and adds nothing to the others", async () => {
      const job = { jobId: "a", policy: "periodic-reminder", targetSession: "w@rig", intervalSeconds: 60, state: "active" };
      await run(["list", "--json"], { "GET /api/watchdog/list?state=active": { status: 200, data: { jobs: [
        { ...job, pausedAt: "2026-12-22T00:00:00.000Z", pausedUntil: null }, { ...job, jobId: "b", pausedAt: null, pausedUntil: null }], nextAfter: null } } });
      const result = JSON.parse(logs.at(-1)!) as Array<Record<string, unknown>>;
      expect(result.find((j) => j.jobId === "a")).toMatchObject({ pausedAt: "2026-12-22T00:00:00.000Z", pausedUntil: null });
      expect(result.find((j) => j.jobId === "b")).not.toHaveProperty("pausedAt");
    });

    it("says in the help what resume does and what the shortcut leaves running; stop points to pause", () => {
      const pause = sub("pause");
      let help = "";
      pause.configureOutput({ writeOut: (text) => { help += text; } });
      pause.outputHelp();
      expect(help).toContain("not replayed");
      expect(help).toContain("ISO time with an offset");
      expect(help).toContain("OpenRig never pauses");
      expect(sub("stop").description()).toContain("rig watchdog pause");
    });
  });
});
