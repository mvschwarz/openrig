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

  // A remote seat's step was made right for this machine once, before every view (--host on an SSH entry, the host to run
  // it on otherwise), so the lines print it as given and add no second --host.
  it("prints a remote seat's restart step as given, with no second --host, and names the host in the unknown line", () => {
    const viaSsh: SeatRigState = { ...stale, nextStep: `${NEXT} --host 'other-host'` };
    const viaHttp: SeatRigState = { ...broken, nextStep: `On host other-host, run: ${NEXT}` };
    const plain: SeatRigState = { ...stale, nextStep: "Relaunch this seat so its agent starts with the daemon's rig command." };
    expect(seatRigLines([node("worker", viaSsh), node("review", viaHttp), node("runner", plain), node("lead", current), node("helper", unknown)], "other-host")).toEqual([
      `Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${NEXT} --host 'other-host'`,
      `Rig command (review@team): broken: its rig link points to ${OLD}, which no longer exists; the daemon's is rig (version unknown) at ${NEW}. Next step: On host other-host, run: ${NEXT}`,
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
    const deps = localDeps([node("worker", stale), node("helper", unknown)]);
    const printed = async (): Promise<string[]> => (await output(deps, ["--nodes", "-A"])).filter((line) => line.startsWith("Rig command"));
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

  it("run with that id, gives the same step in --json, --full and --fields seatRig; without it, the step as served", async () => {
    const deps = localDeps([node("worker", stale), node("helper", unknown)]);
    vi.stubEnv("OPENRIG_VIA_HOST", "vm-a");
    expect(await jsonSteps(deps, ["--nodes", "-A"])).toEqual([`${NEXT} --host 'vm-a'`]);
    vi.stubEnv("OPENRIG_VIA_HOST", "");
    expect(await jsonSteps(deps, ["--nodes", "-A"])).toEqual([NEXT]);
  });
});

// `rig ps --host <id>` through an HTTP entry reads that host's daemon from here. `rig seat restart --host` runs only through an
// SSH entry, so a stale or broken seat's step there names the host to run it on, and every view gives that same step.
describe("rig ps --nodes from another host's daemon: one restart step for every view", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  const ON_HOST = `On host vm-h, run: ${NEXT}`;
  const plain: SeatRigState = { ...stale, nextStep: "Relaunch this seat so its agent starts with the daemon's rig command." };

  it("through an HTTP entry, names the host to run the restart on, in the lines, --json, --full and --fields seatRig", async () => {
    const deps = remoteDeps([node("worker", stale), node("review", broken), node("runner", plain), node("helper", unknown)]);
    const lines = (await output(deps, ["--host", "vm-h", "--nodes", "--rig", "team"])).filter((line) => line.startsWith("Rig command"));
    expect(lines).toEqual([
      `Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${ON_HOST}`,
      `Rig command (review@team): broken: its rig link points to ${OLD}, which no longer exists; the daemon's is rig (version unknown) at ${NEW}. Next step: ${ON_HOST}`,
      `Rig command (runner@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${plain.nextStep}`,
      "Rig command: unknown for 1 running seat (rig ps reads only what a seat's launch recorded); rig doctor on host vm-h reads it live.",
    ]);
    expect(lines.join("\n")).not.toContain("--host");
    expect(await jsonSteps(deps, ["--host", "vm-h", "--nodes", "--rig", "team"])).toEqual([ON_HOST, ON_HOST, plain.nextStep]);
  });

  it("across --all-hosts, gives each host's seat the step for that host, compact and --fields seatRig", async () => {
    const deps = remoteDeps([node("worker", stale), node("runner", plain)]);
    for (const extra of [[], ["--fields", "seatRig"]]) {
      const payload = JSON.parse((await output(deps, ["--all-hosts", "--nodes", "-A", "--json", ...extra])).join("")) as { items: Array<{ seatRig?: { nextStep?: string } }> };
      expect(payload.items.map((item) => item.seatRig?.nextStep)).toEqual([ON_HOST, plain.nextStep]);
    }
  });
});

/** What rig ps writes to stdout, one entry per console.log. */
async function output(deps: PsDeps, argv: string[]): Promise<string[]> {
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); });
  try { await psCommand(deps).parseAsync(argv, { from: "user" }); } finally { log.mockRestore(); }
  return lines;
}

/** Each stale or broken seat's step as --json, --full and --fields seatRig give it (the last in its envelope); they must agree. */
async function jsonSteps(deps: PsDeps, argv: string[]): Promise<string[]> {
  const views: string[][] = [];
  for (const extra of [[], ["--full"], ["--fields", "seatRig"]]) {
    const parsed = JSON.parse((await output(deps, [...argv, "--json", ...extra])).join("")) as Array<{ seatRig?: { nextStep?: string } }>
      | { entries: Array<{ seatRig?: { nextStep?: string } }> };
    const entries = Array.isArray(parsed) ? parsed : parsed.entries;
    views.push(entries.flatMap((entry) => entry.seatRig?.nextStep ? [entry.seatRig.nextStep] : []));
  }
  expect(views[1]).toEqual(views[0]);
  expect(views[2]).toEqual(views[0]);
  return views[0]!;
}

/** This machine's daemon, serving one rig, `team`, with these seats. */
function localDeps(nodes: NodeEntry[]): PsDeps {
  return {
    lifecycleDeps: { spawn: () => ({ pid: 1, unref() {} }), fetch: async () => ({ ok: true }), kill: () => true, readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port: 1, db: "x", startedAt: "x" }) : null), writeFile() {}, removeFile() {}, exists: (p: string) => p === STATE_FILE, mkdirp() {}, openForAppend: () => 3, isProcessAlive: () => true },
    clientFactory: () => nodesClient(nodes),
  } as unknown as PsDeps;
}

/** One registered host, vm-h, reached over HTTP, whose daemon serves one rig, `team`, with these seats. */
function remoteDeps(nodes: NodeEntry[]): PsDeps {
  return {
    lifecycleDeps: {} as PsDeps["lifecycleDeps"],
    clientFactory: () => nodesClient(nodes),
    hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-h", transport: "http", url: "http://vm-h.local:7433" }] } }),
  } as unknown as PsDeps;
}

function nodesClient(nodes: NodeEntry[]) {
  return {
    get: async (path: string) => path.startsWith("/api/ps") ? { status: 200, data: [{ rigId: "rig-1", rigName: "team", name: "team", status: "running" }] }
      : /^\/api\/rigs\/rig-1\/nodes/.test(path) ? { status: 200, data: nodes } : { status: 200, data: [] },
  };
}
