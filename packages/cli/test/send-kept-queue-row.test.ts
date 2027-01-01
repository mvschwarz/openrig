// #5108: a plain `rig send` refused at an approval prompt before anything was typed comes back kept as a queue row. The
// CLI says it was kept and not typed, never that it was delivered, and doesn't fail the send. The daemon is a fake.
import { describe, it, expect, vi } from "vitest";
import { Command } from "commander";
import { sendCommand } from "../src/commands/send.js";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function lifecycleDeps(): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => p === STATE_FILE
      ? JSON.stringify({ pid: 123, port: 7433, db: "test.sqlite", startedAt: "2026-04-20T00:00:00Z" } as DaemonState) : null),
    writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn((p: string) => p === STATE_FILE), mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
  };
}

async function send(answer: { status: number; data: unknown }, flags: string[] = []) {
  const requests: string[] = [];
  const stderr: string[] = [];
  const stdout: string[] = [];
  const deps: StatusDeps = {
    lifecycleDeps: lifecycleDeps(),
    clientFactory: () => ({
      get: vi.fn(async (path: string) => { requests.push(`GET ${path}`); return { status: 404, data: {} }; }),
      post: vi.fn(async (path: string) => { requests.push(`POST ${path}`); return answer; }),
    }) as unknown as ReturnType<StatusDeps["clientFactory"]>,
  };
  const program = new Command();
  program.exitOverride();
  program.addCommand(sendCommand(deps));
  const before = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation((...a) => { stdout.push(a.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...a) => { stderr.push(a.join(" ")); });
  try { await program.parseAsync(["node", "rig", "send", ...flags, "dev-impl@my-rig", "please pick up the review"]); }
  finally { vi.restoreAllMocks(); }
  const exitCode = process.exitCode;
  process.exitCode = before;
  return { requests, stderr: stderr.join("\n"), stdout: stdout.join("\n"), exitCode };
}

const WARNING = "'dev-impl@my-rig' is at an interactive prompt (input box busy), so nothing was typed and the prompt was not answered. The message is kept as queue row qitem-kept-1, which the queue delivers at the seat's next turn; kept is not read.";
const QUEUED = { ok: true, sessionName: "dev-impl@my-rig", outcome: "queued", sent: false, verified: false, qitemId: "qitem-kept-1",
  reason: "target_needs_input", warning: WARNING };

describe("rig send kept as a queue row", () => {
  it("says it was kept as a queue row and not typed, in one request, and exits 0", async () => {
    const { requests, stdout, stderr, exitCode } = await send({ status: 200, data: QUEUED });
    expect(requests.filter(r => r.startsWith("POST"))).toEqual(["POST /api/transport/send"]);
    expect(stdout).toBe(`Kept as queue row qitem-kept-1 for dev-impl@my-rig; not typed. ${WARNING}`);
    expect(stdout).not.toMatch(/Sent to|Delivered/);
    expect(stderr).toBe("");
    expect(exitCode).toBeFalsy();
  });

  it("prints the daemon's reply as it is under --json", async () => {
    const { stdout, exitCode } = await send({ status: 200, data: QUEUED }, ["--json"]);
    expect(JSON.parse(stdout)).toEqual(QUEUED);
    expect(exitCode).toBeFalsy();
  });

  it("a send under --verify isn't checked on the pane: nothing was typed there", async () => {
    const { requests, stdout, exitCode } = await send({ status: 200, data: QUEUED }, ["--verify"]);
    expect(requests.filter(r => r.startsWith("POST"))).toEqual(["POST /api/transport/send"]);
    expect(stdout).toBe(`Kept as queue row qitem-kept-1 for dev-impl@my-rig; not typed. ${WARNING}`);
    expect(exitCode).toBeFalsy();
  });
});
