// rig ps --nodes names running seats whose rig command isn't the daemon's: one line per stale or broken seat under the
// table, one line counting the unknown ones, and the served state in the compact JSON. A current seat adds nothing.
import { afterEach, describe, expect, it, vi } from "vitest";
import { compactNodeProjection, psCommand, seatRigLines, type NodeEntry, type PsDeps } from "../src/commands/ps.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import type { RunCrossHostCommandOpts } from "../src/cross-host-executor.js";
import type { SeatRigState } from "../src/lib/seat-rig-cli.js";

const OLD = "/opt/openrig/0.7.27/lib/node_modules/@openrig/cli/dist/index.js";
const NEW = "/opt/openrig/0.8.4/lib/node_modules/@openrig/cli/dist/index.js";
const NEXT = `rig seat restart 'dev.worker@team' --keep-conversation --reason "<why>" --restart-anyway`;

function node(session: string, seatRig?: SeatRigState): NodeEntry {
  return {
    rigId: "rig-1", rigName: "team", logicalId: `dev.${session}`, podId: null, canonicalSessionName: `${session}@team`, nodeKind: "agent",
    runtime: "claude-code", model: null, sessionStatus: "running", startupStatus: "ready", restoreOutcome: "n-a", lifecycleState: "running",
    tmuxAttachCommand: null, resumeCommand: null, latestError: null, ...(seatRig ? { seatRig } : {}),
  };
}

const stale: SeatRigState = { state: "stale", seatCli: OLD, seatVersion: "0.7.27", daemonCli: NEW, daemonVersion: "0.8.4", nextStep: NEXT };
const broken: SeatRigState = { state: "broken", seatCli: OLD, why: `its rig link points to ${OLD}, which no longer exists`, daemonCli: NEW, daemonVersion: null, nextStep: NEXT };
const unknown: SeatRigState = { state: "unknown", cause: "not_recorded", why: "no launch record says which rig command it was given" };
const current: SeatRigState = { state: "current", cli: NEW, version: "0.8.4" };

describe("rig ps --nodes: seats whose rig command isn't the daemon's", () => {
  it("prints one line per stale or broken seat with versions, paths and the next step, and beside them one count for unknown seats", () => {
    expect(seatRigLines([node("worker", stale), node("review", broken), node("lead", current), node("helper", unknown), node("aide", unknown), node("old-daemon")])).toEqual([
      `Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${NEXT}`,
      `Rig command (review@team): broken: its rig link points to ${OLD}, which no longer exists; the daemon's is rig (version unknown) at ${NEW}. Next step: ${NEXT}`,
      "Rig command: unknown for 2 running seats (rig ps reads only what a seat's launch recorded); rig doctor reads them live.",
    ]);
    expect(seatRigLines([node("lead", current), node("old-daemon")])).toEqual([]);
  });

  it("adds --host to a remote seat's restart, so it reaches that host's daemon, and leaves a plain step as it is", () => {
    const plain: SeatRigState = { ...stale, nextStep: "Relaunch this seat so its agent starts with the daemon's rig command." };
    expect(seatRigLines([node("worker", stale), node("review", broken), node("runner", plain), node("lead", current), node("helper", unknown)], "other-host")).toEqual([
      `Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${NEXT} --host 'other-host'`,
      `Rig command (review@team): broken: its rig link points to ${OLD}, which no longer exists; the daemon's is rig (version unknown) at ${NEW}. Next step: ${NEXT} --host 'other-host'`,
      `Rig command (runner@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${plain.nextStep}`,
      "Rig command: unknown for 1 running seat (rig ps reads only what a seat's launch recorded); rig doctor on host other-host reads it live.",
    ]);
    // Read from this machine's daemon, the lines are as before.
    expect(seatRigLines([node("worker", stale)])).toEqual([
      `Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${NEXT}`,
    ]);
  });

  it("prints no count for unknown seats when no seat is stale or broken: no upgrade is under way", () => {
    expect(seatRigLines([node("lead", current), node("helper", unknown), node("aide", unknown)])).toEqual([]);
    expect(seatRigLines([node("helper", unknown)])).toEqual([]);
  });

  it("carries a stale, broken or unknown state in the compact JSON, and leaves a current one to --full", () => {
    const [worker, review, helper, lead, older] = compactNodeProjection([node("worker", stale), node("review", broken), node("helper", unknown), node("lead", current), node("old-daemon")]);
    expect(worker).toMatchObject({ seatRig: stale });
    expect(review).toMatchObject({ seatRig: broken });
    expect(helper).toMatchObject({ seatRig: unknown });
    expect(lead).not.toHaveProperty("seatRig");
    expect(older).not.toHaveProperty("seatRig");
  });
});

// `rig ps --nodes --host <id>` over SSH runs `rig ps --nodes` on that host, and the lines are printed there. The caller passes
// its own id for that host on the remote command line (OPENRIG_VIA_HOST), so a restart step ends in --host <id> there too,
// as it does when the caller reads the host over HTTP.
describe("rig ps --nodes --host over SSH: a restart step names the host", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("passes the caller's id for the host to the rig ps it runs there", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    let options: RunCrossHostCommandOpts | undefined;
    const deps: PsDeps = {
      lifecycleDeps: { exists: () => false } as never,
      clientFactory: (() => ({})) as never,
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-a", transport: "ssh", target: "vm-a.local" }] } }),
      crossHostRun: async (_host, _argv, opts) => {
        options = opts;
        return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 };
      },
    };
    await psCommand(deps).parseAsync(["--host", "vm-a", "--nodes", "--rig", "team"], { from: "user" });
    expect(options?.viaHost).toBe("vm-a");
  });

  it("run with that id, ends each restart step in --host <id> and names the host in the unknown line; without it, as before", async () => {
    const nodes = [node("worker", stale), node("helper", unknown)];
    const deps = {
      lifecycleDeps: { spawn: () => ({ pid: 1, unref() {} }), fetch: async () => ({ ok: true }), kill: () => true, readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port: 1, db: "x", startedAt: "x" }) : null), writeFile() {}, removeFile() {}, exists: (p: string) => p === STATE_FILE, mkdirp() {}, openForAppend: () => 3, isProcessAlive: () => true },
      clientFactory: () => ({
        get: async (path: string) => path.startsWith("/api/ps") ? { status: 200, data: [{ rigId: "rig-1", rigName: "team", name: "team", status: "running" }] }
          : /^\/api\/rigs\/rig-1\/nodes/.test(path) ? { status: 200, data: nodes } : { status: 200, data: [] },
      }),
    } as unknown as PsDeps;
    const printed = async (): Promise<string[]> => {
      const lines: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); });
      try { await psCommand(deps).parseAsync(["--nodes", "-A"], { from: "user" }); } finally { log.mockRestore(); }
      return lines.filter((line) => line.startsWith("Rig command"));
    };
    vi.stubEnv("OPENRIG_VIA_HOST", "vm-a");
    expect(await printed()).toEqual([
      `Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${NEXT} --host 'vm-a'`,
      "Rig command: unknown for 1 running seat (rig ps reads only what a seat's launch recorded); rig doctor on host vm-a reads it live.",
    ]);
    vi.stubEnv("OPENRIG_VIA_HOST", "");
    expect(await printed()).toEqual([
      `Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${NEXT}`,
      "Rig command: unknown for 1 running seat (rig ps reads only what a seat's launch recorded); rig doctor reads it live.",
    ]);
  });
});
