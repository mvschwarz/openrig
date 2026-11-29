// `rig ps --nodes` skips a rig whose seats it can't read and warns on stderr. That's a partial result, not an empty
// rig: it exits 3, as a failed host does for --all-hosts, and --json names the skipped rig, so a script reading the
// output doesn't take the rest for the whole fleet. A rig-list failure stays exit 2, and a full read stays 0.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { psCommand } from "../src/commands/ps.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { DaemonResponseError } from "../src/client.js";

const RIGS = [
  { rigId: "rA", rigName: "alpha", name: "alpha", status: "running" },
  { rigId: "rB", rigName: "beta", name: "beta", status: "running" },
];
const NODE = { rigId: "rA", rigName: "alpha", logicalId: "dev.impl", canonicalSessionName: "dev-impl@alpha", lifecycleState: "running", sessionStatus: "running", agentActivity: null, hasAssignedWork: false, pendingWorkCount: 0 };
const NODE_B = { ...NODE, rigId: "rB", rigName: "beta", canonicalSessionName: "dev-impl@beta" };

let rigListStatus: number;
let failingRigs: Set<string>;
let throwingRigs: Set<string>;
let nodeReads: string[];

function deps(): unknown {
  return {
    lifecycleDeps: { spawn: () => ({ pid: 1, unref() {} }), fetch: async () => ({ ok: true }), kill: () => true, readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port: 1, db: "x", startedAt: "x" }) : null), writeFile() {}, removeFile() {}, exists: (p: string) => p === STATE_FILE, mkdirp() {}, openForAppend: () => 3, isProcessAlive: () => true },
    clientFactory: () => ({
      get: async (path: string) => {
        if (path.startsWith("/api/ps")) return rigListStatus < 400 ? { status: 200, data: RIGS } : { status: rigListStatus, data: { error: "busy" } };
        const rig = /^\/api\/rigs\/([^/]+)\/nodes/.exec(path)?.[1];
        if (rig) nodeReads.push(rig);
        if (rig && throwingRigs.has(rig)) throw new DaemonResponseError(503, "<html>busy</html>");
        if (rig && failingRigs.has(rig)) return { status: 503, data: { error: "busy" } };
        if (rig === "rA") return { status: 200, data: [NODE] };
        if (rig === "rB") return { status: 200, data: [NODE_B] };
        if (rig) return { status: 200, data: [] };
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

describe("rig ps --nodes: a rig whose seats couldn't be read", () => {
  let savedSession: string | undefined;
  beforeEach(() => {
    savedSession = process.env.OPENRIG_SESSION_NAME;
    delete process.env.OPENRIG_SESSION_NAME;
    rigListStatus = 200;
    failingRigs = new Set();
    throwingRigs = new Set();
    nodeReads = [];
  });
  afterEach(() => {
    if (savedSession !== undefined) process.env.OPENRIG_SESSION_NAME = savedSession;
  });

  it("exits 3 and keeps the warning, with the other rig's seats still listed", async () => {
    failingRigs.add("rB");
    const { out, err, exitCode } = await run(["--nodes", "-A"]);
    expect(exitCode).toBe(3);
    expect(err).toContain('Warning: failed to fetch nodes for rig "beta" (HTTP 503). List rigs with: rig ps');
    expect(out).toContain("dev-impl@alpha");
  });

  it("with --json, gives the envelope with the skipped rig named, and exits 3", async () => {
    failingRigs.add("rB");
    const { out, exitCode } = await run(["--nodes", "-A", "--json"]);
    expect(exitCode).toBe(3);
    const parsed = JSON.parse(out);
    expect(parsed.skippedRigs).toEqual([{ rigId: "rB", rigName: "beta", error: "HTTP 503" }]);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].canonicalSessionName).toBe("dev-impl@alpha");
    expect(parsed.totalNodes).toBe(1);
  });

  it("with --summary --json, the summary names the skipped rig, and exits 3", async () => {
    failingRigs.add("rB");
    const { out, exitCode } = await run(["--nodes", "-A", "--summary", "--json"]);
    expect(exitCode).toBe(3);
    const parsed = JSON.parse(out);
    expect(parsed.totalNodes).toBe(1);
    expect(parsed.skippedRigs).toEqual([{ rigId: "rB", rigName: "beta", error: "HTTP 503" }]);
  });

  it("names the one rig asked for with --rig when its seats couldn't be read", async () => {
    failingRigs.add("rB");
    const { out, exitCode } = await run(["--nodes", "--rig", "beta", "--json"]);
    expect(exitCode).toBe(3);
    const parsed = JSON.parse(out);
    expect(parsed.entries).toEqual([]);
    expect(parsed.skippedRigs).toEqual([{ rigId: "rB", rigName: "beta", error: "HTTP 503" }]);
  });

  it("every rig read: exits 0, and --json is the bare array as before", async () => {
    const human = await run(["--nodes", "-A"]);
    expect(human.exitCode).toBeUndefined();
    expect(human.err).not.toContain("Warning: failed to fetch nodes");
    const json = await run(["--nodes", "-A", "--json"]);
    expect(json.exitCode).toBeUndefined();
    const parsed = JSON.parse(json.out);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    const summary = await run(["--nodes", "-A", "--summary", "--json"]);
    expect(summary.exitCode).toBeUndefined();
    expect(JSON.parse(summary.out).skippedRigs).toBeUndefined();
  });

  it("a read that throws is skipped the same way: the warning, exit 3, and the later rig is still read", async () => {
    throwingRigs.add("rA");
    const { out, err, exitCode } = await run(["--nodes", "-A", "--json"]);
    expect(exitCode).toBe(3);
    expect(err).toContain('Warning: failed to fetch nodes for rig "alpha" (The daemon returned an unreadable response (HTTP 503)). List rigs with: rig ps');
    expect(nodeReads).toEqual(["rA", "rB"]);
    const parsed = JSON.parse(out);
    expect(parsed.skippedRigs).toEqual([{ rigId: "rA", rigName: "alpha", error: "The daemon returned an unreadable response (HTTP 503)" }]);
    expect(parsed.entries.map((n: { canonicalSessionName: string }) => n.canonicalSessionName)).toEqual(["dev-impl@beta"]);
  });

  it("a failed rig-list fetch still exits 2", async () => {
    rigListStatus = 503;
    const { err, exitCode } = await run(["--nodes", "-A"]);
    expect(exitCode).toBe(2);
    expect(err).toContain("Failed to fetch rig list from daemon (HTTP 503)");
  });
});
