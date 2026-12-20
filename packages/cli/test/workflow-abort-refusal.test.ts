import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowDeps } from "../src/commands/workflow.js";
import { createProgram } from "../src/index.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

const REFUSED = {
  error: "instance_version_conflict",
  message: "workflow instance wf-1 advanced concurrently",
  instanceId: "wf-1",
  expectedVersion: 3,
  actualVersion: 4,
  committedState: { status: "active", version: 4, livePackets: [], unresolvedFailures: [] },
  nextAction: { action: "inspect", command: "rig workflow show wf-1" },
  ownerNotice: { state: "created", qitemId: "qitem-workflow-refusal-abc", ownerSession: "lead@demo", message: "Notice qitem-workflow-refusal-abc sent to lead@demo, the owner this workflow's exception routing names." },
};

function deps(response: { status: number; data: unknown }): WorkflowDeps {
  return {
    lifecycleDeps: {} as WorkflowDeps["lifecycleDeps"],
    clientFactory: () => ({ post: vi.fn(async () => response) }) as unknown as ReturnType<WorkflowDeps["clientFactory"]>,
  };
}

describe("rig workflow operations, refused on a known instance", () => {
  let stdout: string[];
  let stderr: string[];

  beforeEach(() => {
    stdout = [];
    stderr = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdout.push(a.join(" ")); });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; });
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  async function run(response: { status: number; data: unknown }, json = false,
    args: string[] = ["workflow", "abort", "wf-1", "--reason", "stop"]) {
    const program = createProgram({ workflowDeps: deps(response) });
    program.exitOverride();
    await program.parseAsync(["node", "rig", ...args, ...(json ? ["--json"] : [])]);
  }

  it("still reads as a refusal, and says what the instance is, whether its owner was told, and what to do next", async () => {
    await run({ status: 409, data: REFUSED });
    expect(process.exitCode).toBe(1);
    const text = stderr.join("");
    expect(text).toContain("A concurrent writer advanced the instance first");
    expect(text).toContain("Instance as committed: active (version 4); the refused request did not change it.");
    expect(text).toContain(`Owner notice: ${REFUSED.ownerNotice.message}`);
    expect(text).toContain("Next: rig workflow show wf-1");
    expect(stdout.join("\n")).not.toContain("Aborted workflow");
  });

  it("names an owner nobody could resolve", async () => {
    const message = "No owner notice was created: no owner could be resolved for this instance, and no recipient was invented. Why: no person is registered.";
    await run({ status: 409, data: { ...REFUSED, ownerNotice: { state: "owner_unresolved", message } } });
    expect(stderr.join("")).toContain(`Owner notice: ${message}`);
  });

  it("a refused route says the same, beside the raw refusal it doesn't otherwise describe", async () => {
    const body = { ...REFUSED, error: "qitem_fenced", message: "fenced: awaiting reconciliation",
      nextAction: { action: "project", command: "rig workflow project --instance wf-1 --current-packet q-1 --exit <handoff|waiting|done|failed>" } };
    await run({ status: 500, data: body }, false, ["workflow", "route", "wf-1", "--to", "next@demo"]);
    expect(process.exitCode).toBe(2);
    expect(stdout.join("\n")).toContain('"error": "qitem_fenced"');
    const text = stderr.join("");
    expect(text).toContain(`Owner notice: ${REFUSED.ownerNotice.message}`);
    expect(text).toContain(`Next: ${body.nextAction.command}`);
    expect(stdout.join("\n")).not.toContain("Re-routed step");
  });

  it("keeps --json as the daemon's body and adds nothing to stderr", async () => {
    await run({ status: 409, data: REFUSED }, true);
    expect(JSON.parse(stdout.join(""))).toEqual(REFUSED);
    expect(stderr.join("")).not.toContain("Owner notice");
  });
});
