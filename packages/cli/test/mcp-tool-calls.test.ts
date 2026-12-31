// rig mcp serve counts each tool call: its tool, the profile it was listed under, and how it ended ("" when it worked, else
// its refusal code). Counts only: no arguments, bodies, callers or ids. The daemon keeps them; rig mcp calls reads them.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DaemonClient } from "../src/client.js";
import { mcpCommand } from "../src/commands/mcp.js";
import * as lifecycle from "../src/daemon-lifecycle.js";
import { createMcpServer, toolCallCode, toolCallReporter, type McpToolCall } from "../src/mcp-server.js";
import type { StatusDeps } from "../src/commands/status.js";

async function serve(options: Parameters<typeof createMcpServer>[1], get = vi.fn(async () => ({ status: 200, data: { status: "ok" } }))) {
  const daemon = new DaemonClient("http://127.0.0.1:9");
  vi.spyOn(daemon, "get").mockImplementation(get as never);
  const post = vi.spyOn(daemon, "post").mockResolvedValue({ status: 500, data: {} } as never);
  const server = createMcpServer(daemon, options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "counts", version: "1.0.0" });
  await server.connect(b); await client.connect(a);
  return { client, post, close: async () => { await client.close(); await server.close(); } };
}

describe("counting MCP tool calls", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("a call's code is empty when it worked, else its own refusal code, else error", () => {
    expect(toolCallCode({ content: [] })).toBe("");
    expect(toolCallCode({ isError: true, structuredContent: { code: "answer_conversation_refused" } })).toBe("answer_conversation_refused");
    expect(toolCallCode({ isError: true, content: [] })).toBe("error");
    expect(toolCallCode({ isError: true, structuredContent: { code: "Not A Code With Spaces" } })).toBe("error");
  });

  it("counts each call once with its tool, profile and outcome, and nothing else", async () => {
    const calls: McpToolCall[] = [];
    const { client, post, close } = await serve({ countToolCall: (call) => calls.push(call) });
    expect((await client.callTool({ name: "rig_status", arguments: {} })).isError).toBeFalsy();
    await client.callTool({ name: "rig_queue_create", arguments: { destination: "lead@team", body: "secret task body", lateAnswer: true } });
    expect(calls).toEqual([
      { tool: "rig_status", profile: "full", code: "" },
      { tool: "rig_queue_create", profile: "full", code: "late_answer_refused" },
    ]);
    expect(JSON.stringify(calls)).not.toContain("secret");
    // Counting reaches the daemon only through the reporter it was given, never as one of the tool's own calls.
    expect(post).not.toHaveBeenCalled();
    await close();
  });

  it("names the profile a tool was listed under: lean, or http over HTTP", async () => {
    for (const [options, profile] of [[{ toolProfile: "lean" as const }, "lean"], [{ requestSignal: new AbortController().signal }, "http"]] as const) {
      const calls: McpToolCall[] = [];
      const get = vi.fn(async () => ({ status: 200, data: { identity: { sessionName: "a@team" } } }));
      const { client, close } = await serve({ ...options, countToolCall: (call) => calls.push(call) }, get);
      await client.callTool({ name: "rig_whoami", arguments: {} });
      expect(calls.map((call) => call.profile)).toEqual([profile]);
      await close();
    }
  });

  it("a counter that throws never fails the call", async () => {
    const { client, close } = await serve({ countToolCall: () => { throw new Error("count store down"); } });
    expect((await client.callTool({ name: "rig_status", arguments: {} })).isError).toBeFalsy();
    await close();
  });

  it("the reporter posts the count to this machine's daemon and drops a failed report", async () => {
    const daemon = new DaemonClient("http://127.0.0.1:9");
    const post = vi.spyOn(daemon, "post").mockRejectedValue(new Error("daemon down"));
    toolCallReporter(daemon)({ tool: "rig_status", profile: "full", code: "" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/mcp/tool-calls", { tool: "rig_status", profile: "full", code: "" });
  });
});

describe("rig mcp calls", () => {
  afterEach(() => { process.exitCode = undefined; vi.restoreAllMocks(); });
  const run = async (argv: string[], answer: { status: number; data: unknown }) => {
    vi.spyOn(lifecycle, "getDaemonStatus").mockResolvedValue({ state: "running", port: 7433 } as never);
    const get = vi.fn(async () => answer);
    const deps: StatusDeps = { lifecycleDeps: {} as never, clientFactory: () => ({ get }) as never };
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await mcpCommand(deps).parseAsync(argv, { from: "user" });
    return { get, out: out.mock.calls.map(([line]) => String(line)), err: err.mock.calls.map(([line]) => String(line)) };
  };

  it("prints each hour's counts, ok for a call that worked", async () => {
    const { get, out } = await run(["calls", "--since", "2026-12-28T10"], { status: 200, data: { ok: true, truncated: false, counts: [
      { hour: "2026-12-28T11", tool: "rig_queue_create", profile: "lean", code: "", calls: 4 },
      { hour: "2026-12-28T11", tool: "rig_queue_claim", profile: "lean", code: "actor_required", calls: 1 }] } });
    expect(get).toHaveBeenCalledWith("/api/mcp/tool-calls?since=2026-12-28T10");
    expect(out).toEqual(["2026-12-28T11  rig_queue_create  lean  ok  4", "2026-12-28T11  rig_queue_claim  lean  actor_required  1"]);
  });

  it("says when nothing was counted, and passes a refusal on", async () => {
    expect((await run(["calls"], { status: 200, data: { ok: true, counts: [], truncated: false } })).out).toEqual(["No MCP tool calls counted in that time."]);
    const refused = await run(["calls", "--since", "yesterday"], { status: 400, data: { ok: false, error: "since is an hour, YYYY-MM-DDTHH (UTC)." } });
    expect(refused.err).toEqual(["since is an hour, YYYY-MM-DDTHH (UTC)."]);
    expect(process.exitCode).toBe(1);
  });
});
