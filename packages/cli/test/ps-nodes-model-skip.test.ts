// `rig ps --nodes` asks the daemon to skip the model observation (?model=false) only when --json --fields can't show it.
import { describe, it, expect, beforeEach } from "vitest";
import { psCommand } from "../src/commands/ps.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";

const RIGS = [{ rigId: "id-r0", rigName: "r0", name: "r0", status: "running" }];
const NODE = { rigId: "id-r0", rigName: "r0", logicalId: "dev.impl", canonicalSessionName: "dev-impl@r0", lifecycleState: "running", sessionStatus: "running", agentActivity: null, hasAssignedWork: false, pendingWorkCount: 0 };

let paths: string[];

function deps(): unknown {
  return {
    lifecycleDeps: { spawn: () => ({ pid: 1, unref() {} }), fetch: async () => ({ ok: true }), kill: () => true, readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port: 1, db: "x", startedAt: "x" }) : null), writeFile() {}, removeFile() {}, exists: (p: string) => p === STATE_FILE, mkdirp() {}, openForAppend: () => 3, isProcessAlive: () => true },
    clientFactory: () => ({
      get: async (path: string) => {
        if (path.startsWith("/api/ps")) return { status: 200, data: RIGS };
        if (path.startsWith("/api/rigs/id-r0/nodes")) { paths.push(path); return { status: 200, data: [NODE] }; }
        return { status: 200, data: [] };
      },
    }),
  };
}

async function run(args: string[]): Promise<{ out: string; err: string; exitCode: number | string | undefined }> {
  const out: string[] = [], err: string[] = [];
  const ol = console.log, oe = console.error;
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { err.push(a.join(" ")); };
  process.exitCode = undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await psCommand(deps() as any).parseAsync(["node", "rig", ...args]);
    return { out: out.join("\n"), err: err.join("\n"), exitCode: process.exitCode };
  } finally {
    console.log = ol; console.error = oe;
    process.exitCode = undefined;
  }
}

describe("rig ps --nodes: when the daemon is told to skip the model observation", () => {
  beforeEach(() => { paths = []; });
  const queryOf = async (args: string[]) => { paths = []; await run(["--nodes", "--rig", "r0", ...args]); return paths[0].split("?")[1] ?? ""; };

  it("asks model=false only for --json --fields without modelObservation", async () => {
    expect(await queryOf(["--json", "--fields", "rigName,canonicalSessionName"])).toBe("model=false");
  });
  it("keeps full=true with --full", async () => {
    expect(await queryOf(["--json", "--full", "--fields", "rigName"])).toBe("full=true&model=false");
  });
  it("asks for the observation when modelObservation is a requested field", async () => {
    expect(await queryOf(["--json", "--fields", "rigName,modelObservation"])).toBe("");
    expect(await queryOf(["--json", "--full", "--fields", "modelObservation"])).toBe("full=true");
  });
  it("asks for the observation without --json: the table prints model lines from the full rows", async () => {
    expect(await queryOf(["--fields", "rigName"])).toBe("");
  });
  it("asks for everything without --fields", async () => {
    expect(await queryOf(["--json"])).toBe("");
    expect(await queryOf(["--json", "--full"])).toBe("full=true");
    expect(await queryOf([])).toBe("");
  });
});

