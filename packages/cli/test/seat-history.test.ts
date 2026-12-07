import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { seatCommand } from "../src/commands/seat.js";
import type { DaemonClient } from "../src/client.js";
import { STATE_FILE, getDaemonStatus, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { DAEMON_SHUTDOWN_RECEIPT } from "@openrig/daemon/daemon-shutdown";
import { dirname, join } from "node:path";

const rigId = "01M5FH6C2XEGA4B56J40RF9Q2G";
const nodeId = "01M5FH6ZV4C0S3JW1AGM5YNRQ4";
const snapshotId = "01M5FH6F8XV2FEEQDHCGKF3TFA";
const historySessionId = "01M5FH6EW20ZB9HFA3QWQT577B";

function lifecycleDeps(): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(() => true),
    readFile: vi.fn((path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7433, db: "fixture.sqlite", startedAt: "2026-10-21T00:00:00Z" }) : null),
    writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn((path: string) => path === STATE_FILE),
    mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
  };
}

describe("rig seat history", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = 0; });
  async function run(args: string[], client: { get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn> }, lifecycle = lifecycleDeps(), json = true, rig = rigId) {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "test-terminal-token");
    const deps: StatusDeps = { lifecycleDeps: lifecycle, clientFactory: () => client as unknown as DaemonClient };
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => { lines.push(parts.join(" ")); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const program = new Command(); program.exitOverride(); program.addCommand(seatCommand(deps));
    await program.parseAsync(["node", "rig", "seat", "history", "--rig", rig, "--node-id", nodeId, ...(json ? ["--json"] : []), ...args]);
    return lines;
  }
  const auth = { headers: { Authorization: "Bearer test-terminal-token" } };
  const otherRigId = "01M5FH6C2XEGA4B56J40RF9Q2H";
  // The daemon's rig list answers the name lookup; every other path answers with `body`.
  const withRigs = (rigs: Array<{ id: string; name: string; archivedAt: string | null }>, body: unknown) =>
    vi.fn(async (path: string) => path === "/api/rigs/summary?includeArchived=true" ? { status: 200, data: rigs } : { status: 200, data: body });

  it("reads a seat's history by its rig's name", async () => {
    const body = { ok: true, snapshotId, histories: [{ snapshotId, historySessionId, resumeType: "claude_id", tokenState: "unverified" }] };
    const client = { get: withRigs([{ id: rigId, name: "demo", archivedAt: null }, { id: otherRigId, name: "other", archivedAt: null }], body), post: vi.fn() };
    const lines = await run([], client, lifecycleDeps(), true, "demo");
    expect(client.get).toHaveBeenLastCalledWith(`/api/startup/${rigId}/nodes/${nodeId}/history`, auth);
    expect(JSON.parse(lines.join("\n"))).toEqual(body);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("validates a reference by the rig's name", async () => {
    const body = { ok: true, snapshotId, history: { historySessionId }, eligibleForAttempt: true, mutated: false };
    const client = { get: withRigs([{ id: rigId, name: "demo", archivedAt: null }], {}), post: vi.fn(async () => ({ status: 200, data: body })) };
    await run(["--snapshot-id", snapshotId, "--history-session-id", historySessionId], client, lifecycleDeps(), true, "demo");
    expect(client.post).toHaveBeenCalledWith(`/api/startup/${rigId}/nodes/${nodeId}/history/validate`, { snapshotId, historySessionId }, auth);
  });

  it("stops on a name two active rigs share and lists both IDs", async () => {
    const client = { get: withRigs([{ id: rigId, name: "demo", archivedAt: null }, { id: otherRigId, name: "demo", archivedAt: null }], {}), post: vi.fn() };
    const lines = await run([], client, lifecycleDeps(), true, "demo");
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: false, code: "rig_ambiguous", candidates: [rigId, otherRigId] });
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it("says no rig matched, not that the seat is unavailable", async () => {
    // An archived rig's name doesn't resolve, as for rig add and rig grow.
    const client = { get: withRigs([{ id: rigId, name: "demo", archivedAt: null }, { id: otherRigId, name: "old", archivedAt: "2026-12-01T00:00:00.000Z" }], {}), post: vi.fn() };
    const lines = await run([], client, lifecycleDeps(), true, "old");
    expect(JSON.parse(lines.join("\n"))).toEqual({ ok: false, code: "rig_not_found",
      message: "No active rig is named 'old', and no rig has that ID. rig ps --json lists each rig's name and ID." });
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it("sends the value as typed when the rig list can't be read", async () => {
    const get = vi.fn(async (path: string) => path.startsWith("/api/rigs/summary") ? { status: 503, data: {} } : { status: 200, data: { ok: true, snapshotId: null, histories: [] } });
    await run([], { get, post: vi.fn() }, lifecycleDeps(), true, "demo");
    expect(get).toHaveBeenLastCalledWith(`/api/startup/demo/nodes/${nodeId}/history`, auth);
  });

  it("reads the server list with terminal auth and no local filtering", async () => {
    const body = { ok: true, snapshotId, histories: [{ snapshotId, historySessionId, resumeType: "codex_id", tokenState: "unverified" }] };
    const client = { get: vi.fn(async () => ({ status: 200, data: body })), post: vi.fn() };
    const lines = await run([], client);
    expect(client.get).toHaveBeenCalledWith(`/api/startup/${rigId}/nodes/${nodeId}/history`, { headers: { Authorization: "Bearer test-terminal-token" } });
    expect(client.post).not.toHaveBeenCalled();
    expect(JSON.parse(lines.join("\n"))).toEqual(body);
  });

  it("shows a recorded OMP session as inspection-only before a compatible snapshot exists", async () => {
    const data = { ok: true, snapshotId: null, histories: [], recordedHistories: [{ historySessionId, resumeType: "omp_tui_session_file" }] };
    const client = { get: vi.fn(async () => ({ status: 200, data })), post: vi.fn() };
    expect(await run([], client, lifecycleDeps(), false)).toEqual(["Current snapshot: none", "No eligible captured histories.",
      `${historySessionId}  omp_tui_session_file  recorded session (inspection only)`]);
    expect(client.post).not.toHaveBeenCalled();
  });

  it("sends both exact references back for server validation", async () => {
    const body = { ok: true, snapshotId, history: { historySessionId }, eligibleForAttempt: true, mutated: false };
    const client = { get: vi.fn(), post: vi.fn(async () => ({ status: 200, data: body })) };
    const lines = await run(["--snapshot-id", snapshotId, "--history-session-id", historySessionId], client);
    expect(client.post).toHaveBeenCalledWith(`/api/startup/${rigId}/nodes/${nodeId}/history/validate`,
      { snapshotId, historySessionId }, { headers: { Authorization: "Bearer test-terminal-token" } });
    // The only read is the rig list, for the name lookup.
    expect(client.get.mock.calls).toEqual([["/api/rigs/summary?includeArchived=true"]]);
    expect(JSON.parse(lines.join("\n"))).toEqual(body);
  });

  it("refuses an incomplete reference without a request", async () => {
    const client = { get: vi.fn(), post: vi.fn() };
    await run(["--snapshot-id", snapshotId], client);
    expect(client.get).not.toHaveBeenCalled(); expect(client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("inspection preserves a stale daemon state even with a clean shutdown receipt", async () => {
    const lifecycle = lifecycleDeps();
    const receipt = join(dirname(STATE_FILE), DAEMON_SHUTDOWN_RECEIPT);
    lifecycle.isProcessAlive = vi.fn(() => false);
    lifecycle.exists = vi.fn(path => path === STATE_FILE || path === receipt);
    lifecycle.readFile = vi.fn(path => path === STATE_FILE
      ? JSON.stringify({ pid: 123, port: 7433, db: "fixture.sqlite", startedAt: "2026-10-20T00:00:00Z" })
      : path === receipt ? JSON.stringify({ schema: "openrig.daemon-shutdown/v1", pid: 123,
        startedAt: "2026-10-20T00:00:00Z", completedAt: "2026-10-20T00:00:01Z",
        phase: "complete", outcome: "clean", failures: [] }) : null);
    const client = { get: vi.fn(), post: vi.fn() };
    await run([], client, lifecycle);
    expect(lifecycle.removeFile).not.toHaveBeenCalled();
    expect(client.get).not.toHaveBeenCalled();
    expect((await getDaemonStatus(lifecycle)).state).toBe("stale");
    expect(lifecycle.removeFile).toHaveBeenCalledWith(STATE_FILE);
  });
});
