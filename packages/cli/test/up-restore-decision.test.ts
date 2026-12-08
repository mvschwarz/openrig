import { listenOwnedHttpFixture } from "./helpers/owned-http-fixture.js";
// OPR.0.3.4.2 — rig up --existing: resume-original default surface.
// --fresh opt-in forwarding, the awaiting-decision ASK/offer (TTY [y/N] via
// injected prompt; headless honest machine-status + --fresh hint), and the
// five-term distinct-naming render. NEVER an auto-substitution.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { upCommand } from "../src/commands/up.js";
import { DaemonClient, DaemonConnectionError } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";

function mockLifecycleDeps(): LifecycleDeps {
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
  };
}

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    await fn();
    const exitCode = process.exitCode;
    return { logs, exitCode };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origExitCode;
  }
}

describe("rig up --existing — resume-original default (OPR.0.3.4.2)", () => {
  let server: http.Server;
  let port: number;
  let upBodies: Array<Record<string, unknown>> = [];
  /** Per-test response factory keyed on the freshLogicalIds in the request. */
  let respond: (body: Record<string, unknown>) => Record<string, unknown>;
  /** One-seat fresh launches the prompt's "y" sends, and the daemon's answer to each. */
  let launches: Array<{ seat: string; body: Record<string, unknown> }> = [];
  let launchAnswer: () => { status: number; data: Record<string, unknown> };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => { raw += c; });
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/api/up") {
          const body = JSON.parse(raw || "{}");
          upBodies.push(body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(respond(body)));
          return;
        }
        const launch = req.method === "POST" && req.url?.match(/^\/api\/seat\/launch\/(.+)$/);
        if (launch) {
          launches.push({ seat: decodeURIComponent(launch[1]!), body: JSON.parse(raw || "{}") });
          const answer = launchAnswer();
          res.writeHead(answer.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(answer.data));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await listenOwnedHttpFixture(server, {});
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  beforeEach(() => {
    upBodies = [];
    launches = [];
    launchAnswer = () => ({ status: 200, data: { ok: true, sessionName: "dev-impl@myrig" } });
    respond = () => ({ status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "fully_restored", nodes: [], warnings: [] });
  });

  function deps(promptYesNo?: (q: string) => Promise<boolean>) {
    return {
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => p === STATE_FILE
          ? JSON.stringify({ pid: 123, port, db: "t.sqlite", startedAt: "2026-06-11T00:00:00Z" } as DaemonState)
          : null),
        fetch: vi.fn(async () => ({ ok: true })),
      },
      clientFactory: (url: string) => new DaemonClient(url),
      promptYesNo,
    };
  }

  function makeCmd(promptYesNo?: (q: string) => Promise<boolean>): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand(deps(promptYesNo)));
    return prog;
  }

  it("--fresh seats forward as freshLogicalIds in the /api/up body (operation B)", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing", "--fresh", "dev.impl", "dev.qa"]);
    });
    expect(upBodies).toHaveLength(1);
    expect(upBodies[0]!.freshLogicalIds).toEqual(["dev.impl", "dev.qa"]);
  });

  it("headless awaiting-decision: honest machine status + --fresh hint, exit 1, NO auto-substitution", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [{ logicalId: "dev.impl", status: "awaiting-decision", error: "Original session unresumable: resume attempted but failed." }],
      warnings: [],
    });
    // No promptYesNo injected and no TTY in vitest -> the headless path.
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("dev.impl: awaiting-decision");
    expect(output).toContain(`To deliberately fresh-prime: rig seat launch dev.impl@myrig --fresh --reason "fresh-prime after restore"`);
    expect(output).not.toContain("rig up --existing");
    expect(exitCode).toBe(1);
    // CRITICAL: exactly one POST — nothing auto-substituted a fresh session.
    expect(upBodies).toHaveLength(1);
  });

  it.each([false, true])("all-drained keptDown is named once and preserved in JSON=%s", async json => {
    const keptDown = [{ nodeId: "n-agent", logicalId: "worker-s1", reason: "drained pool agent, not started" }];
    const warning = "Restore: nothing to launch: worker-s1 is a drained seat pool agent, kept down until the pool brings it back.";
    respond = () => ({ status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "fully_restored",
      nodes: [], keptDown, warnings: [warning] });
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing", ...(json ? ["--json"] : [])]));
    expect(exitCode).toBeUndefined();
    if (json) expect(JSON.parse(logs.find(line => line.startsWith("{"))!).keptDown).toEqual(keptDown);
    else {
      expect(logs.join("\n").match(/worker-s1/g)).toHaveLength(1);
      expect(logs.join("\n")).toContain(warning);
    }
  });

  it("#1332 a partial restore names each awaiting seat by the rig's name and its exact logical id", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "legacy-rig", rigResult: "partially_restored",
      nodes: [
        { logicalId: "orch.lead", status: "resumed" },
        { logicalId: "dev.ops.impl", status: "awaiting-decision", error: "no token available" },
        { logicalId: "dev.ops-impl", status: "awaiting-decision", error: "no token available" },
      ],
      warnings: [],
    });
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "legacy-rig", "--existing"]);
    });
    const output = logs.join("\n");
    expect(output).toContain(`dev.ops.impl: awaiting-decision — no session started. To deliberately fresh-prime: rig seat launch dev.ops.impl@legacy-rig --fresh --reason "fresh-prime after restore"`);
    expect(output).toContain(`dev.ops-impl: awaiting-decision — no session started. To deliberately fresh-prime: rig seat launch dev.ops-impl@legacy-rig --fresh --reason "fresh-prime after restore"`);
    expect(output).not.toContain("rig up --existing");
    expect(upBodies).toHaveLength(1);
  });

  it("a seat held back for a missing startup file shows why and how to fix it; the others show as restored", async () => {
    const reason = "Not launched: Required startup file is missing for dev.qa: /work/startup.md Restore the missing startup file or capture a new snapshot before retrying restore.";
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [{ logicalId: "dev.impl", status: "resumed" }, { logicalId: "dev.qa", status: "failed", error: reason }],
      warnings: [],
    });
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("dev.impl: resumed");
    expect(output).toContain(`dev.qa: failed — ${reason}`);
  });

  it("TTY ASK accepted: [y/N] offer names seat + reason, then starts that one seat fresh", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [{ logicalId: "orch.lead", status: "resumed" }, { logicalId: "dev.impl", status: "awaiting-decision", error: "no token available" }], warnings: [],
    });
    const prompt = vi.fn(async () => true);

    const { logs } = await captureLogs(async () => {
      await makeCmd(prompt).parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });

    expect(prompt).toHaveBeenCalledTimes(1);
    const question = prompt.mock.calls[0]![0] as string;
    expect(question).toContain("dev.impl");
    expect(question).toContain("no token available");
    expect(question).toContain("[y/N]");
    // #1332: the sibling is running, so the accepted seat starts alone through the printed command's route,
    // not through a second whole-rig restore (which the daemon refuses while siblings run).
    expect(upBodies).toHaveLength(1);
    expect(launches).toEqual([{ seat: "dev.impl@myrig", body: { fresh: true, reason: "fresh-prime after restore" } }]);
    expect(logs.join("\n")).toContain("dev.impl: fresh-primed (dev-impl@myrig)");
  });

  it("#1332 TTY ASK accepted: a refused one-seat launch is printed with the daemon's guidance", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [{ logicalId: "orch.lead", status: "resumed" }, { logicalId: "dev.impl", status: "awaiting-decision", error: "no token available" }], warnings: [],
    });
    launchAnswer = () => ({ status: 409, data: { ok: false, code: "seat_live", message: "The seat's pane is still running.", guidance: "Add --stop to replace it deliberately." } });
    const { logs } = await captureLogs(async () => {
      await makeCmd(vi.fn(async () => true)).parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    expect(launches).toHaveLength(1);
    expect(logs.join("\n")).toContain("dev.impl: not started -- The seat's pane is still running.");
    expect(logs.join("\n")).toContain("Add --stop to replace it deliberately.");
  });

  it("an attention_required answer reads as needing attention, not as not started", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [{ logicalId: "orch.lead", status: "resumed" }, { logicalId: "dev.impl", status: "awaiting-decision", error: "no token available" }], warnings: [],
    });
    // The daemon's answer when the new process could not be confirmed stopped: it may be running.
    launchAnswer = () => ({ status: 409, data: { ok: false, code: "attention_required", status: "attention_required", message: "The seat requires attention." } });
    const { logs } = await captureLogs(async () => {
      await makeCmd(vi.fn(async () => true)).parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    expect(logs.join("\n")).toContain("dev.impl: needs attention -- The seat requires attention.");
    expect(logs.join("\n")).not.toContain("not started");
  });

  it("a seat with no saved startup context isn't offered a fresh start, asked or printed; a sibling still is", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [
        { logicalId: "dev.impl", status: "awaiting-decision", noStartupContext: true,
          error: "Original session unresumable: no resume token was captured for this seat. The seat has no saved startup context either, so it can't be started fresh. No session was started. Restore the original session manually." },
        { logicalId: "dev.qa", status: "awaiting-decision", error: "no token available" },
      ],
      warnings: [],
    });
    const prompt = vi.fn(async () => false);
    const asked = await captureLogs(async () => { await makeCmd(prompt).parseAsync(["node", "rig", "up", "myrig", "--existing"]); });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(String(prompt.mock.calls[0]![0])).toContain("dev.qa");
    expect(asked.logs.join("\n")).not.toContain("rig seat launch dev.impl@myrig --fresh");
    expect(asked.logs.join("\n")).toContain("rig seat launch dev.qa@myrig --fresh");
    expect(asked.logs.join("\n")).toContain("Restore the original session manually.");
    expect(asked.exitCode).toBe(1);

    // Headless: the same seat gets no --fresh hint; its reason line stays.
    const headless = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]); });
    expect(headless.logs.join("\n")).not.toContain("rig seat launch dev.impl@myrig --fresh");
    expect(headless.logs.join("\n")).toContain("dev.qa: awaiting-decision");
    expect(headless.logs.join("\n")).toContain("Restore the original session manually.");
    expect(headless.exitCode).toBe(1);
  });

  it("TTY ASK declined: no second POST, no session started", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [{ logicalId: "dev.impl", status: "awaiting-decision", error: "no token available" }],
      warnings: [],
    });
    const prompt = vi.fn(async () => false);

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(prompt).parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });

    expect(upBodies).toHaveLength(1);
    expect(logs.join("\n")).toContain("No fresh sessions started");
    expect(logs.join("\n")).toContain(`rig seat launch dev.impl@myrig --fresh --reason "fresh-prime after restore"`);
    expect(logs.join("\n")).not.toContain("Re-run with --fresh <seat...>");
    expect(exitCode).toBe(1);
  });

  it.each([
    ["no saved snapshot names this seat yet, so which launch path restore takes for it isn't known."],
    ["restore takes this seat's runtime from its resume token, which this read doesn't know."],
    ["this seat has no saved startup context, so this read can't settle whether restore resumes its saved conversation or starts it fresh, or which permission that path uses."],
  ])("--plan prints an unsettled seat's permission as unknown with the reason: %s", async (reason) => {
    respond = () => ({ status: "plan", mode: "restore", rigId: "rig-1", rigName: "myrig", snapshot: null, wouldCaptureCurrentState: true,
      nodes: [{ logicalId: "dev.impl", intendedAction: "fresh-primed", permission: { basis: "unknown", runtime: "claude-code", summary: `Unknown: ${reason}` } }],
      mutated: false });
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing", "--plan"]);
    });
    const output = logs.join("\n");
    expect(output).toContain(`      permission: Unknown: ${reason}`);
    expect(output).not.toContain("On restore");
  });

  // OPR.0.3.4.4 — plan-restore preview render + honest-async timeout.
  it("--plan restore preview renders per-seat intended actions and 'No changes made.'", async () => {
    respond = () => ({
      status: "plan",
      mode: "restore",
      rigId: "rig-1",
      rigName: "myrig",
      snapshot: { id: "snap-9", kind: "auto-pre-down", createdAt: "2026-06-11T00:00:00Z" },
      wouldCaptureCurrentState: false,
      nodes: [
        { logicalId: "dev.impl", intendedAction: "resume-original",
          permission: { basis: "planned", summary: "On restore: --permission-mode auto, from this seat's own choice (person@host: after the reboot)." } },
        { logicalId: "dev.qa", intendedAction: "awaiting-decision", reason: "resume source 'claude_name' recorded but no token available — apply would stop and ask (zero session)" },
      ],
      mutated: false,
    });

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing", "--plan"]);
    });
    const output = logs.join("\n");
    // Each seat's permission on restore, and where it comes from, before anything launches.
    expect(output).toContain("      permission: On restore: --permission-mode auto, from this seat's own choice (person@host: after the reboot).");
    expect(output.match(/permission: /g)).toHaveLength(1);
    expect(output).toContain('Plan: restore rig "myrig"');
    expect(output).toContain("snap-9");
    expect(output).toContain("dev.impl: resume-original");
    expect(output).toContain("dev.qa: awaiting-decision");
    expect(output).toContain("no token available");
    expect(output).toContain("No changes made.");
    expect(exitCode).toBeUndefined();
    // The plan flag reached the daemon body.
    expect(upBodies).toHaveLength(1);
    expect(upBodies[0]!.plan).toBe(true);
  });

  it("--plan --fresh posts BOTH plan:true and freshLogicalIds, and renders the fresh-primed preview", async () => {
    respond = (body) => ({
      status: "plan",
      mode: "restore",
      rigId: "rig-1",
      rigName: "myrig",
      snapshot: { id: "snap-9", kind: "auto-pre-down", createdAt: "2026-06-11T00:00:00Z" },
      wouldCaptureCurrentState: false,
      nodes: Array.isArray(body.freshLogicalIds) && (body.freshLogicalIds as string[]).includes("dev.impl")
        ? [{ logicalId: "dev.impl", intendedAction: "fresh-primed", reason: "listed in --fresh — apply would deliberately skip the resume (operation B)" }]
        : [{ logicalId: "dev.impl", intendedAction: "resume-original" }],
      mutated: false,
    });

    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing", "--plan", "--fresh", "dev.impl"]);
    });

    expect(upBodies).toHaveLength(1);
    expect(upBodies[0]!.plan).toBe(true);
    expect(upBodies[0]!.freshLogicalIds).toEqual(["dev.impl"]);
    const output = logs.join("\n");
    expect(output).toContain("dev.impl: fresh-primed");
    expect(output).toContain("No changes made.");
  });

  it("HONEST TIMEOUT (apply mode): DaemonConnectionError renders in-progress/unknown + verify command, never a bare failure", async () => {
    const throwingClient = {
      get: async () => { throw new DaemonConnectionError("request timed out after 120000ms"); },
      post: async () => { throw new DaemonConnectionError("request timed out after 120000ms"); },
    } as unknown as DaemonClient;
    const customDeps = { ...deps(), clientFactory: () => throwingClient };
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand(customDeps));

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    const output = logs.join("\n");
    // Honest in-progress/unknown framing, not a false "failed".
    expect(output).toContain("may still be processing");
    expect(output).toContain("does not mean the operation failed");
    expect(output).toContain("rig ps");
    expect(output).not.toContain("Up failed");
    expect(exitCode).toBe(1);
  });

  // OPR.0.3.4.6 — cross-surface regression guard: CLI exit-code + JSON.
  it("OPR.0.3.4.6 guard: attention_required/awaiting-decision -> partially_restored -> exit 1, never exit 0", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [
        { logicalId: "a", status: "resumed" },
        { logicalId: "b", status: "attention_required" },
        { logicalId: "c", status: "awaiting-decision", error: "no token" },
      ],
      warnings: [],
    });
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    expect(exitCode).toBe(1);
  });

  it("OPR.0.3.4.6 guard: JSON passes raw per-node status for all five terms (never collapsed)", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [
        { logicalId: "a", status: "resumed" },
        { logicalId: "b", status: "fresh-primed" },
        { logicalId: "c", status: "awaiting-decision", error: "no token" },
        { logicalId: "d", status: "attention_required" },
        { logicalId: "e", status: "failed" },
      ],
      warnings: [],
    });
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing", "--json"]);
    });
    const jsonLine = logs.find((l) => l.startsWith("{"));
    expect(jsonLine).toBeDefined();
    const parsed = JSON.parse(jsonLine!);
    const statuses = (parsed.nodes as Array<{ status: string }>).map((n) => n.status);
    expect(statuses).toContain("resumed");
    expect(statuses).toContain("fresh-primed");
    expect(statuses).toContain("awaiting-decision");
    expect(statuses).toContain("attention_required");
    expect(statuses).toContain("failed");
  });

  it("distinct naming: all five vocabulary terms render distinctly per seat", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [
        { logicalId: "a", status: "resumed" },
        { logicalId: "b", status: "fresh-primed" },
        { logicalId: "c", status: "awaiting-decision", error: "no token available" },
        { logicalId: "d", status: "attention_required" },
        { logicalId: "e", status: "failed" },
      ],
      warnings: [],
    });
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("a: resumed");
    expect(output).toContain("b: fresh-primed");
    expect(output).toContain("c: awaiting-decision");
    expect(output).toContain("d: attention_required");
    expect(output).toContain("e: failed");
    expect(exitCode).toBe(1);
  });

  it("every seat running, some fresh without their conversation: one line says so, and the exit stays 1", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [
        { logicalId: "orch.lead", status: "resumed" },
        { logicalId: "dev.impl", status: "fresh-primed" },
        { logicalId: "dev.qa", status: "fresh" },
        { logicalId: "infra.shell", status: "fresh", noConversation: true },
      ],
      warnings: [],
    });
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    expect(logs).toContain("All 4 seats are running; 2 started fresh without their conversation. The restore isn't whole, so rig up exits 1.");
    expect(exitCode).toBe(1);
  });

  it("one seat running fresh: the line reads for one seat", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [{ logicalId: "dev.impl", status: "fresh-primed" }],
      warnings: [],
    });
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    expect(logs).toContain("The one seat is running; 1 started fresh without their conversation. The restore isn't whole, so rig up exits 1.");
  });

  it("a seat of the rig outside the restore's roster is listed as skipped, and the line says so", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [{ logicalId: "main.lead", status: "resumed" }],
      excludedNodes: [
        { nodeId: "n-2", logicalId: "work.claimed", reason: "current_seat_not_in_intended_roster" },
        { nodeId: "n-3", logicalId: "old.gone", reason: "historical_not_in_intended_roster" },
      ],
      warnings: [],
    });
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    expect(logs).toContain("  work.claimed: skipped — not in this restore's roster (added or claimed after that roster was recorded)");
    expect(logs.join("\n")).not.toContain("old.gone");
    expect(logs).toContain("The one seat is running; work.claimed was skipped. The restore isn't whole, so rig up exits 1.");
    expect(exitCode).toBe(1);
  });

  it("every seat running with a guidance or restore gap: the line names those seats and points at the warnings", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [
        { logicalId: "orch.lead", status: "resumed", guidanceGaps: ["openrig-core"] },
        { logicalId: "dev.impl", status: "resumed", restoreGaps: ["claude_activity_hooks: the current selection could not be re-applied: no Claude runtime adapter was available."] },
        { logicalId: "dev.qa", status: "resumed" },
      ],
      warnings: ["Restore activity hooks: the current selection could not be re-applied: no Claude runtime adapter was available."],
    });
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    expect(logs).toContain("All 3 seats are running; orch.lead, dev.impl came back with a gap named in a warning. The restore isn't whole, so rig up exits 1.");
    expect(exitCode).toBe(1);
  });

  it("a seat that isn't running gets no all-running line", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "partially_restored",
      nodes: [
        { logicalId: "dev.impl", status: "fresh" },
        { logicalId: "ext.cli", status: "left_attached", error: "attached with rig attach; left as it is" },
      ],
      warnings: [],
    });
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    expect(logs.join("\n")).not.toContain("seats are running");
    expect(exitCode).toBe(1);
  });

  it("a whole restore prints no summary line and exits 0", async () => {
    respond = () => ({
      status: "restored", rigId: "rig-1", rigName: "myrig", rigResult: "fully_restored",
      nodes: [
        { logicalId: "orch.lead", status: "resumed" },
        { logicalId: "infra.shell", status: "fresh", noConversation: true },
      ],
      warnings: [],
    });
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "up", "myrig", "--existing"]);
    });
    expect(logs.join("\n")).not.toContain("seats are running");
    expect(exitCode).toBeUndefined();
  });

  it("help says what exit 1 means after a restore and where to look", () => {
    let text = "";
    const cmd = upCommand(deps());
    cmd.configureOutput({ writeOut: (s) => { text += s; } });
    cmd.outputHelp();
    const help = text.replace(/\s+/g, " ");
    expect(help).toContain("After a restore, rig up exits 0 only when the rig came back whole (rigResult fully_restored).");
    expect(help).toContain("It exits 1 when it didn't (partially_restored, failed or not_attempted), including when every seat is running but some started fresh without their conversation, or came back with a guidance or restore gap.");
    expect(help).toContain("read rigResult and each node's status, noConversation, guidanceGaps and restoreGaps to tell these apart");
    expect(help).toContain("A refused request exits 1 for a conflict (HTTP 409, such as a rig still running or a restore not attempted) and 2 for any other refusal (400, 404 or 500, such as no rig by that name or a failed boot).");
  });
});
