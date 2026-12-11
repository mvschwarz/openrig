// OPR.0.3.4.11 — CLI rig launch --seats tests.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { launchCommand } from "../src/commands/launch.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Record client calls and return fixture responses matched by route fragment. */
function mockClient(responses: Record<string, { status: number; data: unknown }>) {
  return {
    post: vi.fn(async (url: string, body: unknown) => {
      for (const [pattern, resp] of Object.entries(responses)) {
        if (url.includes(pattern)) return resp;
      }
      return { status: 404, data: { ok: false, error: "not found" } };
    }),
    get: vi.fn(async () => ({ status: 200, data: {} })),
  };
}

/** Build a running-daemon fixture and expose its request spies for command assertions. */
function makeDeps(clientResponses: Record<string, { status: number; data: unknown }>) {
  const client = mockClient(clientResponses);
  return {
    lifecycleDeps: {
      spawn: vi.fn(),
      fetch: vi.fn(async () => ({ ok: true })),
      kill: vi.fn(() => true),
      readFile: vi.fn(() => JSON.stringify({ pid: 1, port: 3000, db: "t.sqlite", startedAt: new Date().toISOString() })),
      writeFile: vi.fn(),
      removeFile: vi.fn(),
      exists: vi.fn(() => true),
      mkdirp: vi.fn(),
      openForAppend: vi.fn(() => 1),
      isProcessAlive: vi.fn(() => true),
    },
    clientFactory: () => client,
    _client: client,
  };
}

describe("rig launch --seats", () => {
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });
    // OPR.0.4.3.28 — non-blocking launch warnings print via console.warn (stderr).
    vi.spyOn(console, "warn").mockImplementation((...args) => { errors.push(args.join(" ")); });
    process.exitCode = undefined;
  });

  it("posts to launch-subset with seats array and holdReason", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 201,
        data: {
          ok: true,
          launched: [
            { nodeId: "n1", logicalId: "dev.driver", status: "fresh" },
            { nodeId: "n2", logicalId: "dev.guard", status: "fresh" },
          ],
          held: [],
          alreadyRunning: [],
          failedTargets: [],
        },
      },
    });

    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver,dev.guard", "--hold-reason", "codex auth expired"]);

    expect(deps._client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/nodes/launch-subset",
      { seats: ["dev.driver", "dev.guard"], holdReason: "codex auth expired" },
      { timeoutMs: 120_000 },
    );
    expect(logs.some((l) => l.includes("dev.driver"))).toBe(true);
    expect(logs.some((l) => l.includes("dev.guard"))).toBe(true);
  });

  it("posts an explicit original member retry to the existing single-node route", async () => {
    const directory = mkdtempSync(join(tmpdir(), "first-start-cli-"));
    const fragment = join(directory, "member.yaml");
    writeFileSync(fragment, "member:\n  id: pi\n  runtime: pi\n  agent_ref: local:agent\n  profile: default\n  cwd: /project\n");
    const deps = makeDeps({ "dev.pi/launch": { status: 201, data: { ok: true, nodeId: "same-node", logicalId: "dev.pi", status: "launched" } } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.pi", "--retry-startup-from", fragment, "--rig-root", directory]);
    expect(deps._client.post).toHaveBeenCalledWith("/api/rigs/rig-1/nodes/dev.pi/launch", {
      retryStartupFrom: { member: { id: "pi", runtime: "pi", agent_ref: "local:agent", profile: "default", cwd: "/project" }, rigRoot: directory },
    }, { timeoutMs: 120_000 });
    expect(logs.join("\n")).toContain("Launched node dev.pi");
    expect(process.exitCode).toBeUndefined();
  });

  it.each([["--snapshot-id", "s"], ["--seats", "dev.pi"], ["--plan"], ["--hold-reason", "reason"]])("refuses ambiguous retry options %j before a request", async (...extra) => {
    const deps = makeDeps({});
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.pi", "--retry-startup-from", "/absent", "--rig-root", "/project", ...extra]);
    expect(deps._client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("sends a kept model with an exact snapshot to the single-node route", async () => {
    const deps = makeDeps({ "dev.pi/launch": { status: 201, data: { ok: true, nodeId: "n1", logicalId: "dev.pi", status: "resumed" } } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.pi", "--snapshot-id", "snap-1", "--keep-model", "gpt-6.1-sol"]);
    expect(deps._client.post).toHaveBeenCalledWith("/api/rigs/rig-1/nodes/dev.pi/launch",
      { snapshotId: "snap-1", keepModel: "gpt-6.1-sol" }, { timeoutMs: 120_000 });
    expect(process.exitCode).toBeUndefined();
  });

  it.each([[false], [true]])("says when the daemon reports no kept model for a launched seat (json %s), and still exits 0", async (json) => {
    const deps = makeDeps({ "dev.pi/launch": { status: 201, data: { ok: true, nodeId: "n1", logicalId: "dev.pi",
      launched: [{ nodeId: "n1", logicalId: "dev.pi", status: "resumed" }] } } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.pi", "--snapshot-id", "snap-1", "--keep-model", "gpt-6.1-sol", ...(json ? ["--json"] : [])]);
    expect(errors.join("\n")).toContain("didn't report a kept model");
    expect(process.exitCode).toBeUndefined();
  });

  it("says nothing extra when the daemon reports the kept model", async () => {
    const deps = makeDeps({ "dev.pi/launch": { status: 201, data: { ok: true, nodeId: "n1", logicalId: "dev.pi",
      launched: [{ nodeId: "n1", logicalId: "dev.pi", status: "resumed", keptModel: { model: "gpt-6.1-sol", insteadOf: "gpt-6-astra" } }] } } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.pi", "--snapshot-id", "snap-1", "--keep-model", "gpt-6.1-sol"]);
    expect(errors.join("\n")).not.toContain("kept model");
    expect(process.exitCode).toBeUndefined();
  });

  it.each([[[]], [["--seats", "dev.pi", "--snapshot-id", "s"]], [["--plan", "--snapshot-id", "s"]],
    [["--retry-startup-from", "/absent", "--rig-root", "/project"]]])("refuses --keep-model it can't apply %j before a request", async (extra) => {
    const deps = makeDeps({});
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.pi", "--keep-model", "gpt-6.1-sol", ...extra]);
    expect(deps._client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--keep-model");
  });

  it("keeps retry refusal nonzero and does not claim launch", async () => {
    const directory = mkdtempSync(join(tmpdir(), "first-start-cli-"));
    const fragment = join(directory, "member.json");
    writeFileSync(fragment, JSON.stringify({ id: "pi" }));
    const deps = makeDeps({ "dev.pi/launch": { status: 409, data: { ok: false, code: "first_start_retry_refused", message: "Seat is still bound" } } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.pi", "--retry-startup-from", fragment, "--rig-root", directory]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Seat is still bound");
    expect(logs.join("\n")).not.toContain("Launched");
  });

  it.each([
    ["no saved snapshot names this seat yet, so which launch path restore takes for it isn't known."],
    ["restore takes this seat's runtime from its resume token, which this read doesn't know."],
    ["this seat has no saved startup context, so this read can't settle whether restore resumes its saved conversation or starts it fresh, or which permission that path uses."],
  ])("--plan prints an unsettled target's permission as unknown with the reason: %s", async (reason) => {
    const deps = makeDeps({
      "launch-subset": {
        status: 200,
        data: { ok: true, planOnly: true, snapshotSelection: { snapshotId: "snap-1", mode: "automatic" },
          targetNodes: [{ nodeId: "n-1", logicalId: "dev.driver", permission: { basis: "unknown", runtime: "claude-code", summary: `Unknown: ${reason}` } }],
          nonTargetEffects: { mode: "detach_and_hold", reason: "operator hold", affected: [{ logicalId: "dev.guard", reason: "operator hold" }] } },
      },
    });
    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--hold-reason", "operator hold", "--plan"]);
    expect(logs.join("\n")).toContain(`Targets:\n  dev.driver: Unknown: ${reason}`);
    expect(logs.join("\n")).not.toContain("On restore");
  });

  it("passes --plan through and renders non-target effects without claiming launch", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 200,
        data: {
          ok: true,
          planOnly: true,
          snapshotSelection: { snapshotId: "snap-1", mode: "automatic" },
          targetNodes: [{ nodeId: "n-1", logicalId: "dev.driver",
            permission: { basis: "planned", summary: "On restore: --permission-mode acceptEdits, from OpenRig's team default (no policy or seat choice is recorded)." } }],
          nonTargetEffects: {
            mode: "detach_and_hold",
            reason: "operator hold",
            affected: [{ logicalId: "dev.guard", reason: "operator hold" }],
          },
        },
      },
    });

    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "--seats", "dev.driver", "--hold-reason", "operator hold", "--plan",
    ]);

    expect(deps._client.get).toHaveBeenCalledWith("/api/health-summary/version");
    expect(deps._client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/nodes/launch-subset",
      { seats: ["dev.driver"], holdReason: "operator hold", plan: true },
      undefined,
    );
    expect(logs.join("\n")).toContain("Plan only; no changes made.");
    // Each target and the permission this launch will start it with.
    expect(logs.join("\n")).toContain("Targets:\n  dev.driver: On restore: --permission-mode acceptEdits, from OpenRig's team default");
    expect(logs.join("\n")).toContain("dev.guard: operator hold");
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ["an older daemon", { status: 200, data: { version: "0.5.8" } }],
    ["a daemon without the version route", { status: 404, data: { error: "not found" } }],
    ["a daemon reporting an unknown version", { status: 200, data: { version: "unknown" } }],
  ])("refuses --plan against %s before sending anything", async (_label, versionAnswer) => {
    const deps = makeDeps({ "launch-subset": { status: 201, data: { ok: true, launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }] } } });
    deps._client.get.mockResolvedValue(versionAnswer);

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan", "--json"]);

    expect(deps._client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("0.5.9 or later");
    expect(logs).toEqual([]);
  });

  it("allows --plan on a packaged daemon whose stamp is on /healthz while its version route says unknown", async () => {
    // Packaged 0.5.9 to 0.6.5 answer "unknown" on /api/health-summary/version; /healthz carries the semver.
    const deps = makeDeps({ "launch-subset": { status: 200, data: { ok: true, planOnly: true, nonTargetEffects: { mode: "unchanged", reason: null, affected: [] } } } });
    deps._client.get.mockImplementation(async (path: string) => path === "/healthz"
      ? { status: 200, data: { status: "ok", semver: "0.6.4-rc.1" } }
      : { status: 200, data: { version: "unknown" } });

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan"]);

    expect(deps._client.post).toHaveBeenCalledOnce();
    expect(logs.join("\n")).toContain("Plan only; no changes made.");
    expect(process.exitCode).toBeUndefined();
  });

  it("names the version-read failure when it refuses --plan locally", async () => {
    const deps = makeDeps({});
    deps._client.get.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:7433"));

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan"]);

    expect(deps._client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("(version read: connect ECONNREFUSED 127.0.0.1:7433)");
  });

  it("warns that the daemon may have acted when a --plan request gets a 409 launch answer", async () => {
    const deps = makeDeps({ "launch-subset": { status: 409, data: { ok: false, launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "attention_required" }] } } });
    deps._client.get.mockResolvedValue({ status: 200, data: { status: "ok", semver: "0.6.8" } });

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan"]);

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("did not return a plan");
  });

  it("keeps a plan error's own message when the answer shows no action (unmatched seat)", async () => {
    const deps = makeDeps({ "launch-subset": { status: 404, data: { ok: false, code: "no_matching_nodes", error: "no seats match dev.typo" } } });
    deps._client.get.mockResolvedValue({ status: 200, data: { status: "ok", semver: "0.6.8" } });

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.typo", "--plan"]);

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("no seats match dev.typo");
    expect(errors.join("\n")).not.toContain("may have acted");
  });

  it.each([[["--json"]], [[]]])("exits non-zero when a --plan answer has no planOnly (%j)", async (extra) => {
    // A daemon that reports a new version but launches anyway: the answer must not read as a plan.
    const launched = { ok: true, launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }], held: [], alreadyRunning: [] };
    const deps = makeDeps({ "launch-subset": { status: 201, data: launched } });
    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan", ...extra]);

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("did not return a plan");
    expect(logs.join("\n")).not.toContain("Launched");
    expect(logs.join("\n")).not.toContain("Plan only");
  });

  it("passes --plan through on single-target nodeRef form and renders plan without claiming launch (#887)", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 200,
        data: {
          ok: true,
          planOnly: true,
          snapshotSelection: { snapshotId: "snap-1", mode: "automatic" },
          nonTargetEffects: {
            mode: "unchanged",
            reason: null,
            affected: [],
          },
        },
      },
    });

    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--plan",
    ]);

    expect(deps._client.get).toHaveBeenCalledWith("/api/health-summary/version");
    expect(deps._client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/nodes/launch-subset",
      { seats: ["dev.driver"], plan: true, nonTargetMode: "unchanged" },
      undefined,
    );
    expect(logs.join("\n")).toContain("Plan only; no changes made.");
    expect(logs.join("\n")).toContain("Non-target effect: unchanged");
    expect(process.exitCode).toBeUndefined();
  });

  it("refuses --hold-reason with single-target --plan form (#887)", async () => {
    const deps = makeDeps({});
    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--plan", "--hold-reason", "hold other seats",
    ]);
    expect(errors.join("\n")).toContain("single-seat launch never changes non-targets");
    expect(process.exitCode).toBe(1);
  });

  it("allows --hold-reason when --seats is specified with --plan (#887)", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 200,
        data: {
          ok: true,
          planOnly: true,
          snapshotSelection: { snapshotId: "snap-1", mode: "automatic" },
          nonTargetEffects: { mode: "detach_and_hold", reason: "hold other seats", affected: [] },
        },
      },
    });
    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--seats", "dev.driver,dev.guard", "--plan", "--hold-reason", "hold other seats",
    ]);

    expect(errors.join("\n")).not.toContain("single-seat launch never changes non-targets");
    expect(deps._client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/nodes/launch-subset",
      { seats: ["dev.driver", "dev.guard"], plan: true, holdReason: "hold other seats" },
      undefined,
    );
    expect(process.exitCode).toBeUndefined();
  });

  it.each([[["--json"]], [[]]])("exits non-zero when a single-seat --plan answer has mode detach_and_hold instead of unchanged (%j) (#887)", async (extra) => {
    const deps = makeDeps({
      "launch-subset": {
        status: 200,
        data: {
          ok: true,
          planOnly: true,
          snapshotSelection: { snapshotId: "snap-1", mode: "automatic" },
          nonTargetEffects: {
            mode: "detach_and_hold",
            reason: "excluded_from_subset",
            affected: [{ logicalId: "dev.guard", reason: "excluded_from_subset" }],
          },
        },
      },
    });
    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--plan", ...extra,
    ]);

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("this daemon can't preview a single-seat launch; upgrade or restart it, or preview the subset with --seats <seat>");
    expect(logs.join("\n")).not.toContain("Plan only; no changes made.");
    expect(logs.join("\n")).not.toContain("Non-target effect: detach_and_hold");
  });

  it("refuses empty filtered --seats with --plan without sending requests (#887)", async () => {
    const deps = makeDeps({});
    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--seats", ",,,", "--plan",
    ]);
    expect(errors.join("\n")).toContain("--seats requires a non-empty comma-separated list of seat IDs");
    expect(deps._client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("allows empty --seats without --plan and falls through to single-seat launch (#887)", async () => {
    const deps = makeDeps({
      "dev.driver/launch": {
        status: 200,
        data: { ok: true, logicalId: "dev.driver", nodeId: "n1", alreadyRunning: [] },
      },
    });

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--seats", ",,,",
    ]);

    expect(deps._client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/nodes/dev.driver/launch",
      {},
      { timeoutMs: 120_000 },
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("reports held and failedTargets honestly in human output", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 201,
        data: {
          ok: true,
          launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }],
          held: [{ nodeId: "n2", logicalId: "dev.guard", reason: "codex auth expired" }],
          alreadyRunning: [],
          failedTargets: [{ nodeId: "n3", logicalId: "dev.reviewer", reason: "tmux_probe_error" }],
        },
      },
    });

    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver,dev.guard,dev.reviewer"]);

    expect(logs.some((l) => l.includes("Launched") && l.includes("dev.driver"))).toBe(true);
    expect(logs.some((l) => l.includes("Held") && l.includes("dev.guard") && l.includes("codex auth expired"))).toBe(true);
    expect(errors.some((l) => l.includes("Failed") && l.includes("dev.reviewer"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("FR-7: a --seats awaiting-decision restore is NOT printed as Launched and exits non-zero", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 409,
        data: {
          ok: false,
          launched: [
            { nodeId: "n1", logicalId: "dev.driver", status: "fresh" },
            { nodeId: "n2", logicalId: "dev.guard", status: "awaiting-decision", error: "Original session unresumable: resume requested but runtime continuity could not be verified. No session is running. Retry the restore with runtime adapters, or deliberately start only this seat fresh: rig seat launch 'dev.guard@rig-1' --fresh --reason \"<why>\"." },
          ],
          held: [],
          alreadyRunning: [],
          failedTargets: [],
        },
      },
    });
    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver,dev.guard"]);
    // The running seat is Launched; the awaiting-decision seat is NOT reported as launched.
    expect(logs.some((l) => l.includes("Launched") && l.includes("dev.driver"))).toBe(true);
    expect(logs.some((l) => l.includes("Launched") && l.includes("dev.guard"))).toBe(false);
    // The awaiting-decision seat is surfaced honestly on stderr + the run exits non-zero.
    expect(errors.some((l) => l.includes("dev.guard") && l.includes("awaiting-decision"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("FR-7: a single-node launch that lands awaiting-decision exits non-zero, not Launched", async () => {
    const deps = makeDeps({
      "dev.driver/launch": {
        status: 409,
        data: { ok: false, logicalId: "dev.driver", code: "awaiting-decision", status: "awaiting-decision", error: "Original session unresumable: resume requested but no token available. No session is running. Restore the original session manually, or deliberately start only this seat fresh: rig seat launch 'dev.driver@rig-1' --fresh --reason \"<why>\"." },
      },
    });
    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "dev.driver"]);
    expect(logs.some((l) => l.includes("Launched node"))).toBe(false);
    expect(errors.some((l) => l.includes("--fresh"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("#1524 (b): a Codex resume that couldn't be proven lands attention_required and exits non-zero, not Launched", async () => {
    const error = "Codex resume could not be proven within the resume window: no_log_row. The session was preserved; nothing was restarted.";
    const deps = makeDeps({
      "dev.driver/launch": { status: 409, data: { ok: false, logicalId: "dev.driver", status: "attention_required", error } },
    });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.driver"]);
    expect(logs.some((l) => l.includes("Launched node"))).toBe(false);
    expect(errors.some((l) => l.includes("could not be proven"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it.each([["dev.driver"], ["--seats", "dev.driver"]])("explains a missing snapshot for launch %j", async (...args) => {
    const message = "No usable snapshot for rig rig-1";
    const deps = makeDeps({
      "/api/rigs/rig-1/nodes/": {
        status: 404,
        data: { ok: false, code: "no_usable_snapshot", message },
      },
    });

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", ...args]);

    expect(errors).toContain(message);
    expect(logs.some((line) => line.includes("Launched"))).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("requires nodeRef or --seats", async () => {
    const deps = makeDeps({});
    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1"]);

    expect(errors.some((l) => l.includes("--seats"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("single-target already_running prints honest message, not Launched", async () => {
    const deps = makeDeps({
      "/launch": {
        status: 200,
        data: {
          ok: true,
          rigId: "rig-1",
          nodeId: "n1",
          logicalId: "dev.driver",
          code: "already_running",
          alreadyRunning: [{ nodeId: "n1", logicalId: "dev.driver" }],
          launched: [],
          held: [],
        },
      },
    });

    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "dev.driver"]);

    // A live session isn't proof its agent is running, so the line says what OpenRig knows.
    expect(logs.some((l) => l.startsWith("Node dev.driver has a live session in rig ")
      && l.endsWith(", so it wasn't relaunched. Its agent isn't proven running."))).toBe(true);
    expect(logs.some((l) => l.includes("Launched"))).toBe(false);
  });

  it("refuses a single-target hold reason because single launch leaves non-targets unchanged", async () => {
    const deps = makeDeps({});

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--hold-reason", "hold everyone else",
    ]);

    expect(deps._client.post).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain("single-seat launch never changes non-targets");
    expect(process.exitCode).toBe(1);
  });

  // OPR.0.4.3.28 correction — the liveness_probe_unknown warning is a non-blocking
  // proceed-with-warning: it prints on human output and does NOT set a non-zero exit.
  it("prints liveness warnings in --seats human output with exit 0 (proceed-with-warning)", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 201,
        data: {
          ok: true,
          launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }],
          held: [],
          alreadyRunning: [],
          failedTargets: [],
          warnings: ["liveness_probe_unknown: launched 'dev.driver' despite a failed tmux liveness probe — verify no live seat was squatted"],
        },
      },
    });
    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver"]);
    expect(errors.some((l) => l.includes("Warning") && l.includes("liveness_probe_unknown") && l.includes("dev.driver"))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("prints liveness warnings in single-target human output with exit 0 (proceed-with-warning)", async () => {
    const deps = makeDeps({
      "dev.driver/launch": {
        status: 201,
        data: {
          ok: true,
          rigId: "rig-1",
          nodeId: "n1",
          logicalId: "dev.driver",
          launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }],
          held: [],
          alreadyRunning: [],
          snapshotSelection: {
            snapshotId: "snap-manual",
            kind: "manual",
            createdAt: "2026-09-04 00:00:00",
            ageMs: 5000,
            mode: "explicit",
            rationale: "operator selected this exact restore-usable snapshot",
            newerUsableAlternative: null,
          },
          warnings: ["liveness_probe_unknown: launched 'dev.driver' despite a failed tmux liveness probe — verify no live seat was squatted"],
        },
      },
    });
    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "dev.driver"]);
    expect(logs.some((l) => l.includes("Launched node") && l.includes("dev.driver"))).toBe(true);
    expect(logs.some((l) => l.includes("snap-manual") && l.includes("manual") && l.includes("explicit"))).toBe(true);
    expect(logs.some((l) => l.includes("operator selected this exact restore-usable snapshot"))).toBe(true);
    expect(errors.some((l) => l.includes("Warning") && l.includes("liveness_probe_unknown"))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("reports unmatchedIds in --seats mode", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 201,
        data: {
          ok: true,
          launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }],
          held: [],
          alreadyRunning: [],
          failedTargets: [],
          unmatchedIds: ["typo.seat"],
        },
      },
    });

    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver,typo.seat"]);

    expect(errors.some((l) => l.includes("Unmatched") && l.includes("typo.seat"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("reports a --seats name more than one seat answers to, beside the seats it launched", async () => {
    const message = "\"dev-driver\" matches more than one seat in rig \"rig-1\": dev.driver (dev-driver@rig-1), ops.other (dev-driver). Name one by its logical id.";
    const deps = makeDeps({
      "launch-subset": {
        status: 201,
        data: {
          ok: true,
          launched: [{ nodeId: "n2", logicalId: "dev.guard", status: "fresh" }],
          held: [],
          alreadyRunning: [],
          failedTargets: [],
          ambiguousSeats: [{ seat: "dev-driver", candidates: [{ logicalId: "dev.driver", sessionName: "dev-driver@rig-1" }, { logicalId: "ops.other", sessionName: "dev-driver" }], message }],
        },
      },
    });

    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev-driver,dev.guard"]);

    expect(logs.some((l) => l.includes("Launched: dev.guard"))).toBe(true);
    expect(errors).toContain(message);
    expect(process.exitCode).toBe(1);
  });
});
