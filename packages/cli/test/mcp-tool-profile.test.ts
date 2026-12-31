// rig mcp serve --tool-profile: which tools the stdio server lists. lean lists the operations MCP_OPERATIONS marks lean (what a
// person's own assistant uses); full, the default, lists every tool. It's independent of --front-door (the instructions),
// and it isn't applied over HTTP or to a grant, where the grant decides. A profile lists less; it authorizes nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { readFileSync } from "node:fs";
import { DaemonClient } from "../src/client.js";
import { mcpCommand } from "../src/commands/mcp.js";
import * as lifecycle from "../src/daemon-lifecycle.js";
import { createMcpServer, MCP_OPERATIONS, type McpAccess } from "../src/mcp-server.js";
import type { StatusDeps } from "../src/commands/status.js";
import { startMcpHttpServer } from "../src/mcp-http.js";

// The HTTP server stands in: its start is recorded and it serves nothing.
vi.mock("../src/mcp-http.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/mcp-http.js")>()),
  startMcpHttpServer: vi.fn(async () => ({ url: "http://127.0.0.1:0/mcp", authenticated: false, close: async () => {} })),
}));

vi.mock("@modelcontextprotocol/server/stdio", () => ({
  serveStdio: vi.fn(() => {
    queueMicrotask(() => process.stdin.emit("end"));
    return { close: vi.fn(async () => {}) };
  }),
}));

const LEAN = ["rig_artifact_read", "rig_chatroom_send", "rig_queue_claim", "rig_queue_create", "rig_queue_list", "rig_queue_show",
  "rig_queue_update", "rig_seat_decide_permission", "rig_send", "rig_team", "rig_whoami"];

async function connect(options: Parameters<typeof createMcpServer>[1]) {
  const server = createMcpServer(new DaemonClient("http://127.0.0.1:9"), options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "profile", version: "1.0.0" });
  await server.connect(b); await client.connect(a);
  const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
  const instructions = client.getInstructions() ?? "";
  await client.close(); await server.close();
  return { tools, instructions };
}

describe("the stdio server's tool profile", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("lean lists the 11 lean operations, including messaging a seat and a rig's chat without a seat", async () => {
    expect(MCP_OPERATIONS.filter((op) => op.lean).map((op) => op.tool).sort()).toEqual(LEAN);
    for (const frontDoor of [true, false]) expect((await connect({ toolProfile: "lean", frontDoor })).tools, String(frontDoor)).toEqual(LEAN);
  });

  it("--front-door alone, or full, lists every stdio tool, as before", async () => {
    const full = (await connect({ toolProfile: "full", frontDoor: true })).tools;
    expect((await connect({ frontDoor: true })).tools).toEqual(full);
    expect((await connect({})).tools).toEqual(full);
    expect(full).toHaveLength(40);
    expect(full).toEqual(expect.arrayContaining(["rig_queue_wait", "rig_queue_handoff", "rig_queue_unclaim", "rig_queue_tag", "rig_context_get", "rig_up", "rig_bundle_inspect"]));
  });

  it("keeps the instruction mode: lean front-door and lean member instructions name only tools they list, and say how to get every tool", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "claude-app@my-rig");
    for (const frontDoor of [true, false]) {
      const { tools, instructions } = await connect({ toolProfile: "lean", frontDoor });
      const named = [...new Set(instructions.match(/\brig_[a-z_]+/g) ?? [])];
      expect(named.filter((tool) => !tools.includes(tool)), String(frontDoor)).toEqual([]);
      expect(instructions).toContain("rig mcp serve --tool-profile full lists every tool");
      expect(instructions.length).toBeLessThanOrEqual(4096);
      // The front door's own lines are the same front door's; a member still works its inbox.
      expect(instructions.includes("Front door (front-door/")).toBe(frontDoor);
      expect(instructions.includes("Member workflow (")).toBe(!frontDoor);
    }
    expect((await connect({ frontDoor: true })).instructions).not.toContain("--tool-profile");
  });

  it("isn't applied over HTTP or to a grant: the grant decides", async () => {
    const http = { requestSignal: new AbortController().signal };
    expect((await connect({ ...http, toolProfile: "lean" })).tools).toEqual((await connect(http)).tools);
    const access: McpAccess = { principal: "p", owner: false, rigs: ["team"], roots: [], workspace: false };
    expect((await connect({ seat: "w@team", access, toolProfile: "lean" })).tools).toEqual((await connect({ seat: "w@team", access })).tools);
  });
});

describe("rig mcp serve --tool-profile", () => {
  const deps = (): StatusDeps => ({ lifecycleDeps: { exists: () => false } as never, clientFactory: (url: string) => new DaemonClient(url) });
  beforeEach(() => { vi.clearAllMocks(); vi.spyOn(lifecycle, "getDaemonStatus").mockResolvedValue({ state: "running", port: 7433 } as never); });
  afterEach(() => { process.exitCode = undefined; vi.restoreAllMocks(); });

  it("serves the lean profile it names", async () => {
    await mcpCommand(deps()).parseAsync(["serve", "--front-door", "--tool-profile", "lean"], { from: "user" });
    expect(process.exitCode).toBeUndefined();
    const factory = vi.mocked(serveStdio).mock.calls[0]![0] as () => ReturnType<typeof createMcpServer>;
    const server = factory();
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "cli", version: "1.0.0" });
    await server.connect(b); await client.connect(a);
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(LEAN);
    await client.close(); await server.close();
  });

  // Over HTTP each caller's grant decides its tools, so a profile there means nothing. It's said, and the server still starts.
  it("serves over --http with --tool-profile, saying the profile applies only to stdio", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const running = mcpCommand(deps()).parseAsync(["serve", "--http", "--tool-profile", "lean"], { from: "user" });
    await vi.waitFor(() => expect(startMcpHttpServer).toHaveBeenCalled());
    process.emit("SIGINT");
    await running;
    expect(process.exitCode).toBeUndefined();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("--tool-profile applies to the stdio server"));
    expect(serveStdio).not.toHaveBeenCalled();
  });

  it.each([
    [["serve", "--tool-profile", "tiny"], "--tool-profile takes full or lean"],
  ])("refuses %j before serving", async (argv, said) => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await mcpCommand(deps()).parseAsync(argv, { from: "user" });
    expect(process.exitCode).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining(said));
    expect(serveStdio).not.toHaveBeenCalled();
  });

  // The manifests choose lean through the environment, not the flag: a CLI from before --tool-profile ignores the variable
  // and still starts (with every tool), where an unknown flag would stop it.
  it("the openrig plugin's manifests choose lean through OPENRIG_MCP_TOOL_PROFILE, beside --front-door, with no flag an older CLI refuses", () => {
    const root = new URL("../../daemon/assets/plugins/openrig/", import.meta.url);
    const shared = JSON.parse(readFileSync(new URL("mcp.json", root), "utf8")).mcpServers.openrig;
    expect(shared.args).toEqual(["mcp", "serve", "--front-door"]);
    expect(shared.env).toMatchObject({ OPENRIG_MCP_TOOL_PROFILE: "lean" });
    const claude = JSON.parse(readFileSync(new URL(".claude-plugin/plugin.json", root), "utf8")).mcpServers.openrig;
    expect(claude.args.slice(1)).toEqual(["mcp", "serve", "--front-door"]);
    expect(claude.env).toMatchObject({ OPENRIG_MCP_TOOL_PROFILE: "lean" });
  });

  // A value set elsewhere never stops the server: an unknown one is said, and the default (every tool) is served.
  it("an unknown OPENRIG_MCP_TOOL_PROFILE warns and serves the default, with no exit", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("OPENRIG_MCP_TOOL_PROFILE", "tiny");
    try {
      await mcpCommand(deps()).parseAsync(["serve", "--front-door"], { from: "user" });
      expect(process.exitCode).toBeUndefined();
      expect(err).toHaveBeenCalledWith(expect.stringContaining('OPENRIG_MCP_TOOL_PROFILE is "tiny"'));
      const server = (vi.mocked(serveStdio).mock.calls[0]![0] as () => ReturnType<typeof createMcpServer>)();
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "cli", version: "1.0.0" });
      await server.connect(b); await client.connect(a);
      expect((await client.listTools()).tools.length).toBeGreaterThan(LEAN.length);
      await client.close(); await server.close();
    } finally { vi.unstubAllEnvs(); }
  });

  it("OPENRIG_MCP_TOOL_PROFILE chooses the profile when --tool-profile isn't given; the flag wins", async () => {
    const listed = async (argv: string[]) => {
      vi.mocked(serveStdio).mockClear();
      await mcpCommand(deps()).parseAsync(argv, { from: "user" });
      const server = (vi.mocked(serveStdio).mock.calls[0]![0] as () => ReturnType<typeof createMcpServer>)();
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "cli", version: "1.0.0" });
      await server.connect(b); await client.connect(a);
      const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
      await client.close(); await server.close();
      return names;
    };
    vi.stubEnv("OPENRIG_MCP_TOOL_PROFILE", "lean");
    try {
      expect(await listed(["serve", "--front-door"])).toEqual(LEAN);
      expect((await listed(["serve", "--front-door", "--tool-profile", "full"])).length).toBeGreaterThan(LEAN.length);
    } finally { vi.unstubAllEnvs(); }
  });
});
