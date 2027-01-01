// #4716 follow-up: `rig remove` and `rig shrink` tell a person which edited skill files the removed seats kept, and why
// a seat's storage was kept whole, the way `rig down` says it. keptSkills holds paths; skillWarnings holds the reasons.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type DaemonState } from "../src/daemon-lifecycle.js";
import { removeCommand } from "../src/commands/remove.js";
import { shrinkCommand } from "../src/commands/shrink.js";
import { printKeptSkills } from "../src/commands/kept-skills-output.js";
import type { StatusDeps } from "../src/commands/status.js";

const KEPT_HEADER = "Kept 1 team skill file(s) in the seats' own storage:";
const EDITED = "/tmp/openrig-test/state/seats/rig-1/dev.impl/claude-code/skills/queue-handoff/SKILL.md";
const HELD = "Seat skills for crew.b kept: its consumer isn't confirmed stopped (/tmp/openrig-test/state/seats/rig-1/crew.b)";

const RESPONSES: Record<string, unknown> = {
  "DELETE /api/rigs/rig-1/nodes/dev.impl": {
    ok: true, rigId: "rig-1", nodeId: "node-1", logicalId: "dev.impl", sessionsKilled: 1, reroutedQitemIds: [],
    keptSkills: [EDITED],
  },
  "DELETE /api/rigs/rig-1/nodes/crew.b": {
    ok: true, rigId: "rig-1", nodeId: "node-2", logicalId: "crew.b", sessionsKilled: 0, reroutedQitemIds: [],
    skillWarnings: [HELD],
  },
  "DELETE /api/rigs/rig-1/nodes/dev.clean": {
    ok: true, rigId: "rig-1", nodeId: "node-3", logicalId: "dev.clean", sessionsKilled: 1, reroutedQitemIds: [],
  },
  "DELETE /api/rigs/rig-1/pods/crew": {
    ok: true, status: "ok", rigId: "rig-1", podId: "pod-1", namespace: "crew",
    removedLogicalIds: ["crew.a", "crew.b"], sessionsKilled: 1, reroutedQitemIds: [],
    nodes: [
      { logicalId: "crew.a", nodeId: "node-4", status: "removed", sessionsKilled: 1, keptSkills: [EDITED] },
      { logicalId: "crew.b", nodeId: "node-5", status: "removed", sessionsKilled: 0, skillWarnings: [HELD] },
    ],
  },
  "DELETE /api/rigs/rig-1/pods/half": {
    ok: true, status: "partial", rigId: "rig-1", podId: "pod-2", namespace: "half",
    removedLogicalIds: ["half.a"], sessionsKilled: 1, reroutedQitemIds: [],
    nodes: [
      { logicalId: "half.a", nodeId: "node-6", status: "removed", sessionsKilled: 1, keptSkills: [EDITED] },
      { logicalId: "half.b", nodeId: "node-7", status: "failed", sessionsKilled: 0, error: "kill failed" },
    ],
  },
};

describe("remove/shrink human output names kept skill files and why", () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const body = RESPONSES[`${req.method} ${req.url}`];
      res.writeHead(body ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body ?? { error: "not found" }));
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => { server.close(); });

  function deps(): StatusDeps {
    return {
      lifecycleDeps: {
        spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
        fetch: vi.fn(async () => ({ ok: true })),
        kill: vi.fn(() => true),
        readFile: vi.fn((p: string) => p === STATE_FILE
          ? JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-09-30T00:00:00Z" } as DaemonState)
          : null),
        writeFile: vi.fn(),
        removeFile: vi.fn(),
        exists: vi.fn((p: string) => p === STATE_FILE),
        mkdirp: vi.fn(),
        openForAppend: vi.fn(() => 3),
        isProcessAlive: vi.fn(() => true),
      },
      clientFactory: () => new DaemonClient(`http://127.0.0.1:${port}`),
    };
  }

  async function run(command: Command, args: string[]): Promise<{ out: string[]; err: string[]; exitCode: number | undefined }> {
    const out: string[] = [];
    const err: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.join(" ")); });
    process.exitCode = undefined;
    const program = new Command();
    program.exitOverride();
    program.addCommand(command);
    try {
      await program.parseAsync(["node", "rig", ...args]);
      return { out, err, exitCode: process.exitCode };
    } finally {
      log.mockRestore();
      error.mockRestore();
      process.exitCode = undefined;
    }
  }

  it("remove lists the kept file with rig down's words", async () => {
    const { out, exitCode } = await run(removeCommand(deps()), ["remove", "rig-1", "dev.impl"]);
    expect(exitCode).toBeUndefined();
    expect(out).toContain(KEPT_HEADER);
    expect(out).toContain(`  ${EDITED}`);
  });

  it("remove says why a seat's skills were kept whole, as a warning", async () => {
    const { out, err, exitCode } = await run(removeCommand(deps()), ["remove", "rig-1", "crew.b"]);
    expect(exitCode).toBeUndefined();
    expect(err).toContain(`  warning: ${HELD}`);
    expect(out.some((line) => line.startsWith("Kept "))).toBe(false);
  });

  it("control: remove with nothing kept prints neither", async () => {
    const { out, err } = await run(removeCommand(deps()), ["remove", "rig-1", "dev.clean"]);
    expect(out).toEqual(["Removed node dev.clean from rig rig-1 (1 session killed)"]);
    expect(err).toEqual([]);
  });

  it("shrink lists the members' kept files and warnings", async () => {
    const { out, err, exitCode } = await run(shrinkCommand(deps()), ["shrink", "rig-1", "crew"]);
    expect(exitCode).toBeUndefined();
    expect(out).toContain(KEPT_HEADER);
    expect(out).toContain(`  ${EDITED}`);
    expect(err).toContain(`  warning: ${HELD}`);
  });

  it("a partial shrink still lists what its removed members kept", async () => {
    const { out, exitCode } = await run(shrinkCommand(deps()), ["shrink", "rig-1", "half"]);
    expect(exitCode).toBe(1);
    expect(out).toContain(KEPT_HEADER);
    expect(out).toContain(`  ${EDITED}`);
  });
});

describe("printKeptSkills says what was kept, not why", () => {
  it("doesn't call a kept file edited: an older daemon's list also holds an unedited copy whose source changed", () => {
    // As a daemon from before the kept list was split sends it: an unedited OpenRig copy kept because its source changed.
    const stale = "/tmp/openrig-test/state/seats/rig-1/dev.impl/claude-code/skills/tdd/SKILL.md";
    const lines: string[] = [];
    printKeptSkills([stale], (line) => lines.push(line));
    expect(lines).toEqual(["Kept 1 team skill file(s) in the seats' own storage:", `  ${stale}`]);
    expect(lines.join("\n")).not.toMatch(/edited|not recorded/);
  });
});
