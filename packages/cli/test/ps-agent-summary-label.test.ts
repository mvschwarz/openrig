import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { psCommand } from "../src/commands/ps.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { DaemonClient } from "../src/client.js";

function makeDeps(nodePayload: Record<string, unknown>) {
  const lifecycleDeps: LifecycleDeps = {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) =>
      p === STATE_FILE ? JSON.stringify({ pid: 4242, port: 9999, host: "127.0.0.1" }) : null,
    ),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
  const client = {
    get: vi.fn(async (url: string) => {
      if (url.startsWith("/api/ps")) {
        return {
          status: 200,
          data: [{ rigId: "rig-1", rigName: "demo", name: "demo", status: "running", lifecycleState: "running" }],
        };
      }
      if (url.startsWith("/api/rigs/rig-1/nodes")) {
        return { status: 200, data: [nodePayload] };
      }
      return { status: 404, data: { error: "not found" } };
    }),
  } as unknown as DaemonClient;
  return { lifecycleDeps, clientFactory: () => client };
}

async function runPs(args: string[], nodePayload: Record<string, unknown>) {
  const logs: string[] = [];
  const errs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => logs.push(a.join(" "));
  console.error = (...a: unknown[]) => errs.push(a.join(" "));
  try {
    const program = new Command();
    program.addCommand(psCommand(makeDeps(nodePayload)));
    await program.parseAsync(["node", "rig", "ps", ...args]);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = origExit;
  return { logs, errs, exitCode };
}

describe("rig ps --nodes: what each agent is for, and its readable name", () => {
  const node = {
    rigId: "rig-1",
    rigName: "demo",
    logicalId: "dev.lead",
    canonicalSessionName: "dev-lead@demo",
    nodeKind: "agent",
    runtime: "claude-code",
    sessionStatus: "running",
    startupStatus: "ready",
    restoreOutcome: "n-a",
    lifecycleState: "running",
    agentSummary: "Keeps the team's projects organized.",
    label: "Chief of staff",
    latestError: null,
  };

  it("projects agentSummary and label when they're named in --fields", async () => {
    const { logs, errs, exitCode } = await runPs(
      ["--nodes", "--rig", "demo", "--json", "--fields", "logicalId,agentSummary,label"], node);
    expect(exitCode).toBeUndefined();
    expect(errs).toEqual([]);
    expect((JSON.parse(logs[0]!) as { entries: unknown[] }).entries).toEqual([
      { logicalId: "dev.lead", agentSummary: "Keeps the team's projects organized.", label: "Chief of staff" },
    ]);
  });

  it("projects a node without either as null, not as a missing key", async () => {
    const { logs, exitCode } = await runPs(
      ["--nodes", "--rig", "demo", "--json", "--fields", "agentSummary,label"], { ...node, agentSummary: null, label: null });
    expect(exitCode).toBeUndefined();
    expect((JSON.parse(logs[0]!) as { entries: unknown[] }).entries).toEqual([{ agentSummary: null, label: null }]);
  });

  it("keeps both in --full node JSON", async () => {
    const { logs, exitCode } = await runPs(["--nodes", "--rig", "demo", "--json", "--full"], node);
    expect(exitCode).toBeUndefined();
    const rows = JSON.parse(logs[0]!) as Array<Record<string, unknown>> | { entries: Array<Record<string, unknown>> };
    const first = (Array.isArray(rows) ? rows : rows.entries)[0]!;
    expect(first).toMatchObject({ agentSummary: node.agentSummary, label: node.label });
  });
});
