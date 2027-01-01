import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// S5 (OPR.0.5.4.7) — CLI surface for rig seat set-model / stop / clean: required
// options, route paths + bodies posted, human output, refusal printing, --json
// pass-through with non-zero exit.
import { describe, it, expect, vi, afterEach } from "vitest";
import { Command } from "commander";
import { seatCommand } from "../src/commands/seat.js";
import { DaemonConnectionError, DaemonResponseError, DaemonTimeoutError } from "../src/client.js";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function mockLifecycleDeps(): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => {
      if (p === STATE_FILE) {
        return JSON.stringify({ pid: 123, port: 7433, db: "test.sqlite", startedAt: "2026-04-20T00:00:00Z" } as DaemonState);
      }
      return null;
    }),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

function makeDeps(response: { status: number; data: unknown }, calls: Array<{ path: string; body: unknown }>): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps(),
    clientFactory: () => ({
      get: vi.fn(async (path: string) => { calls.push({ path, body: undefined }); return response; }),
      post: vi.fn(async (path: string, body: unknown) => { calls.push({ path, body }); return response; }),
    }) as unknown as ReturnType<StatusDeps["clientFactory"]>,
  };
}

function applyExitOverride(cmd: Command): void {
  cmd.exitOverride();
  for (const sub of cmd.commands) applyExitOverride(sub as Command);
}

function makeCommand(deps: StatusDeps): Command {
  const program = new Command();
  program.addCommand(seatCommand(deps));
  applyExitOverride(program);
  return program;
}

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; errors: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  const exitCode = process.exitCode;
  process.exitCode = originalExitCode;
  return { logs, errors, exitCode };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("opt-in seat scope stop", () => {
  it.each([false, true])("reports an older daemon's missing scope outcome (json=%s)", async json => {
    const { logs, errors, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: { ok: true,
      sessionName: "worker@fixture" } }, [])).parseAsync([
      "node", "rig", "seat", "stop", "worker@fixture", "--reason", "test", "--stop-scopes", ...(json ? ["--json"] : []),
    ]));
    expect(exitCode).toBe(2);
    expect([...logs, ...errors].join("\n")).toContain("did not report scope cleanup");
    if (json) expect(JSON.parse(logs[0]!)).toMatchObject({ ok: false, code: "scope_cleanup_unreported", sessionName: "worker@fixture" });
  });
  it("forwards the flag and prints the separate scope result", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const { logs, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: { ok: true,
      sessionName: "worker@fixture", seat: { logicalId: "worker", rigName: "fixture" },
      scopeStop: { state: "stopped", message: "Scope stopped" } } }, calls)).parseAsync([
      "node", "rig", "seat", "stop", "worker@fixture", "--reason", "test", "--stop-scopes",
    ]));
    expect(calls).toEqual([{ path: "/api/seat/stop/worker%40fixture", body: { reason: "test", operator: undefined, stopScopes: true } }]);
    expect(logs.join("\n")).toContain("Scope stopped");
    expect(exitCode).toBeUndefined();
  });
});

describe("terminal interaction policy", () => {
  it("records the explicit preset and actor exceptions without changing native permissions", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const { logs, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 200,
      data: { ok: true, effect: "Saved for managed checks; no native permission change." } }, calls)).parseAsync([
      "node", "rig", "seat", "set-terminal-policy", "reviewer@team", "--preset", "help-within-instructions",
      "--helper", "helper@team", "--peer-model", "deny", "--openrig-compaction", "allow", "--reason", "Keep the review model",
    ]));
    expect(calls).toEqual([{ path: "/api/seat/set-terminal-policy/reviewer%40team", body: {
      preset: "help-within-instructions", helpers: ["helper@team"],
      exceptions: { peer: { model: "deny" }, openrig: { compaction: "allow" } },
      rigDefault: false, reason: "Keep the review model", operator: undefined,
    } }]);
    expect(exitCode).toBeUndefined();
    expect(logs.join("\n")).toContain("rig seat status 'reviewer@team'");
  });

  it("shows actor scope and enforcement limits in the ordinary seat account", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const { logs } = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {
      seat_ref: "reviewer@team", terminalPolicy: { state: "planned", label: "Custom", source: "explicit",
        instruction: "Keep the review model", rules: { peer: { compaction: "allow", model: "deny" } },
        supported: { compaction: "managed", model: "saved setting; native effect unverified" } },
    } }, calls)).parseAsync(["node", "rig", "seat", "status", "reviewer@team"]));
    expect(logs.join("\n")).toContain("Terminal interaction (planned; managed checks): Custom [explicit]");
    expect(logs.join("\n")).toContain("peer: compaction=allow; model/effort=deny");
    expect(logs.join("\n")).toContain("Other interventions: guidance-only");
  });
});

describe("#729 startup warnings", () => {
  it.each([[200, false], [200, true], [409, false], [409, true]] as const)("seat launch retains warnings and HTTP %s (json=%s)", async (status, json) => {
    const warning = "Startup submission unverified: capture unavailable";
    const calls: Array<{ path: string; body: unknown }> = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const deps = makeDeps({ status, data: { ok: status === 200, message: "Identity needs attention", warnings: [warning] } }, calls);
    const { logs, exitCode } = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--reason", "requested", ...(json ? ["--json"] : []),
    ]));
    expect(exitCode).toBe(status === 200 ? undefined : 1);
    if (json) {
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]!).warnings).toEqual([warning]);
      expect(warn).not.toHaveBeenCalled();
    } else expect(warn).toHaveBeenCalledWith(`Warning: ${warning}`);
    expect(calls).toHaveLength(1);
  });
});

describe("startup-file refusal after a partial stop", () => {
  it.each(["none", "detach_attempted", "detached", "kill_attempted"])("prints stop progress %s in plain words and preserves JSON", async stopPhase => {
    const partialEffect = stopPhase !== "none";
    const data = { ok: false, code: "startup_file_missing", message: "The required startup file is missing.", partialEffect, stopPhase };
    for (const json of [false, true]) {
      const calls: Array<{ path: string; body: unknown }> = [];
      const { logs, errors, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 409, data }, calls)).parseAsync([
        "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--stop", "--reason", "requested", ...(json ? ["--json"] : []),
      ]));
      expect(exitCode).toBe(1);
      expect(calls).toHaveLength(1);
      if (json) {
        expect(JSON.parse(logs.join("\n"))).toEqual(data);
        expect(errors).toEqual([]);
      } else {
        const text = errors.join("\n");
        expect(text).toContain(data.message);
        if (partialEffect) expect(text).toContain(`Stop progress: ${stopPhase.replaceAll("_", " ")}; terminal changes may have occurred.`);
        else expect(text).not.toMatch(/Stop phase:|Stop progress:/);
        expect(text).not.toContain("partial effect:");
        if (partialEffect) expect(text).toContain("Detached clients may need their terminal view reopened");
        else expect(text).not.toContain("terminal view reopened");
      }
    }
  });
});

describe("default-path rig seat continue", () => {
  it.each([false, true])("names CLI inspection for an ambiguous continuation refusal (json=%s)", async json => {
    const data = { ok: false, code: "continuation_unavailable", message: "No verified pending startup-context delivery exists for this occupant. Refresh to inspect its actual state." };
    const original = structuredClone(data);
    const calls: Array<{ path: string; body: unknown }> = [];
    const { logs, errors, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 409, data }, calls)).parseAsync([
      "node", "rig", "seat", "continue", "dev@fixture", ...(json ? ["--json"] : []),
    ]).then(() => {}));
    expect(exitCode).toBe(1);
    expect(calls).toEqual([{ path: "/api/seat/continue/dev%40fixture", body: {} }]);
    expect(data).toEqual(original);
    if (json) {
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]!)).toEqual(original);
      expect(errors).toEqual([]);
    } else {
      expect(errors.join("\n")).toContain("No verified pending startup-context delivery exists");
      expect(errors.join("\n")).toContain("unknown whether context was already delivered or was never pending");
      expect(errors.join("\n")).toContain("rig seat status 'dev@fixture'");
      expect(errors.join("\n")).not.toContain("Refresh");
    }
  });
  it.each([[200, false], [200, true], [409, false], [409, true]] as const)("preserves response and warnings (HTTP %s, json=%s)", async (status, json) => {
    const data = { ok: status === 200, message: "Configured context delivered to the existing fresh conversation.", warnings: ["Submission unverified"] };
    const calls: Array<{ path: string; body: unknown }> = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { logs, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status, data }, calls)).parseAsync([
      "node", "rig", "seat", "continue", "dev@fixture", ...(json ? ["--json"] : []),
    ]).then(() => {}));
    expect(calls).toEqual([{ path: "/api/seat/continue/dev%40fixture", body: {} }]);
    expect(exitCode).toBe(status === 200 ? undefined : 1);
    if (json) {
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]!)).toEqual(data);
      expect(warn).not.toHaveBeenCalled();
    } else {
      expect(warn).toHaveBeenCalledWith("Warning: Submission unverified");
      if (status === 200) expect(logs).toEqual([data.message]);
    }
  });
});

describe("rig seat set-permissions", () => {
  it("posts a rules file as an audited future-launch update, keeping mode separate", async () => {
    const root = mkdtempSync(join(tmpdir(), "seat-rules-")), file = join(root, "rules.json");
    const rules = { allow: ["Bash(node lane.mjs *)"], deny: ["Read(./private/**)"] };
    writeFileSync(file, JSON.stringify(rules));
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, changed: true, to: rules, effect: "Next managed launch only." } }, calls);
    try {
      const result = await captureLogs(() => makeCommand(deps).parseAsync(["node", "rig", "seat", "set-permissions", "dev-impl@seat-rig",
        "--rules", file, "--reason", "Select lane", "--operator", "human@example.test"]).then(() => {}));
      expect(result.exitCode).toBeUndefined();
      expect(calls).toEqual([{ path: "/api/seat/set-permissions/dev-impl%40seat-rig", body: { rules, reason: "Select lane", operator: "human@example.test" } }]);
      expect(result.logs.join(" ")).toContain("recorded and audited");
      calls.splice(0);
      const ambiguous = await captureLogs(() => makeCommand(deps).parseAsync(["node", "rig", "seat", "set-permissions", "dev-impl@seat-rig",
        "--rules", file, "--mode", "full_bypass", "--reason", "No mixed update"]).then(() => {}));
      expect(ambiguous.exitCode).toBe(1); expect(calls).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("posts the explicit operator with the existing mode and reason", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, changed: true, to: { mode: "floor" }, effect: "Future managed launches only." } }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-permissions", "dev-impl@seat-rig",
        "--mode", "floor", "--reason", "future launch choice", "--operator", "human@example.test"]);
    });
    expect(calls).toEqual([{ path: "/api/seat/set-permissions/dev-impl%40seat-rig",
      body: { mode: "floor", reason: "future launch choice", operator: "human@example.test" } }]);
    expect(logs.join("\n")).toContain("Permission mode: floor");
    expect(exitCode).toBeUndefined();
  });
});

describe("rig seat runtime-home and record-runtime-home", () => {
  const args = ["node", "rig", "seat", "record-runtime-home", "dev-impl@homes", "--home", "/homes/codex-b", "--expect-occupant", "gen-1",
    "--expect-original", "none", "--expect-revision", "0", "--reason", "home after recovery"];

  it("shows what a recording is made against, with the command that records against it", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat: { logicalId: "dev.impl", rigName: "homes" }, runtime: "codex",
      variable: "CODEX_HOME", home: "/homes/codex-a", source: "member", occupantGeneration: "gen-1", original: "019a-orig", revision: 2,
      record: { revision: 2, home: "/homes/codex-a", recordedAt: "2026-11-13T22:00:00Z" } } }, calls);
    const { logs } = await captureLogs(() => makeCommand(deps).parseAsync(["node", "rig", "seat", "runtime-home", "dev-impl@homes"]).then(() => {}));
    expect(calls).toEqual([{ path: "/api/seat/runtime-home/dev-impl%40homes", body: undefined }]);
    expect(logs.join("\n")).toContain("CODEX_HOME=/homes/codex-a from member");
    expect(logs.join("\n")).toContain("--expect-occupant gen-1 --expect-original 019a-orig --expect-revision 2");
  });

  it("#4546: notes when a launch_wrapper may override the configured runtime home at launch", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat: { logicalId: "dev.impl", rigName: "homes" }, runtime: "claude-code",
      variable: "CLAUDE_CONFIG_DIR", home: "/Users/op/.claude-evonomics", source: "daemon_environment",
      launchWrapper: ["/path/to/claude-profile", "--flag"], effectiveHome: "unverified",
      occupantGeneration: "gen-1", original: "019a-orig", revision: 0, record: null } }, calls);
    const { logs } = await captureLogs(() => makeCommand(deps).parseAsync(["node", "rig", "seat", "runtime-home", "dev-impl@homes"]).then(() => {}));
    expect(logs).toContain("dev.impl@homes (claude-code): CLAUDE_CONFIG_DIR=/Users/op/.claude-evonomics from daemon_environment (configured)");
    expect(logs).toContain('  Launch wrapper: ["/path/to/claude-profile","--flag"] (may override CLAUDE_CONFIG_DIR at launch; actual home unverified)');
  });

  it("sends every expectation, none as null, with an operation id it prints", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat: { logicalId: "dev.impl", rigName: "homes" }, to: "/homes/codex-b",
      revision: 1, changed: true, replayed: false, observation: { home: "present", original: "none" } } }, calls);
    const { logs } = await captureLogs(() => makeCommand(deps).parseAsync(args).then(() => {}));
    expect(calls).toEqual([{ path: "/api/seat/record-runtime-home/dev-impl%40homes", body: { home: "/homes/codex-b", expectedOccupant: "gen-1",
      expectedOriginal: null, expectedRevision: 0, operationId: expect.stringMatching(/^runtime-home-/), reason: "home after recovery", operator: undefined } }]);
    expect(logs.join("\n")).toContain(`Operation id: ${(calls[0]!.body as { operationId: string }).operationId}`);
  });

  it("treats a timeout as an unknown result and gives the same operation id to retry with", async () => {
    const post = vi.fn(async () => { throw new DaemonTimeoutError("timed out"); });
    const deps = { ...makeDeps({ status: 200, data: {} }, []), clientFactory: () => ({ post }) as never };
    const { logs, exitCode } = await captureLogs(() => makeCommand(deps).parseAsync([...args, "--operation-id", "op-retry-00001", "--json"]).then(() => {}));
    expect(JSON.parse(logs[0]!)).toMatchObject({ ok: false, code: "record_runtime_home_outcome_unknown",
      guidance: expect.stringContaining("--operation-id op-retry-00001") });
    expect(exitCode).toBe(1);
  });

  it.each([
    ["a lost connection", () => new DaemonConnectionError("fetch failed", "ECONNRESET"), "The connection to the daemon was lost"],
    ["an unreadable answer", () => new DaemonResponseError(200, ""), "The daemon's answer couldn't be read"],
  ])("treats %s as an unknown result too, with the same operation id", async (_label, error, said) => {
    const post = vi.fn(async () => { throw error(); });
    const deps = { ...makeDeps({ status: 200, data: {} }, []), clientFactory: () => ({ post }) as never };
    const { logs, exitCode } = await captureLogs(() => makeCommand(deps).parseAsync([...args, "--operation-id", "op-retry-00002", "--json"]).then(() => {}));
    expect(JSON.parse(logs[0]!)).toMatchObject({ ok: false, code: "record_runtime_home_outcome_unknown", message: expect.stringContaining(said),
      guidance: expect.stringContaining("--operation-id op-retry-00002") });
    expect(exitCode).toBe(1);
  });
});

describe("rig seat set-launch-wrapper", () => {
  const args = ["node", "rig", "seat", "set-launch-wrapper", "dev@project"];

  it.each([false, true])("surfaces daemon-returned warnings (json=%s)", async json => {
    const root = mkdtempSync(join(tmpdir(), "seat-wrapper-")), file = join(root, "wrapper.json");
    const wrapper = ["wrapper", "--flag"];
    writeFileSync(file, JSON.stringify(wrapper));
    const warning = 'The launch wrapper is saved for future launches and the running process is unchanged. With the current community preset "community-cli" (runner without launch_wrapper: true), the next launch will reject it.';
    const data = { ok: true, from: null, to: wrapper, changed: true, effect: "next_launch", warnings: [warning] };
    const calls: Array<{ path: string; body: unknown }> = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { logs, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, calls)).parseAsync([
        ...args, "--argv-file", file, "--reason", "select environment", ...(json ? ["--json"] : []),
      ]).then(() => {}));
      expect(calls).toEqual([{ path: "/api/seat/set-launch-wrapper/dev%40project", body: {
        wrapper, reason: "select environment", operator: undefined,
      } }]);
      expect(exitCode).toBeUndefined();
      if (json) {
        expect(logs).toHaveLength(1);
        expect(JSON.parse(logs[0]!)).toEqual(data);
        expect(warn).not.toHaveBeenCalled();
      } else {
        expect(warn).toHaveBeenCalledExactlyOnceWith(`Warning: ${warning}`);
        expect(logs.join("\n")).toContain("recorded and audited");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("explains when the saved wrapper is used and that arguments are stored and audited", () => {
    const command = seatCommand(makeDeps({ status: 200, data: {} }, [])).commands.find(sub => sub.name() === "set-launch-wrapper")!;
    let help = "";
    command.configureOutput({ writeOut: output => { help += output; } }).outputHelp();
    expect(help).toContain("the saved wrapper is used on the next launch, resume, restore or runtime switch");
    expect(help).toContain("Do not put credentials in the arguments: they are stored and recorded in the audit event.");
  });

  it("reads the argv file and posts the wrapper, reason and operator", async () => {
    const root = mkdtempSync(join(tmpdir(), "seat-wrapper-")), file = join(root, "wrapper.json");
    const wrapper = ["/path with spaces/wrapper", "--flag", "literal 'quotes' and $dollars"];
    writeFileSync(file, JSON.stringify(wrapper));
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, from: null, to: wrapper, changed: true, effect: "next_launch" } }, calls);
    try {
      const { logs, exitCode } = await captureLogs(() => makeCommand(deps).parseAsync([
        ...args, "--argv-file", file, "--reason", "select environment", "--operator", "operator@project",
      ]).then(() => {}));
      expect(calls).toEqual([{ path: "/api/seat/set-launch-wrapper/dev%40project", body: {
        wrapper, reason: "select environment", operator: "operator@project",
      } }]);
      expect(logs.join("\n")).toContain("recorded and audited");
      expect(logs.join("\n")).toContain("next fresh launch or rebuild handover");
      expect(logs.join("\n")).toContain("running process is untouched");
      expect(exitCode).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("requires a reason before contacting the daemon", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    await expect(makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([...args, "--clear"]))
      .rejects.toThrow(/--reason/);
    expect(calls).toEqual([]);
  });

  it.each([[], ["--clear", "--argv-file", "unused.json"]].map(selection => ({ selection })))("requires exactly one selection ($selection)", async ({ selection }) => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const { errors, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
      ...args, ...selection, "--reason", "select environment",
    ]).then(() => {}));
    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Choose exactly one");
    expect(calls).toEqual([]);
  });

  it.each(["{broken", "null", "{}", '"wrapper"', '["wrapper", 42]'])("rejects an invalid JSON array file %s", async content => {
    const root = mkdtempSync(join(tmpdir(), "seat-wrapper-")), file = join(root, "wrapper.json");
    writeFileSync(file, content);
    const calls: Array<{ path: string; body: unknown }> = [];
    try {
      const { exitCode, errors } = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
        ...args, "--argv-file", file, "--reason", "select environment",
      ]).then(() => {}));
      expect(exitCode).toBe(1);
      expect(errors.join("\n")).toContain("Cannot read a JSON array");
      expect(calls).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("reports an unreadable argv file without contacting the daemon", async () => {
    const root = mkdtempSync(join(tmpdir(), "seat-wrapper-"));
    const calls: Array<{ path: string; body: unknown }> = [];
    try {
      const { exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
        ...args, "--argv-file", join(root, "missing.json"), "--reason", "select environment",
      ]).then(() => {}));
      expect(exitCode).toBe(1);
      expect(calls).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([200, 400, 409, 500])("posts clear and preserves the JSON response (HTTP %s)", async status => {
    const data = status === 200 ? { ok: true, from: ["wrapper"], to: null, changed: true, effect: "next_launch" }
      : { ok: false, code: "launch_wrapper_refusal", message: "The wrapper was not changed" };
    const calls: Array<{ path: string; body: unknown }> = [];
    const { logs, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status, data }, calls)).parseAsync([
      ...args, "--clear", "--reason", "remove wrapper", "--json",
    ]).then(() => {}));
    expect(calls).toEqual([{ path: "/api/seat/set-launch-wrapper/dev%40project", body: {
      clear: true, reason: "remove wrapper", operator: undefined,
    } }]);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual(data);
    expect(exitCode).toBe(status === 200 ? undefined : status === 500 ? 2 : 1);
  });

  it.each([true, false])("describes a cleared or unchanged selection (changed=%s)", async changed => {
    const { logs } = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: { ok: true, to: null, changed } }, [])).parseAsync([
      ...args, "--clear", "--reason", "remove wrapper",
    ]).then(() => {}));
    expect(logs.join("\n")).toContain(changed ? "cleared and audited" : "unchanged");
  });
});

describe("rig seat set-cwd", () => {
  const args = ["node", "rig", "seat", "set-cwd", "planner@project", "--cwd", "/srv/remote/space dir/../planner", "--reason", "isolate planning"];

  it("requires cwd and reason before contacting the daemon", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: {} }, calls);
    await expect(makeCommand(deps).parseAsync(args.slice(0, 5))).rejects.toThrow(/--cwd/);
    await expect(makeCommand(deps).parseAsync(args.slice(0, 7))).rejects.toThrow(/--reason/);
    expect(calls).toEqual([]);
  });

  it("forwards the daemon-host path unchanged and describes the future-launch effect", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat: { logicalId: "planner", rigName: "project" },
      from: "/srv/shared", to: "/srv/remote/planner", changed: true, effect: "next_launch", warnings: ["Retained local guidance"] } }, calls);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { logs, exitCode } = await captureLogs(() => makeCommand(deps).parseAsync([...args, "--operator", "operator@project"]).then(() => {}));
    expect(calls).toEqual([{ path: "/api/seat/set-cwd/planner%40project", body: {
      cwd: "/srv/remote/space dir/../planner", reason: "isolate planning", operator: "operator@project",
    } }]);
    expect(logs.join("\n")).toContain("/srv/remote/planner");
    expect(logs.join("\n")).toContain("The running process keeps its current directory");
    expect(logs.join("\n")).toContain("rig seat launch planner@project --fresh --stop");
    expect(warn).toHaveBeenCalledWith("Warning: Retained local guidance");
    expect(exitCode).toBeUndefined();
  });

  it.each([200, 409, 500])("preserves the daemon response in JSON, including a refused change (HTTP %s)", async status => {
    const data = status === 200
      ? { ok: true, changed: false, to: "/srv/remote/planner", effect: "next_launch", warnings: [] }
      : { ok: false, code: status === 500 ? "cwd_check_failed" : "cwd_destination_conflict", message: "The working directory was not changed", warnings: ["Protected destination file: /srv/remote/planner/.claude/agents/reviewer.md"] };
    const calls: Array<{ path: string; body: unknown }> = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { logs, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status, data }, calls)).parseAsync([...args, "--json"]).then(() => {}));
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual(data);
    expect(warn).not.toHaveBeenCalled();
    expect(exitCode).toBe(status === 200 ? undefined : status === 500 ? 2 : 1);
  });

  it("treats a timeout as an unknown outcome and directs the caller to status", async () => {
    const post = vi.fn(async () => { throw new DaemonTimeoutError("directory change timed out"); });
    const deps = { ...makeDeps({ status: 200, data: {} }, []), clientFactory: () => ({ post }) as never };
    const { logs, exitCode } = await captureLogs(() => makeCommand(deps).parseAsync([...args, "--json"]).then(() => {}));
    // set-cwd writes no startup files now, so it uses the default request deadline.
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/seat/set-cwd/planner%40project", expect.any(Object));
    expect(JSON.parse(logs[0]!)).toMatchObject({ ok: false, code: "set_cwd_outcome_unknown", status: "unknown",
      guidance: expect.stringContaining("rig seat status planner@project") });
    expect(exitCode).toBe(1);
  });

  it("prints protected destination paths and recovery guidance for a conflict", async () => {
    const protectedPath = "/srv/remote/planner/.claude/agents/reviewer.md";
    const data = { ok: false, code: "cwd_destination_conflict", message: "Destination files conflict; cwd was not committed",
      guidance: "Use a clean destination, or inspect and move/merge the reported files before retrying.",
      warnings: [`Protected destination file: ${protectedPath}`] };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { errors, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 409, data }, [])).parseAsync(args).then(() => {}));
    expect(warn).toHaveBeenCalledWith(`Warning: Protected destination file: ${protectedPath}`);
    expect(errors.join("\n")).toContain("cwd was not committed");
    expect(errors.join("\n")).toContain("inspect and move/merge");
    expect(exitCode).toBe(1);
  });

  it("forwards --expected-node-id and --expected-cwd in the request body when given", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat: { logicalId: "planner", rigName: "project" },
      from: "/srv/shared", to: "/srv/remote/planner", changed: true, effect: "next_launch", warnings: [] } }, calls);
    const { exitCode } = await captureLogs(() => makeCommand(deps).parseAsync([
      ...args, "--expected-node-id", "01JNODE123", "--expected-cwd", "/srv/shared", "--json",
    ]).then(() => {}));
    expect(calls).toEqual([{ path: "/api/seat/set-cwd/planner%40project", body: {
      cwd: "/srv/remote/space dir/../planner",
      reason: "isolate planning",
      operator: undefined,
      expectedNodeId: "01JNODE123",
      expectedCwd: "/srv/shared",
    } }]);
    expect(exitCode).toBeUndefined();
  });

  it("omits the other expectation field when only one of --expected-node-id or --expected-cwd is passed", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const okData = { ok: true, seat: { logicalId: "planner", rigName: "project" },
      from: "/srv/shared", to: "/srv/remote/planner", changed: true, effect: "next_launch", warnings: [] };
    await captureLogs(() => makeCommand(makeDeps({ status: 200, data: okData }, calls)).parseAsync([
      ...args, "--expected-node-id", "01JNODE123", "--json",
    ]).then(() => {}));
    await captureLogs(() => makeCommand(makeDeps({ status: 200, data: okData }, calls)).parseAsync([
      ...args, "--expected-cwd", "/srv/shared", "--json",
    ]).then(() => {}));
    expect(calls[0]!.body).toEqual({
      cwd: "/srv/remote/space dir/../planner",
      reason: "isolate planning",
      operator: undefined,
      expectedNodeId: "01JNODE123",
    });
    expect(calls[1]!.body).toEqual({
      cwd: "/srv/remote/space dir/../planner",
      reason: "isolate planning",
      operator: undefined,
      expectedCwd: "/srv/shared",
    });
  });

  it("surfaces a cwd_baseline_changed conflict in JSON and plain output with exit code 1", async () => {
    const data = {
      ok: false,
      code: "cwd_baseline_changed",
      message: "The seat's node id changed since you inspected it (expected 01JOLD, currently 01JNEW); no directory was created and the cwd was not changed.",
      guidance: "Re-inspect the seat with: rig ps --nodes --full --json or rig seat status planner@project",
      expected: { nodeId: "01JOLD" },
      current: { nodeId: "01JNEW", cwd: "/srv/shared" },
    };
    const jsonOut = await captureLogs(() => makeCommand(makeDeps({ status: 409, data }, [])).parseAsync([
      ...args, "--expected-node-id", "01JOLD", "--json",
    ]).then(() => {}));
    expect(JSON.parse(jsonOut.logs[0]!)).toEqual(data);
    expect(jsonOut.exitCode).toBe(1);

    const plainOut = await captureLogs(() => makeCommand(makeDeps({ status: 409, data }, [])).parseAsync([
      ...args, "--expected-node-id", "01JOLD",
    ]).then(() => {}));
    expect(plainOut.errors.join("\n")).toContain("no directory was created");
    expect(plainOut.errors.join("\n")).toContain("rig ps --nodes --full --json");
    expect(plainOut.exitCode).toBe(1);
  });
});

describe("rig seat set-model", () => {
  it("posts model/reason/operator to /api/seat/set-model/<seat> and prints the from->to summary", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({
      status: 200,
      data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, from: "fable", to: "claude-fable-5", changed: true },
    }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev-impl@seat-rig", "--model", "claude-fable-5", "--reason", "alias migration", "--operator", "op@rig"]);
    });
    expect(calls[0]!.path).toBe("/api/seat/set-model/dev-impl%40seat-rig");
    expect(calls[0]!.body).toEqual({ model: "claude-fable-5", reason: "alias migration", operator: "op@rig" });
    expect(exitCode).toBeUndefined();
    expect(logs.join("\n")).toContain("fable -> claude-fable-5");
  });

  it("waits as long as a restart can: a set asked while a restart holds the seat is saved after it", async () => {
    const post = vi.fn(async (_path: string, _body: unknown, _opts?: { timeoutMs?: number }) => ({ status: 200,
      data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, from: null, to: "m", changed: true } }));
    const deps: StatusDeps = { lifecycleDeps: mockLifecycleDeps(),
      clientFactory: () => ({ get: vi.fn(), post }) as unknown as ReturnType<StatusDeps["clientFactory"]> };
    await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev.impl", "--model", "m", "--reason", "x"]);
    });
    expect(post.mock.calls[0]?.[2]).toEqual({ timeoutMs: 120_000 });
  });

  it("a set still waiting past that deadline reads as an unknown outcome: it may still be saved, and asking again is safe", async () => {
    const post = vi.fn(async () => { throw new DaemonTimeoutError("timed out after 120000ms"); });
    const deps = { ...makeDeps({ status: 200, data: {} }, []), clientFactory: () => ({ post }) as never };
    const { logs, exitCode } = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "set-model", "dev.impl", "--model", "m", "--reason", "x", "--json",
    ]).then(() => {}));
    expect(JSON.parse(logs[0]!)).toMatchObject({ ok: false, code: "set_model_outcome_unknown", status: "unknown",
      message: expect.stringContaining("may still be saved"), guidance: expect.stringContaining("safe") });
    expect(exitCode).toBe(1);
  });

  it("requires --reason (commander rejects before any request)", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: {} }, calls);
    await expect(
      makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev-impl@seat-rig", "--model", "m"]),
    ).rejects.toThrow(/--reason/);
    expect(calls).toHaveLength(0);
  });

  it("requires exactly one of --model or --clear, before any request", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: {} }, calls);
    for (const extra of [[], ["--model", "claude-fable-5", "--clear"]]) {
      const { errors, exitCode } = await captureLogs(async () => {
        await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev.impl", "--reason", "x", ...extra]);
      });
      expect(exitCode).toBe(1);
      expect(errors.join("\n")).toContain("Pass exactly one of --model <id> or --clear.");
    }
    expect(calls).toHaveLength(0);
  });

  it("--clear posts clear, says the saved model is gone and that nothing was restarted", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const effect = "Cleared: the seat has no saved model now. The running process is unchanged; nothing was restarted.";
    const deps = makeDeps({
      status: 200,
      data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, from: "claude-fable-5", to: null, changed: true, effect },
    }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev.impl", "--clear", "--reason", "follow the spec"]);
    });
    expect(calls[0]).toEqual({ path: "/api/seat/set-model/dev.impl", body: { clear: true, reason: "follow the spec" } });
    expect(exitCode).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain("Model for dev.impl@seat-rig: claude-fable-5 -> none (cleared) (audited).");
    expect(out).toContain(effect);
    expect(out).not.toContain("composes the new model");
  });

  it("--clear on a seat with no saved model says the clear is recorded, so a restore doesn't bring back a snapshot's model", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const effect = "Cleared: the seat has no saved model now. The running process is unchanged; nothing was restarted.";
    const deps = makeDeps({ status: 200, data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, from: null, to: null, changed: false, recorded: true, effect } }, calls);
    const { logs } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev.impl", "--clear", "--reason", "x"]);
    });
    const out = logs.join("\n");
    expect(out).toContain("Model for dev.impl@seat-rig: none saved already — the clear is recorded (audited), so a restore doesn't bring back an older snapshot's model.");
    expect(out).toContain(effect);
    expect(out).not.toContain("no change recorded");
  });

  it("--clear against a daemon that records nothing for an empty seat still reports the no-op", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, from: null, to: null, changed: false } }, calls);
    const { logs } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev.impl", "--clear", "--reason", "x"]);
    });
    expect(logs.join("\n")).toContain("Model for dev.impl@seat-rig: none saved already — no change recorded.");
  });

  it("saves the word default as a model name, posting it as --model", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, from: "fable", to: "default", changed: true } }, calls);
    await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev.impl", "--model", "default", "--reason", "x"]);
    });
    expect(calls[0]!.body).toEqual({ model: "default", reason: "x" });
  });

  it("prints the daemon's refusal (message + guidance) and exits 1 on 4xx", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({
      status: 409,
      data: { ok: false, code: "seat_ambiguous", message: 'Seat "dev.impl" matched multiple nodes', guidance: "List seats with: rig ps --nodes", matches: [{ rig_name: "a", logical_id: "dev.impl", current_occupant: null }] },
    }, calls);
    const { errors, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev.impl", "--model", "m", "--reason", "x"]);
    });
    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toContain("matched multiple nodes");
    expect(errors.join("\n")).toContain("rig ps --nodes");
  });
});

describe("rig seat set-statusline-throttle (#3416 item 3)", () => {
  const seat = { logicalId: "dev.impl", rigName: "seat-rig" };

  it("posts the seconds and reason to /api/seat/set-statusline-throttle/<seat> and prints the saved throttle", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat, from: null, to: 30, changed: true,
      effect: "Saved: the seat's status line runs the context collector at most once every 30 s from its next launch, resume or restore." } }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-statusline-throttle", "dev-impl@seat-rig", "--seconds", "30", "--reason", "many seats"]);
    });
    expect(calls[0]!.path).toBe("/api/seat/set-statusline-throttle/dev-impl%40seat-rig");
    expect(calls[0]!.body).toEqual({ seconds: 30, reason: "many seats" });
    expect(exitCode).toBeUndefined();
    expect(logs.join("\n")).toContain("Status line throttle for dev.impl@seat-rig: at most once every 30 s.");
  });

  it("--clear posts clear; a value that isn't whole digits goes to the daemon as invalid; one of the two is required", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat, from: 30, to: null, changed: true, effect: "Cleared." } }, calls);
    const { logs } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-statusline-throttle", "dev.impl", "--clear", "--reason", "back"]);
    });
    expect(calls[0]!.body).toEqual({ clear: true, reason: "back" });
    expect(logs.join("\n")).toContain("no throttle");
    await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-statusline-throttle", "dev.impl", "--seconds", "3e1", "--reason", "x"]);
    });
    expect(calls[1]!.body).toEqual({ seconds: Number.NaN, reason: "x" }); // sent as JSON null, which the daemon refuses
    const neither = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-statusline-throttle", "dev.impl", "--reason", "x"]);
    });
    expect(neither.exitCode).toBe(1);
    expect(calls).toHaveLength(2);
  });
});

describe("rig seat set-env (#4273)", () => {
  const seat = { logicalId: "dev.impl", rigName: "seat-rig" };

  it("posts the assignments and unsets to /api/seat/set-env/<seat> and prints the seat's env and what its next launch gets", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat, changed: true,
      from: { SHARED: "seat", WINDOW: "100000" }, saved: { WINDOW: "180000", URL: "http://x/?a=b", NOTE: "first\nsecond" }, rig: { SHARED: "rig" },
      nextLaunch: { SHARED: "rig", WINDOW: "180000", URL: "http://x/?a=b", NOTE: "first\nsecond" }, rigDefaults: ["SHARED"], running: "yes",
      effect: "Saved for the seat's next managed launch, restore or handover. The running process hasn't received it; nothing was restarted." } }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-env", "dev-impl@seat-rig", "WINDOW=180000", "URL=http://x/?a=b",
        "--unset", "SHARED", "--reason", "longer window"]);
    });
    expect(calls[0]!.path).toBe("/api/seat/set-env/dev-impl%40seat-rig");
    expect(calls[0]!.body).toEqual({ set: ["WINDOW=180000", "URL=http://x/?a=b"], unset: ["SHARED"], reason: "longer window" });
    expect(exitCode).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain("Launch environment for dev.impl@seat-rig saved.");
    expect(out).toContain("This seat's own env:\n  WINDOW=\"180000\"\n  URL=\"http://x/?a=b\"\n  NOTE=\"first\\nsecond\"");
    expect(out).toContain("Saved launch settings (including rig defaults and any selected account home; runtimes may override values):\n  SHARED=\"rig\"");
    expect(out).not.toContain("first\nsecond");
    expect(out).toContain("From the rig's env: now: SHARED");
    expect(out).toContain("hasn't received it");
  });

  it("needs something to change, and a daemon refusal exits non-zero", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const nothing = await captureLogs(async () => {
      await makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync(["node", "rig", "seat", "set-env", "dev.impl", "--reason", "x"]);
    });
    expect(nothing.exitCode).toBe(1);
    expect(calls).toHaveLength(0);
    const refused = await captureLogs(async () => {
      await makeCommand(makeDeps({ status: 400, data: { ok: false, code: "invalid_env", message: "CODEX_HOME is the seat's runtime home" } }, calls))
        .parseAsync(["node", "rig", "seat", "set-env", "dev.impl", "CODEX_HOME=/x", "--reason", "x"]);
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.errors.join("\n")).toContain("runtime home");
  });

  it("posts expectations to the distinct /set-env-cas route with expect and expectAbsent", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat, changed: true,
      from: { RESOURCE_DIGEST: "B" }, saved: { RESOURCE_DIGEST: "A" }, nextLaunch: { RESOURCE_DIGEST: "A" }, running: "yes", effect: "Saved." } }, calls);
    const { exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-env", "dev-impl@seat-rig", "RESOURCE_DIGEST=A",
        "--expect", "RESOURCE_DIGEST=B", "--expect-absent", "NEW_KEY", "--reason", "rollback"]);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/api/seat/set-env-cas/dev-impl%40seat-rig");
    expect(calls[0]!.body).toEqual({
      set: ["RESOURCE_DIGEST=A"], unset: [], reason: "rollback",
      expect: ["RESOURCE_DIGEST=B"], expectAbsent: ["NEW_KEY"],
    });
    expect(exitCode).toBeUndefined();
  });

  it("on a 404 from the CAS route reports an old daemon and never falls back to the unconditional route", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 404, data: {} }, calls);
    const { logs, errors, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-env", "dev.impl", "A=1",
        "--expect", "A=2", "--reason", "x"]);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/api/seat/set-env-cas/dev.impl");
    expect(exitCode).toBe(1);
    const out = [...logs, ...errors].join("\n");
    expect(out).toMatch(/does not support compare-and-set|set-env-cas/);
    expect(out).toContain("Nothing was saved");
  });

  it("does not misclassify a current daemon's business 404 (seat_not_found) as a missing CAS route", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 404, data: { ok: false, code: "seat_not_found", message: 'Seat "nope" not found.' } }, calls);
    const { logs, errors, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-env", "nope", "A=1",
        "--expect", "A=2", "--reason", "x"]);
    });
    expect(calls).toHaveLength(1);
    expect(exitCode).toBe(1);
    const out = [...logs, ...errors].join("\n");
    expect(out).toContain("Seat \"nope\" not found.");
    expect(out).not.toContain("env_cas_unsupported");
    expect(out).not.toMatch(/does not support compare-and-set/);
  });

  it("treats a non-JSON 404 thrown by the client as the missing-route signal", async () => {
    const deps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps(),
      clientFactory: () => ({
        post: vi.fn(async () => { throw new DaemonResponseError(404, "404 Not Found"); }),
      }) as unknown as ReturnType<StatusDeps["clientFactory"]>,
    };
    const { errors, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-env", "dev.impl", "A=1",
        "--expect", "A=2", "--reason", "x"]);
    });
    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/does not support compare-and-set/);
  });

  it("does not claim a missing route when a 404 has an empty/unreadable body; the error propagates generically", async () => {
    const deps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps(),
      clientFactory: () => ({
        post: vi.fn(async () => { throw new DaemonResponseError(404, ""); }),
      }) as unknown as ReturnType<StatusDeps["clientFactory"]>,
    };
    await expect(
      makeCommand(deps).parseAsync(["node", "rig", "seat", "set-env", "dev.impl", "A=1",
        "--expect", "A=2", "--reason", "x"]),
    ).rejects.toBeInstanceOf(DaemonResponseError);
  });

  it("prints a conflict and exits non-zero without retrying when the CAS expectation mismatches", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 409, data: { ok: false, code: "env_expectation_conflict",
      conflictingKeys: ["RESOURCE_DIGEST"], message: "Compare-and-set refused: ... keys RESOURCE_DIGEST ... Nothing was saved." } }, calls);
    const { errors, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-env", "dev.impl", "RESOURCE_DIGEST=A",
        "--expect", "RESOURCE_DIGEST=B", "--reason", "rollback"]);
    });
    expect(calls).toHaveLength(1);
    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toContain("RESOURCE_DIGEST");
  });
});

describe("rig seat set-effort", () => {
  const seat = { logicalId: "dev.impl", rigName: "seat-rig" };

  it("posts effort/reason to /api/seat/set-effort/<seat> and keeps saved, emitted and observed apart", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true, seat, runtime: "claude-code", requested: "high", changed: true, running: "yes", emitted: "not_yet", observed: "not_observed",
        saved: { choice: "high", authored: "medium", effective: "high", source: "seat_choice" },
        effect: "Saved for the seat's next managed continuation. The running process is unchanged; nothing was restarted.",
      },
    }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-effort", "dev-impl@seat-rig", "--effort", "high", "--reason", "long refactor"]);
    });
    expect(calls[0]!.path).toBe("/api/seat/set-effort/dev-impl%40seat-rig");
    expect(calls[0]!.body).toEqual({ effort: "high", reason: "long refactor" });
    expect(exitCode).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain("Effort for dev.impl@seat-rig: high (this seat's choice).");
    expect(out).toContain("next managed continuation");
    expect(out).toContain("Seat running now. Emitted at launch: not yet. Native effort: not observed.");
  });

  it("--clear posts clear and names what the seat falls back to", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true, seat, runtime: "codex", requested: null, changed: true, running: "unknown", runningDetail: "probe failed", emitted: "not_yet", observed: "not_observed",
        saved: { choice: null, authored: null, effective: null, source: "runtime_default" },
        effect: "Cleared: the next managed continuation uses no effort flag (the runtime's own default). The running process is unchanged; nothing was restarted.",
      },
    }, calls);
    const { logs } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-effort", "dev.impl", "--clear", "--reason", "back"]);
    });
    expect(calls[0]!.body).toEqual({ clear: true, reason: "back" });
    expect(logs.join("\n")).toContain("no effort flag (runtime default)");
    expect(logs.join("\n")).toContain("running state unknown (probe failed)");
  });

  it("requires exactly one of --effort or --clear, before any request", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: {} }, calls);
    for (const extra of [[], ["--effort", "high", "--clear"]]) {
      const { errors, exitCode } = await captureLogs(async () => {
        await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-effort", "dev.impl", "--reason", "x", ...extra]);
      });
      expect(exitCode).toBe(1);
      expect(errors.join("\n")).toContain("exactly one of --effort <level> or --clear");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("rig seat effort", () => {
  const seat = { logicalId: "dev.impl", rigName: "seat-rig" };

  it("reads /api/seat/effort/<seat> and prints the four values apart, with NOT VERIFIED where native can't be seen", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true, seat, runtime: "codex",
        requested: { value: "high", at: "2026-10-13 05:50:00", reason: "long refactor", operator: null },
        saved: { choice: "high", authored: "medium", effective: "high", source: "seat_choice" },
        emitted: { state: "observed", value: "medium", pid: 200, startedAt: null, matchesSaved: false },
        observed: { state: "not_verified", detail: "The session has recorded no turn with an effort since this process started." },
        precedence: { decided: false, detail: "Precedence is the founder's open decision." },
        summary: "Saved: high (seat choice). Launch sent: medium.",
      },
    }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "effort", "dev-impl@seat-rig"]);
    });
    expect(calls[0]!.path).toBe("/api/seat/effort/dev-impl%40seat-rig");
    expect(exitCode).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain('Requested: high at 2026-10-13 05:50:00 ("long refactor")');
    expect(out).toContain("Saved:     high (this seat's choice)");
    expect(out).toContain("Launch:    medium (process 200)");
    expect(out).toContain("Native:    NOT VERIFIED: The session has recorded no turn");
    expect(out).toContain("Note: Precedence is the founder's open decision.");
  });

  it("prints a refusal and exits non-zero", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 409, data: { ok: false, code: "effort_unsupported_runtime", message: "Seat runs pi." } }, calls);
    const { exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "effort", "dev.pi"]);
    });
    expect(exitCode).toBe(1);
  });
});

describe("rig seat stop", () => {
  it("posts reason to /api/seat/stop/<seat> and prints the stopped summary", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({
      status: 200,
      data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, sessionName: "dev-impl@seat-rig", sessionId: "S1" },
    }, calls);
    const { logs } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "stop", "dev-impl@seat-rig", "--reason", "wave boundary"]);
    });
    expect(calls[0]!.path).toBe("/api/seat/stop/dev-impl%40seat-rig");
    expect(calls[0]!.body).toEqual({ reason: "wave boundary", operator: undefined });
    expect(logs.join("\n")).toContain("Stopped dev-impl@seat-rig");
    expect(logs.join("\n")).toContain("siblings untouched");
  });

  it("--json passes the refusal through verbatim and exits 1", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const refusal = { ok: false, code: "session_not_live", message: "not alive", guidance: "rig seat clean" };
    const deps = makeDeps({ status: 409, data: refusal }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "stop", "dev-impl@seat-rig", "--reason", "x", "--json"]);
    });
    expect(exitCode).toBe(1);
    expect(JSON.parse(logs.join(""))).toEqual(refusal);
  });

  it("--json with the daemon stopped prints the guard's JSON on stdout and sends nothing", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data: { ok: true } }, calls);
    deps.lifecycleDeps.exists = vi.fn(() => false);
    deps.lifecycleDeps.readFile = vi.fn(() => null);
    deps.lifecycleDeps.fetch = vi.fn(async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); });
    const { logs, errors, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "stop", "dev-impl@seat-rig", "--reason", "x", "--json"]);
    });
    expect(JSON.parse(logs.join(""))).toMatchObject({ ok: false, error: { code: "daemon_not_running" } });
    expect(errors).toEqual([]);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe("rig seat clean", () => {
  it("posts reason to /api/seat/clean/<seat> and prints the actions summary", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({
      status: 200,
      data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, actions: { sessionsExited: ["dev-impl@seat-rig"], bindingCleared: true } },
    }, calls);
    const { logs } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "clean", "dev-impl@seat-rig", "--reason", "clean exit observed"]);
    });
    expect(calls[0]!.path).toBe("/api/seat/clean/dev-impl%40seat-rig");
    expect(logs.join("\n")).toContain("Sessions marked exited: dev-impl@seat-rig");
    expect(logs.join("\n")).toContain("binding cleared: yes");
    expect(logs.join("\n")).toContain("launchable again");
  });
});

describe("fresh launch preview", () => {
  it.each([true, false, null].flatMap(launchable => [false, true].map(json => ({ launchable, json }))))("renders a read-only plan and its exit status: %j", async ({ launchable, json }) => {
    const data = { ok: true, planOnly: true, complete: launchable !== null, launchable,
      sessionName: "dev@fixture", currentOccupant: launchable === null ? "unknown" : "present",
      startup: { projectionCount: 2, fileCount: 1, actionCount: 0 },
      stopRequired: launchable === null ? null : true, wouldStop: launchable === null ? null : launchable,
      blockers: launchable === false ? [{ code: "session_live", message: "Needs --stop" }] : [], warnings: [],
      siblings: [{ logicalId: "qa", effect: "unchanged" }] };
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 200, data }, calls);
    const output = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--plan", ...(json ? ["--json"] : []),
    ]).then(() => undefined));
    expect(calls).toEqual([{ path: "/api/seat/launch-plan/dev%40fixture", body: { fresh: true, reason: undefined, stop: false, operator: undefined } }]);
    expect(output.exitCode).toBeUndefined();
    if (json) expect(JSON.parse(output.logs.join("\n"))).toEqual(data);
    else {
      expect(output.logs.join("\n")).toContain("no changes made");
      expect(output.logs.join("\n")).toContain("launchable:");
      expect(output.logs.join("\n")).toContain("2 projections, 1 files, 0 actions");
      expect(output.logs.join("\n")).toContain("Sibling qa: unchanged");
      expect(output.logs.join("\n")).not.toContain("Fresh occupant ready");
    }
    expect(deps.lifecycleDeps.writeFile).not.toHaveBeenCalled();
    expect(deps.lifecycleDeps.spawn).not.toHaveBeenCalled();
  });

  it("OPR.0.7.0.9: the printed plan shows the seat's launch additions, as the seat view does", async () => {
    const launchAdditions = { agent: "openrig:reviewer", agentPromptReplacesDefault: true, appendSystemPromptFile: "/s/additions/system-prompt.md",
      pluginDirs: ["/s/additions/plugins/review"], pluginChannels: ["plugin:example-channel@example"], missing: ["/s/gone"], refused: ["/s/linked is not inside this seat's storage"] };
    const data = { ok: true, planOnly: true, complete: true, launchable: true, sessionName: "dev@fixture", currentOccupant: "absent",
      startup: { projectionCount: 0, fileCount: 0, actionCount: 0 }, stopRequired: false, wouldStop: false, blockers: [], warnings: [], siblings: [],
      launchAdditions };
    const deps = makeDeps({ status: 200, data }, []);
    const output = await captureLogs(() => makeCommand(deps).parseAsync(["node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--plan"]).then(() => undefined));
    const text = output.logs.join("\n");
    expect(text).toContain("agent       openrig:reviewer (--agent; its prompt replaces Claude's default system prompt)");
    expect(text).toContain("prompt      /s/additions/system-prompt.md (--append-system-prompt-file)");
    expect(text).toContain("plugin dir  /s/additions/plugins/review (CLAUDE_CODE_PLUGIN_DIRS)");
    expect(text).toContain("channel     plugin:example-channel@example (--channels)");
    expect(text).toContain("missing     /s/gone: not passed to the launch");
    expect(text).toContain("refused     /s/linked is not inside this seat's storage: not passed to the launch");
  });

  it("fails closed on an older daemon without ever posting to the launch endpoint", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = makeDeps({ status: 404, data: { error: "Not Found" } }, calls);
    const output = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--plan", "--stop", "--reason", "optional preview reason", "--json",
    ]).then(() => undefined));
    expect(output.exitCode).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/api/seat/launch-plan/dev%40fixture");
  });

  it("requires a reason for execution before contacting the daemon", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--json",
    ]).then(() => undefined));
    expect(output.exitCode).toBe(1);
    expect(JSON.parse(output.logs.join("\n"))).toMatchObject({ code: "missing_reason" });
    expect(calls).toEqual([]);
  });
});

describe("OPR.0.7.0.5 rig seat restart --keep-conversation", () => {
  const report = (outcome?: string) => ({
    ok: true, planOnly: outcome === undefined, ...(outcome ? { outcome } : {}), message: "Done.",
    seat: { logicalId: "dev.codex", rigName: "r" }, sessionName: "dev-codex@r", pane: "%1", paneShape: "shell_backed",
    conversationId: "tok", conversationProof: "argv", activity: { state: "working", detail: "Mid-turn." },
    childProcesses: [{ pid: 9, name: "node" }], codexHome: "/h/.codex",
    account: { credentialStore: { detail: "File-backed." }, authFile: { detail: "Stat only." }, startupGate: null },
    peers: [{ logicalId: "dev.peer", effect: "Not restarted; account unverified." }], warnings: [],
  });

  it("--verify's own help line says it goes with --keep-conversation", () => {
    const restart = makeCommand(makeDeps({ status: 200, data: {} }, [])).commands.find((c) => c.name() === "seat")!
      .commands.find((c) => c.name() === "restart")!;
    expect(restart.options.find((option) => option.long === "--verify")?.description).toContain("--keep-conversation");
    // What `rig seat restart --help` prints, with its line wrapping undone.
    expect(restart.helpInformation().replace(/\s+/g, " ")).toContain("--verify With --keep-conversation: re-read the last restart's evidence, restarting nothing (Codex: after a real tool-using turn, check whether the restarted seat can be reported as moved)");
    // #3766: the help covers a Claude Code seat's restart too.
    const help = restart.helpInformation().replace(/\s+/g, " ");
    expect(help).toContain("Restart one Codex or Claude Code seat in place");
    expect(help).toContain("--restart-anyway Claude seats: restart even when the plan finds nothing to change");
    // The restart history applies to both runtimes, so it's stated once for both, not under Codex alone.
    let after = "";
    restart.configureOutput({ writeOut: output => { after += output; } }).outputHelp();
    const both = after.replace(/\s+/g, " ");
    expect(both).toContain("Claude Code and Codex seats alike: a restart is refused with restart_in_progress");
    expect(both).toContain("or when another restart ran while this request waited");
    expect(both).toContain("is shown as staleRestart; it does not block a new restart.");
    expect(both).toContain("lastRestart is the last restart that recorded a result, so it can be older than a staleRestart.");
    expect(both).toContain("--plan can also refuse before it shows either, for example with resume_binding_unverified");
    expect(both.indexOf("staleRestart")).toBeLessThan(both.indexOf("Codex seats: restarts so the seat"));
  });

  it("prints the --no-daemon launch evidence and a named startup gate's kind", async () => {
    const data = { ...report("incomplete"), codexNoDaemonFlag: { present: true, detail: "Launch evidence: the running Codex was started with --no-daemon. This doesn't show whether an app-server process, its login or any lock is involved." },
      account: { credentialStore: { detail: "File-backed." }, authFile: { detail: "Stat only." }, startupGate: "Codex is waiting for hook trust approval.", startupGateKind: "hook_trust_gate" },
      remainingStep: "Codex is waiting for a hook review decision in the pane (dev-codex@r, pane %1). That decision is for the person or an authorised operator; once it's made, run the recovery command." };
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, [])).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x"]).then(() => undefined));
    const text = output.logs.join("\n");
    expect(text).toContain("Launch evidence: the running Codex was started with --no-daemon.");
    expect(text).not.toContain("Process mode");
    expect(text).not.toContain("Billing route");
    expect(text).toContain("Codex startup gate (hook_trust_gate): Codex is waiting for hook trust approval.");
    expect(text).toContain("Remaining step: Codex is waiting for a hook review decision");
  });

  it("#3253: says, by the restart's outcome, that it went on without the seat's process limit, or that whether it runs under it is unknown", async () => {
    const restart = async (data: Record<string, unknown>) => (await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, [])).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x"]).then(() => undefined))).logs.join("\n");
    const notApplied = { state: "not_applied", kind: "setup", requested: { tasksMax: 256 }, retryable: false,
      reason: "a restart in place respawns a bare pane without the seat's environment" };
    expect(await restart({ ...report("restarted_account_unverified"), processLimits: notApplied })).toContain(
      "Process limits: tasks_max 256: requested, not applied; the restart went on without it (setup: a restart in place respawns a bare pane " +
      "without the seat's environment). The request stays stored, and a fresh launch applies it.");
    expect(await restart({ ...report("not_started"), processLimits: notApplied }))
      .toContain("nothing was restarted, so the seat keeps the process it had; a restart would go on without it (setup:");
    expect(await restart({ ...report("incomplete"), processLimits: { ...notApplied, kind: "unverified", retryable: true, ageSeconds: 12 } }))
      .toContain("the restart did not finish; what it started runs without it (unverified: a restart in place respawns a bare pane without " +
        "the seat's environment, observed 12s ago; this may be temporary)");
    expect(await restart({ ...report("restarted_account_unverified"), processLimits: { state: "unknown", kind: "unverified", retryable: true,
      requested: { tasksMax: 256 }, reason: "the scope start was not confirmed" } })).toContain(
      "Process limits: tasks_max 256: unknown (unverified: the scope start was not confirmed; this may be temporary); whether the restarted " +
      "seat runs under the limit can't be told, and nothing was run a second time.");
    expect(await restart(report("restarted_account_unverified"))).not.toContain("Process limits");
    expect(await restart({ ...report("restarted_account_unverified"), processLimits: { ...notApplied, requested: { memoryMax: 1073741824 } } }))
      .toContain("Process limits: memory_max 1G: requested, not applied; the restart went on without it (setup:");
  });

  it("requires a reason before contacting the daemon, and refuses --plan with --verify", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const missing = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--json"]).then(() => undefined));
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.logs.join("\n"))).toMatchObject({ code: "missing_reason" });
    const both = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--plan", "--verify"]).then(() => undefined));
    expect(both.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it("plan posts to restart-plan and prints activity, children and peers", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: report() }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--plan"]).then(() => undefined));
    expect(calls).toEqual([{ path: "/api/seat/restart-plan/dev%40r", body: {} }]);
    expect(output.exitCode).toBeUndefined();
    const text = output.logs.join("\n");
    expect(text).toContain("Activity: working. Mid-turn.");
    expect(text).toContain("Child processes (stopped with Codex): node 9.");
    expect(text).toContain("Peer dev.peer: Not restarted; account unverified.");
  });

  it.each([
    ["restarted_account_unverified", false, undefined], ["incomplete", false, 1], ["not_started", true, 1], ["native_unknown", true, 1],
  ] as const)("restart %s (json=%s) exits %s", async (outcome, json, exitCode) => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: report(outcome) }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "new account", "--operator", "op@r",
      ...(json ? ["--json"] : [])]).then(() => undefined));
    expect(calls).toEqual([{ path: "/api/seat/restart/dev%40r", body: { reason: "new account", operator: "op@r" } }]);
    expect(output.exitCode).toBe(exitCode);
    if (json) expect(JSON.parse(output.logs.join("\n"))).toMatchObject({ outcome });
    else expect(output.logs[0]).toContain(`${outcome}: dev.codex@r`);
  });

  it("prints a stale restart and the last recorded result", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const data = { ...report(), staleRestart: { startedAt: "2026-10-12T20:59:59.000Z", detail: "Started before this daemon did." },
      lastRestart: { outcome: "native_unknown", finishedAt: "2026-10-12T21:00:00.000Z" } };
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--plan"]).then(() => undefined));
    expect(output.logs.join("\n")).toContain("Stale restart from 2026-10-12T20:59:59.000Z: Started before this daemon did.");
    expect(output.logs.join("\n")).toContain("Last restart: native_unknown at 2026-10-12T21:00:00.000Z.");
  });

  it("prints the pane and process state observed after a failed stop", async () => {
    const data = { ...report(), outcome: "incomplete", observedAfterStop: { pane: "gone", process: "exited", detail: "pane gone, original Codex exited" } };
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, [])).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x"]).then(() => undefined));
    expect(output.logs.join("\n")).toContain("Observed after the stop: pane gone, original Codex exited.");
  });

  it("a timed-out restart says the outcome is unknown and how --plan reports it", async () => {
    const { DaemonTimeoutError } = await import("../src/client.js");
    const deps = makeDeps({ status: 200, data: {} }, []);
    deps.clientFactory = () => ({ post: vi.fn(async () => { throw new DaemonTimeoutError("slow"); }) }) as never;
    const output = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x", "--json"]).then(() => undefined));
    expect(output.exitCode).toBe(1);
    expect(JSON.parse(output.logs.join("\n"))).toMatchObject({ code: "restart_outcome_unknown",
      guidance: expect.stringContaining("refuses with restart_in_progress while it is still running, then shows its result as lastRestart") });
  });

  it("verify posts the expected account and prints the outcome", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const data = { ok: true, outcome: "moved", message: "Moved.", toolTurn: { state: "observed", completed: 1, errors: 0 }, accountEvidence: { detail: "Matched." } };
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--verify", "--expect-account", "me@example.com"]).then(() => undefined));
    expect(calls).toEqual([{ path: "/api/seat/restart-verify/dev%40r", body: { expectAccount: "me@example.com" } }]);
    expect(output.logs.join("\n")).toContain("moved: Moved.");
    expect(output.exitCode).toBeUndefined();
  });

  it("verify exits 1 unless the outcome is moved, with and without --json", async () => {
    const data = { ok: true, outcome: "restarted_account_unverified", message: "Account unverified.", toolTurn: { state: "observed", completed: 1, errors: 0 }, accountEvidence: { detail: "Not matched." } };
    for (const json of [[], ["--json"]]) {
      const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, [])).parseAsync([
        "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--verify", "--expect-account", "me@example.com", ...json]).then(() => undefined));
      expect(output.exitCode).toBe(1);
    }
  });
});


describe("#3766 rig seat restart --keep-conversation, Claude seats", () => {
  const plan = (over: Record<string, unknown> = {}) => ({
    ok: true, runtime: "claude-code", planOnly: false, message: "The plan a restart would run.", fingerprint: "f1",
    seat: { logicalId: "dev.claude", rigName: "r" }, sessionName: "dev-claude@r", pane: "%1", paneShape: "shell_backed",
    conversation: { requested: "tok", proof: "argv", detail: "Named on its command line." },
    process: { pid: 200, startedAt: "Mon Oct 12 21:00:00 2026", executable: "/usr/local/bin/claude" },
    launcher: { launcher: "/usr/local/bin/claude", retained: false, target: "/usr/local/bin/claude", detail: "reconstructed" },
    versions: { runningBefore: { value: null, detail: "Not recorded." }, target: { executable: "/usr/local/bin/claude", value: "2.1.300", detail: "Read now." } },
    launch: { cwd: "/work", configDir: { value: null, detail: "Default." }, auth: { reference: "team-sub", kind: "subscription_token", detail: "By name." },
      model: "opus", effort: null, permissionMode: "auto", options: ["--settings", "--model"], notCarried: ["--future"], wrapper: null },
    settings: [{ name: "hook_bridge", result: "kept", detail: "No hook bridge, before or after." }],
    savedNotApplied: [], change: { applies: true, reasons: [], unknown: ["the installation's launcher (reconstructed)"] },
    activity: { state: "idle", detail: "Idle at the prompt." }, childProcesses: [], oldProcess: { pid: 200, startedAt: null },
    couldNotSee: [], notVerified: ["Whether Claude saved the conversation."], warnings: [], ...over,
  });
  /** The daemon's answers, in order, to each POST. */
  function sequenced(answers: Array<{ status: number; data: unknown } | Error>, calls: Array<{ path: string; body: unknown }>): StatusDeps {
    const deps = makeDeps({ status: 200, data: {} }, calls);
    deps.clientFactory = () => ({
      post: vi.fn(async (path: string, body: unknown) => {
        calls.push({ path, body });
        const next = answers.shift();
        if (!next) throw new Error("an unexpected extra POST");
        if (next instanceof Error) throw next;
        return next;
      }),
    }) as never;
    return deps;
  }

  it("shows the plan, then sends the run with that plan's fingerprint, once", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = sequenced([{ status: 400, data: { ok: false, code: "plan_required", message: "m", plan: plan() } },
      { status: 200, data: plan({ outcome: "restarted", message: "Restarted in place.", stop: { path: "forced", detail: "Claude didn't exit within 10.0 s of TERM; pid 201 was killed." } }) }], calls);
    const output = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "new claude"]).then(() => undefined));
    expect(calls).toEqual([
      { path: "/api/seat/restart/dev%40r", body: { reason: "new claude", operator: undefined } },
      { path: "/api/seat/restart/dev%40r", body: { reason: "new claude", operator: undefined, fingerprint: "f1" } },
    ]);
    const text = output.logs.join("\n");
    expect(text).toContain("plan: dev.claude@r (dev-claude@r, pane %1, shell_backed).");
    expect(text).toContain("Options sent: --settings --model.");
    expect(text).toContain("Not carried: --future.");
    expect(text).toContain("  - unknown: the installation's launcher (reconstructed)");
    expect(text).toContain("restarted: dev.claude@r");
    expect(text).toContain("Stop: forced. Claude didn't exit within 10.0 s of TERM; pid 201 was killed.");
    expect(output.exitCode).toBeUndefined();
  });

  it("a lost reply to the run is reported as unknown, and is never sent a second time", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const deps = sequenced([{ status: 400, data: { ok: false, code: "plan_required", message: "m", plan: plan() } }, new DaemonTimeoutError("slow")], calls);
    const output = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x", "--json"]).then(() => undefined));
    expect(calls).toHaveLength(2);
    expect(output.exitCode).toBe(1);
    expect(JSON.parse(output.logs.join("\n"))).toMatchObject({ code: "restart_outcome_unknown" });
  });

  it("--restart-anyway goes with the fingerprint; nothing_to_change exits 0; plan_changed exits 1 without a third POST", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const required = { status: 400, data: { ok: false, code: "plan_required", message: "m", plan: plan() } };
    await captureLogs(() => makeCommand(sequenced([required, { status: 200, data: plan({ outcome: "restarted" }) }], calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x", "--restart-anyway"]).then(() => undefined));
    expect(calls[1]!.body).toMatchObject({ fingerprint: "f1", restartAnyway: true });
    const none = await captureLogs(() => makeCommand(sequenced([{ ...required }, { status: 200, data: plan({ outcome: "nothing_to_change",
      change: { applies: false, reasons: [], unknown: [] } }) }], [])).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x"]).then(() => undefined));
    expect(none.exitCode).toBeUndefined();
    expect(none.logs.join("\n")).toContain("Nothing to change.");
    const changedCalls: Array<{ path: string; body: unknown }> = [];
    const changed = await captureLogs(() => makeCommand(sequenced([{ ...required },
      { status: 409, data: { ok: false, code: "plan_changed", message: "The seat changed since its plan was shown.", plan: plan({ fingerprint: "f2" }) } }], changedCalls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x", "--json"]).then(() => undefined));
    expect(changedCalls).toHaveLength(2);
    expect(changed.exitCode).toBe(1);
  });

  it("--plan posts to restart-plan once and prints the plan", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const output = await captureLogs(() => makeCommand(sequenced([{ status: 200, data: plan() }], calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--plan"]).then(() => undefined));
    expect(calls).toEqual([{ path: "/api/seat/restart-plan/dev%40r", body: {} }]);
    expect(output.logs.join("\n")).toContain("Target version: 2.1.300. Read now.");
  });

  it("prints the model the restart carries and why on its own line, not as kept, and names a saved model not applied once", async () => {
    const base = plan().launch as Record<string, unknown>;
    const saved = "Carries the saved model sonnet (the running launch had no --model).";
    const carried = await captureLogs(() => makeCommand(sequenced([{ status: 200, data: plan({ launch: { ...base, model: "sonnet", modelSource: "saved", modelNote: saved } }) }], []))
      .parseAsync(["node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--plan"]).then(() => undefined));
    const text = carried.logs.join("\n");
    expect(text).toContain("Kept: cwd /work; effort (no flag); permissions auto.");
    expect(text).toContain(`Model: ${saved}`);
    const kept = "The running --model opus is kept; the saved model sonnet isn't applied.";
    const notApplied = await captureLogs(() => makeCommand(sequenced([{ status: 200, data: plan({ launch: { ...base, modelSource: "captured", modelNote: kept },
      savedNotApplied: [kept] }) }], [])).parseAsync(["node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--plan"]).then(() => undefined));
    expect(notApplied.logs.filter((line) => line.includes(kept))).toEqual([`Model: ${kept}`]);
  });
});

it("set-input-route posts the explicit seat choice and validates unsupported routes locally", async () => {
  const calls: Array<{ path: string; body: unknown }> = [];
  const deps = makeDeps({ status: 200, data: { inputRoute: "typed" } }, calls);
  await captureLogs(() => makeCommand(deps).parseAsync(["seat", "set-input-route", "dev@rig", "--route", "typed", "--reason", "use pane", "--json"], { from: "user" }));
  expect(calls).toEqual([{ path: "/api/seat/set-input-route/dev%40rig", body: { route: "typed", reason: "use pane" } }]);
  calls.length = 0;
  const result = await captureLogs(() => makeCommand(deps).parseAsync(["seat", "set-input-route", "dev@rig", "--route", "automatic", "--reason", "no"], { from: "user" }));
  expect(result.exitCode).toBe(1);
  expect(calls).toEqual([]);
});


it("set-wake-window posts whole seconds and the reason, refuses others locally, and wake-window reads the setting", async () => {
  const calls: Array<{ path: string; body: unknown }> = [];
  const deps = makeDeps({ status: 200, data: { ok: true, windowSeconds: 3 } }, calls);
  await captureLogs(() => makeCommand(deps).parseAsync(["seat", "set-wake-window", "dev@rig", "--seconds", "3", "--reason", "bursts", "--json"], { from: "user" }));
  await captureLogs(() => makeCommand(deps).parseAsync(["seat", "set-wake-window", "dev@rig", "--seconds", "0", "--reason", "off again"], { from: "user" }));
  await captureLogs(() => makeCommand(deps).parseAsync(["seat", "wake-window", "dev@rig", "--json"], { from: "user" }));
  expect(calls).toEqual([
    { path: "/api/seat/wake-window/dev%40rig", body: { seconds: 3, reason: "bursts" } },
    { path: "/api/seat/wake-window/dev%40rig", body: { seconds: 0, reason: "off again" } },
    { path: "/api/seat/wake-window/dev%40rig", body: undefined },
  ]);
  calls.length = 0;
  for (const seconds of ["21", "1.5", "three"]) {
    const result = await captureLogs(() => makeCommand(deps).parseAsync(["seat", "set-wake-window", "dev@rig", "--seconds", seconds, "--reason", "no"], { from: "user" }));
    expect(result.exitCode).toBe(1);
  }
  expect(calls).toEqual([]);
});

it("set-wake-window sets and turns off a window without --reason, posting no reason", async () => {
  const calls: Array<{ path: string; body: unknown }> = [];
  const deps = makeDeps({ status: 200, data: { ok: true, windowSeconds: 3 } }, calls);
  const set = await captureLogs(() => makeCommand(deps).parseAsync(["seat", "set-wake-window", "dev@rig", "--seconds", "3", "--json"], { from: "user" }));
  const off = await captureLogs(() => makeCommand(deps).parseAsync(["seat", "set-wake-window", "dev@rig", "--seconds", "0"], { from: "user" }));
  expect(set.exitCode).not.toBe(1);
  expect(off.exitCode).not.toBe(1);
  expect(calls).toEqual([
    { path: "/api/seat/wake-window/dev%40rig", body: { seconds: 3 } },
    { path: "/api/seat/wake-window/dev%40rig", body: { seconds: 0 } },
  ]);
});

it("seat cancel posts an immutable explicit native target and request ID without a status re-resolution", async () => {
  const calls: Array<{ path: string; body: unknown }> = [];
  const deps = makeDeps({ status: 202, data: { receipt: { stage: "pending" } } }, calls);
  await captureLogs(() => makeCommand(deps).parseAsync(["node", "rig", "seat", "cancel", "dev@rig", "--run-id", "run-E", "--native-turn-id", "epoch-E", "--request-id", "cancel-one", "--json"]));
  expect(calls).toEqual([{ path: "/api/seat/command/dev%40rig", body: { type: "cancel", requestId: "cancel-one", target: { runId: "run-E", nativeTurnId: "epoch-E" } } }]);
});

describe("rig seat set-auto-start (#5069)", () => {
  const seat = { logicalId: "dev.impl", rigName: "seat-rig" };
  const saved = { ok: true, seat, changed: true, coldStart: { from: null, to: true }, keepAlive: { from: true, to: false },
    notes: ["Saved on the seat. Queued work reads it from now on, and work already queued for this seat may start it.",
      "Kept until this seat is next launched from its spec, which sets it again."] };
  const run = async (args: string[], response: { status: number; data: unknown } = { status: 200, data: saved }) => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const result = await captureLogs(async () => {
      await makeCommand(makeDeps(response, calls)).parseAsync(["node", "rig", "seat", "set-auto-start", ...args]);
    });
    return { ...result, calls };
  };

  it("posts both values as booleans with the reason and operator, and prints every note", async () => {
    const { calls, logs, exitCode } = await run(["dev-impl@seat-rig", "--cold-start", "true", "--keep-alive", "false",
      "--reason", "quiet seat", "--operator", "lead@seat-rig"]);

    expect(calls).toEqual([{ path: "/api/seat/set-auto-start/dev-impl%40seat-rig",
      body: { coldStart: true, keepAlive: false, reason: "quiet seat", operator: "lead@seat-rig" } }]);
    expect(exitCode).toBeUndefined();
    for (const note of saved.notes) expect(logs.join("\n")).toContain(note);
    expect(logs.join("\n")).toContain("dev.impl@seat-rig");
  });

  it("sends only the flag that was given", async () => {
    const { calls } = await run(["dev.impl", "--keep-alive", "true", "--reason", "x"]);

    expect(calls[0]!.body).toEqual({ keepAlive: true, reason: "x" });
  });

  it.each([
    ["no flag", ["dev.impl", "--reason", "x"]],
    ["a value that isn't true or false", ["dev.impl", "--cold-start", "yes", "--reason", "x"]],
    ["a bad value beside a good one", ["dev.impl", "--cold-start", "true", "--keep-alive", "1", "--reason", "x"]],
  ])("refuses %s without asking the daemon", async (_name, args) => {
    const { calls, errors, exitCode } = await run(args);

    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/--cold-start|--keep-alive/);
    expect(calls).toEqual([]);
  });

  it("needs a reason", async () => {
    await expect(run(["dev.impl", "--cold-start", "true"])).rejects.toMatchObject({ code: "commander.missingMandatoryOptionValue" });
  });

  it("exits non-zero with the daemon's words when it refuses", async () => {
    const { errors, exitCode } = await run(["dev.impl", "--keep-alive", "true", "--reason", "x"],
      { status: 409, data: { ok: false, code: "seat_not_running", message: "This seat isn't running and no stop is recorded for it" } });

    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toContain("no stop is recorded");
  });
});
