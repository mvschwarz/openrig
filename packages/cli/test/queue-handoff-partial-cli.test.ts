// #4345 item 9: a cross-host handoff whose source was set to canceled, failed or denied while the forward was out answers a
// partial result (409 cross_host_handoff_partial) naming the successor that was made. The CLI prints it as it does the
// duplicate report (a Warning line), exits non-zero, and shows the answer as given: not a handoff receipt, not a failed
// create to retry.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { QueueDeps } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});
vi.mock("../src/local-origin.js", () => ({ readLocalOrigin: () => "host-a" }));

const SOURCE = "qitem-20261203060000-0123456789abcdef";
const SUCCESSOR = "qitem-xh-0123456789abcdef";
const MESSAGE = `vps-b made the successor ${SUCCESSOR}, but qitem ${SOURCE} was changed to canceled after a forward of this handoff toward dev@rig-b had begun, so it stays canceled and was not closed as handed off.`;
const PARTIAL = {
  error: "cross_host_handoff_partial", outcome: "partial", message: MESSAGE, keptState: "canceled", successor: SUCCESSOR,
  source: { qitemId: SOURCE, state: "canceled" }, created: { qitemId: SUCCESSOR, state: "pending" },
  advisories: [{ code: "handoff_source_state_kept", message: MESSAGE }],
};

describe("rig queue handoff to another host: the partial result for a source whose cancel was kept", () => {
  let home: string;
  let stdout: string[];
  let stderr: string[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "queue-handoff-partial-"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_SESSION_NAME", "lead@rig-a");
    fs.writeFileSync(path.join(home, "hosts.yaml"), "hosts:\n  - id: vps-b\n    transport: http\n    url: http://vps-b.example:7433\n");
    stdout = [];
    stderr = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdout.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { stderr.push(a.join(" ")); });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; });
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  async function handoff(verb: string, status: number, data: unknown) {
    const posts: Array<{ path: string; body: unknown }> = [];
    const deps = {
      lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
      clientFactory: () => ({
        baseUrl: "http://localhost:7433",
        senderIdentity: async () => ({ session: "lead@rig-a", originUnknown: false }),
        get: vi.fn(async (p: string) => (p === "/healthz" ? { status: 200, data: { selfHostId: "host-a" } } : { status: 404, data: {} })),
        post: vi.fn(async (p: string, body: unknown) => { posts.push({ path: p, body }); return { status, data }; }),
      }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
    } satisfies QueueDeps;
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "queue", verb, SOURCE, "--to", "dev@rig-b@vps-b", "--summary", "s", "--body", "b", "--json"]);
    return posts;
  }

  it.each(["handoff", "handoff-and-complete"])("%s prints the notice as a warning, shows the answer as given, and exits non-zero", async (verb) => {
    const posts = await handoff(verb, 409, PARTIAL);
    expect(posts).toHaveLength(1);
    expect(stderr.join("\n")).toContain(`Warning: ${MESSAGE}`);
    const shown = JSON.parse(stdout.join("\n")) as Record<string, unknown>;
    expect(shown).toMatchObject({ error: "cross_host_handoff_partial", outcome: "partial", keptState: "canceled", successor: SUCCESSOR });
    expect(shown).not.toHaveProperty("closed");
    expect(process.exitCode).toBe(1);
  });

  it("the warning is printed once, and a successful handoff prints none", async () => {
    await handoff("handoff", 409, PARTIAL);
    expect(stderr.filter((line) => line.includes("after a forward of this handoff"))).toHaveLength(1);
    stderr.length = 0;
    stdout.length = 0;
    process.exitCode = undefined;
    await handoff("handoff", 201, { closed: { qitemId: SOURCE, state: "handed-off" }, created: { qitemId: SUCCESSOR }, handoffScopeCheckAcknowledged: true });
    expect(stderr.join("\n")).not.toContain("after a forward of this handoff");
    expect(process.exitCode ?? 0).toBe(0);
  });

  // An earlier handoff of the same source delivered a successor and left the source in its state: a handoff to another seat
  // that proceeds says so, with the earlier destination and successor, in the report a person reads.
  const EARLIER = "An earlier handoff of " + SOURCE + " to dev@rig-b on vps-b delivered the successor " + SUCCESSOR + " there. " + SOURCE + " read canceled when this was checked and was not closed as handed off. Check on vps-b whether that successor is still wanted.";
  const EARLIER_ADVISORY = { code: "earlier_handoff_not_completed", toSession: "dev@rig-b", hostId: "vps-b", successor: SUCCESSOR, message: EARLIER };

  it("a handoff to another seat that proceeded prints what the earlier handoff delivered, once, and keeps the receipt as given", async () => {
    await handoff("handoff", 201, { closed: { qitemId: SOURCE, state: "handed-off" }, created: { qitemId: "qitem-xh-fedcba9876543210" }, advisories: [EARLIER_ADVISORY] });
    expect(stderr.filter((line) => line.includes(EARLIER))).toHaveLength(1);
    expect(stderr.join("\n")).toContain("Warning: " + EARLIER);
  });

  it("the report is printed when the handoff is refused too", async () => {
    await handoff("handoff", 409, { ...PARTIAL, advisories: [...PARTIAL.advisories, EARLIER_ADVISORY] });
    expect(stderr.filter((line) => line.includes(EARLIER))).toHaveLength(1);
    expect(stderr.filter((line) => line.includes("after a forward of this handoff"))).toHaveLength(1);
  });
});
