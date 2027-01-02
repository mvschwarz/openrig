import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";

vi.mock("../src/daemon-lifecycle.js", async () => ({
  ...await vi.importActual("../src/daemon-lifecycle.js"),
  getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, port: 7433 })),
  getDaemonUrl: vi.fn(() => "http://selected-daemon:7433"),
}));

function makeDeps(response: { status: number; data: unknown }, selfHostId = "host-alpha") {
  const calls: Array<{ path: string; options?: unknown }> = [];
  const client = {
    baseUrl: "http://selected-daemon:7433",
    get: vi.fn(async (path: string, options?: unknown) => {
      calls.push({ path, options });
      if (path === "/healthz") return { status: 200, data: { selfHostId } };
      return response;
    }),
    post: vi.fn(async (path: string) => {
      calls.push({ path });
      return response;
    }),
  };
  const deps: QueueDeps = {
    lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
    clientFactory: () => client as unknown as ReturnType<QueueDeps["clientFactory"]>,
  };
  return { deps, calls };
}

let output: string[];
beforeEach(() => {
  vi.stubEnv("OPENRIG_SESSION_NAME", "seat@rig");
  output = [];
  vi.spyOn(console, "log").mockImplementation((...args) => output.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  process.exitCode = undefined;
});
afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("rig queue show short id support (#5607)", () => {
  it("sends allowShortId=1 for 6+ hex ids and uses the resolved full qitemId in follow-up commands", async () => {
    const fullId = "qitem-20261226120000-58194915";
    const { deps, calls } = makeDeps({
      status: 200,
      data: {
        qitemId: fullId,
        state: "pending",
        body: "x".repeat(2000),
      },
    });

    await queueCommand(deps).parseAsync(["node", "rig", "show", "581949", "--json"]);
    expect(calls[0]?.path).toBe("/api/queue/581949?allowShortId=1");
    const parsed = JSON.parse(output.join("\n")) as {
      qitemId: string;
      body: string;
      readView: { fullCommand: string };
    };
    expect(parsed.qitemId).toBe(fullId);
    expect(parsed.readView.fullCommand).toBe(`rig queue show '${fullId}' --full --json`);
    expect(parsed.body).toContain(`rig queue show '${fullId}' --full`);
  });

  it("prints ambiguous candidates and exits non-zero on 409 qitem_id_ambiguous", async () => {
    const payload = {
      error: "qitem_id_ambiguous",
      shortId: "aabbcc",
      totalMatches: 12,
      hasMore: true,
      qitemIds: ["qitem-1-aabbcc01", "qitem-2-aabbcc02"],
      message: "Short id \"aabbcc\" matches 12 queue items on this host (showing 2; and 10 more): qitem-1-aabbcc01, qitem-2-aabbcc02. Pass a full qitemId.",
    };
    const { deps } = makeDeps({ status: 409, data: payload });

    await queueCommand(deps).parseAsync(["node", "rig", "show", "aabbcc", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(output.join("\n"))).toEqual(payload);
  });

  it("explains no local short-id match before suggesting another host when daemon checked short ids", async () => {
    const { deps } = makeDeps({
      status: 404,
      data: { error: "qitem_not_found", shortIdChecked: true },
    });

    await queueCommand(deps).parseAsync(["node", "rig", "show", "58194915", "--json"]);
    expect(process.exitCode).toBe(1);
    const hint = (JSON.parse(output.join("\n")) as { hint: string }).hint;
    const leadIdx = hint.indexOf(`Queue item "58194915" was not found on daemon "host-alpha".`);
    const localIdx = hint.indexOf(`No local queue item matched short id "58194915"`);
    const hostIdx = hint.indexOf("If it came from another host");
    expect(leadIdx).toBe(0);
    expect(localIdx).toBeGreaterThan(leadIdx);
    expect(hostIdx).toBeGreaterThan(localIdx);
  });

  it("explains when an older daemon did not check short id prefixes before suggesting another host", async () => {
    const { deps } = makeDeps({
      status: 404,
      data: { error: "qitem_not_found" },
    });

    await queueCommand(deps).parseAsync(["node", "rig", "show", "58194915", "--json"]);
    expect(process.exitCode).toBe(1);
    const hint = (JSON.parse(output.join("\n")) as { hint: string }).hint;
    const unsupportedIdx = hint.indexOf("did not check short id prefixes");
    const hostIdx = hint.indexOf("If it came from another host");
    expect(unsupportedIdx).toBeGreaterThan(0);
    expect(hostIdx).toBeGreaterThan(unsupportedIdx);
  });

  it("does not send allowShortId=1 for <6 hex ids and explains the minimum length before suggesting another host", async () => {
    const { deps, calls } = makeDeps({
      status: 404,
      data: { error: "qitem_not_found" },
    });

    await queueCommand(deps).parseAsync(["node", "rig", "show", "5819", "--json"]);
    expect(calls[0]?.path).toBe("/api/queue/5819");
    expect(process.exitCode).toBe(1);
    const hint = (JSON.parse(output.join("\n")) as { hint: string }).hint;
    const minLenIdx = hint.indexOf("at least 6 hex characters");
    const hostIdx = hint.indexOf("If it came from another host");
    expect(minLenIdx).toBeGreaterThan(0);
    expect(hostIdx).toBeGreaterThan(minLenIdx);
  });
});
