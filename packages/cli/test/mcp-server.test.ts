import { describe, it, expect, vi, beforeAll, afterAll, onTestFinished } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CALLER_SHAPED, createMcpServer, dropUnfilledSeat, mintUnknownSender, FRONT_DOOR_MUST_REACH, FRONT_DOOR_WORKFLOW, FRONT_DOOR_WORKFLOW_VERSION, MEMBER_WORKFLOW, MEMBER_WORKFLOW_VERSION, PLAIN_WORDING, type McpAccess, type UnfilledSeat } from "../src/mcp-server.js";
import { DaemonClient, DaemonConnectionError, senderIdentityHeaders, type DaemonResponse } from "../src/client.js";
import type { HostRegistryLoadResult } from "../src/host-registry.js";
import type { HostBindingsFile } from "../src/host-bindings.js";

/** Server options shaped like the HTTP handler's: it passes each request's signal, which the stdio server never has. */
const HTTP_SHAPED = { requestSignal: new AbortController().signal };

function mockClient(overrides?: {
  get?: (path: string) => Promise<DaemonResponse>;
  post?: (path: string, body?: unknown, options?: { timeoutMs?: number }) => Promise<DaemonResponse>;
  postText?: (path: string, text: string, contentType?: string, extraHeaders?: Record<string, string>) => Promise<DaemonResponse>;
  getBytes?: (path: string) => Promise<DaemonResponse<Uint8Array>>;
}): DaemonClient {
  const client = new DaemonClient("http://127.0.0.1:9999");
  client.get = overrides?.get ?? vi.fn(async () => ({ status: 200, data: { status: "ok" } }));
  client.getBytes = overrides?.getBytes ?? vi.fn(async () => ({ status: 404, data: new Uint8Array() }));
  client.post = overrides?.post ?? vi.fn(async () => ({ status: 200, data: { status: "ok" } }));
  client.postText = overrides?.postText ?? vi.fn(async () => ({ status: 200, data: { valid: true, errors: [] } }));
  return client;
}

// What a connection that relays a person's request is told when more than one assistant could be the one they mean. With
// rig_team it lists the team first; pickup is said only where it's true for the path.
const ASK_LISTED = "Before sending a request to another assistant, list the team's members. If more than one could be the one your person means, ask which, using their names from the list (like \"Sam's Claude\"); if the list shows only addresses, describe each in plain words from what the list says about it (like \"the Claude chat agent\"), never reading the address out. Don't pick from your own history or memory. If the list shows the chosen one detached or stopped, or a connected assistant with no check-in yet or overdue, say so before sending and ask whether to send it anyway. If the list says the chosen one's person is no longer on the team, don't send; tell your person and ask whether to send it to someone else.";
const ASK_RUNNING_PICKUP = "When you send to a running team seat, tell your person that seat will pick it up on its own.";
const ASK_CONNECTED_PICKUP = "When you send to another connected assistant, tell your person how it picks requests up as the list says (when its person asks it, or on its check-in schedule); if the list doesn't say, say that's unknown, and don't promise a time.";
// How an external connection keeps one request one item: it chooses the id, so an uncertain create is checked, never resent.
const RETRY_RULE = "Acceptance is not completed work. Choose a qitemId and pass it to rig_queue_create, so an uncertain create (a timeout, or an error after sending) can be checked: read that same qitemId with rig_queue_show first, and create again only with that same id, never a new one.";
const ASK_SENT_ANYWAY = "If you sent it anyway, tell your person it waits until that one is back.";
const ASK_UNLISTED = "If more than one assistant could be the one your person means, ask which; don't pick from your own history or memory. If your person names one clearly, go ahead.";
const ASK_GO_AHEAD = "If your person names one clearly, or says to send it anyway to one that isn't connected, go ahead without asking again.";
const ASK_REMOVED_FACT = "If your person still asks to send to one whose person is no longer on the team, tell them it can't be delivered: requests to an assistant whose person is no longer on the team are closed unanswered.";

describe("caller address shape", () => {
  it("keeps the caller shape with nonempty parts, including hyphens in either part", () => {
    for (const address of [
      "cus-a-caller@team", "cus-a-b-c@team", "cus---b@team", "cus-a--@team",
      "cus-?-?-@team", "cus-名-接続@組", "cus-a\n-b@team", "cus-a-b@team\n",
    ]) expect(CALLER_SHAPED.test(address), address).toBe(true);
    for (const address of [
      "lead@team", "Cus-a-b@team", "xcus-a-b@team", "cus-a@team", "cus--b@team",
      "cus-a-@team", "cus-a-b@", "cus-a-b@team@other", "cus-a@b-c@team",
    ]) expect(CALLER_SHAPED.test(address), address).toBe(false);
  });

  it("rejects a long repeated-hyphen input without retrying all possible splits", () => {
    const address = `cus-${"?-".repeat(100_000)}@team@other`;
    const start = performance.now();
    expect(CALLER_SHAPED.test(address)).toBe(false);
    // The linear scan takes milliseconds; allow a full second for a slow test host.
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("MCP Server", () => {
  let mcpClient: Client;
  let daemonClient: DaemonClient;
  let cleanup: () => Promise<void>;

  async function setup(clientOverrides?: Parameters<typeof mockClient>[0], serverOptions?: Parameters<typeof createMcpServer>[1]) {
    daemonClient = mockClient(clientOverrides);
    const server = createMcpServer(daemonClient, serverOptions);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    mcpClient = new Client({ name: "test-client", version: "1.0.0" });

    await server.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    cleanup = async () => {
      await mcpClient.close();
      await server.close();
    };
  }

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  // T1: MCP server lists all 41 tools: the original 18, the five queue tools, the telemetry events read, restore status, whoami,
  // the team, slice, mission and two context reads, the artifact read, the decision room and delegated decision, the
  // worker's handoff and unclaim, the filing correction (tag), the answer to a seat's permission ask, and the wait for new work
  // Over HTTP (the handler passes each request's signal). On stdio, rig_environment_export isn't listed: see below.
  it("lists all 41 tools", async () => {
    await setup(undefined, HTTP_SHAPED);
    const result = await mcpClient.listTools();
    const names = result.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "rig_add",
      "rig_agent_validate",
      "rig_artifact_read",
      "rig_bind",
      "rig_bundle_inspect",
      "rig_capture",
      "rig_chatroom_send",
      "rig_chatroom_watch",
      "rig_context_get",
      "rig_context_pack",
      "rig_discover",
      "rig_down",
      "rig_environment_export",
      "rig_human_decision_room",
      "rig_mission",
      "rig_network_request",
      "rig_ps",
      "rig_queue_claim",
      "rig_queue_create",
      "rig_queue_decide",
      "rig_queue_handoff",
      "rig_queue_list",
      "rig_queue_show",
      "rig_queue_tag",
      "rig_queue_unclaim",
      "rig_queue_update",
      "rig_queue_wait",
      "rig_restore",
      "rig_restore_status",
      "rig_rig_nodes",
      "rig_rig_validate",
      "rig_seat_decide_permission",
      "rig_send",
      "rig_slices",
      "rig_snapshot_create",
      "rig_snapshot_list",
      "rig_status",
      "rig_team",
      "rig_telemetry_events",
      "rig_up",
      "rig_whoami",
    ]);
    await cleanup();
  });

  // rig_add: posts the member fragment to the pod-members route.
  it("rig_add posts to the pod-members route and returns the added node", async () => {
    const postFn = vi.fn(async () => ({
      status: 201,
      data: {
        ok: true,
        result: {
          podId: "pod-1",
          podNamespace: "infra",
          node: { logicalId: "infra.server2", nodeId: "n2", status: "launched", sessionName: "infra-server2@r" },
          warnings: [],
        },
      },
    }));
    await setup({ post: postFn });

    const member = { id: "server2", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp" };
    const result = await mcpClient.callTool({
      name: "rig_add",
      arguments: { rigId: "rig-1", podNamespace: "infra", member },
    });

    expect(postFn).toHaveBeenCalledWith("/api/rigs/rig-1/pods/infra/members", { member });
    const content = result.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0].text);
    expect(parsed.ok).toBe(true);
    expect(parsed.result.node.logicalId).toBe("infra.server2");
    expect(result.isError).toBeFalsy();
    await cleanup();
  });

  it("rig_add forwards optional pod-local edges in the request body", async () => {
    const postFn = vi.fn(async () => ({
      status: 201,
      data: { ok: true, result: { podId: "pod-1", podNamespace: "infra", node: { logicalId: "infra.server2", nodeId: "n2", status: "launched" }, edges: [{ from: "infra.server2", to: "infra.server", kind: "delegates_to" }] } },
    }));
    await setup({ post: postFn });

    const member = { id: "server2", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp" };
    const edges = [{ from: "server2", to: "server", kind: "delegates_to" }];
    await mcpClient.callTool({ name: "rig_add", arguments: { rigId: "rig-1", podNamespace: "infra", member, edges } });

    expect(postFn).toHaveBeenCalledWith("/api/rigs/rig-1/pods/infra/members", { member, edges });
    await cleanup();
  });

  it("rig_add surfaces a member_conflict (HTTP 409) as isError", async () => {
    const postFn = vi.fn(async () => ({
      status: 409,
      data: { ok: false, code: "member_conflict", message: 'Member "infra.server" already exists' },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_add",
      arguments: { rigId: "rig-1", podNamespace: "infra", member: { id: "server" } },
    });

    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(JSON.parse(content[0].text).code).toBe("member_conflict");
    await cleanup();
  });

  it("rig_add flags a persisted-but-not-launched node as isError", async () => {
    const postFn = vi.fn(async () => ({
      status: 201,
      data: {
        ok: true,
        result: {
          podId: "pod-1",
          podNamespace: "infra",
          node: { logicalId: "infra.server2", nodeId: "n2", status: "failed", error: "harness launch failed" },
        },
      },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_add",
      arguments: { rigId: "rig-1", podNamespace: "infra", member: { id: "server2" } },
    });

    expect(result.isError).toBe(true);
    await cleanup();
  });

  // T2: rig_up calls POST /api/up
  it("rig_up calls POST /api/up with correct params", async () => {
    const postFn = vi.fn(async () => ({
      status: 201,
      data: { runId: "run-1", status: "completed", rigId: "rig-1", stages: [], errors: [] },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_up",
      arguments: { sourceRef: "/tmp/rig.yaml", plan: false, autoApprove: true },
    });

    expect(postFn).toHaveBeenCalledWith(
      "/api/up",
      {
        sourceRef: "/tmp/rig.yaml",
        plan: false,
        autoApprove: true,
        targetRoot: undefined,
        // The daemon checks a .rigbundle's minimum CLI version against it, as rig bundle install does
        cliVersion: expect.stringMatching(/^\d+\.\d+\.\d+/),
      },
      { timeoutMs: 120_000 },
    );
    const content = result.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0].text);
    expect(parsed.status).toBe("completed");
    expect(result.isError).toBeFalsy();
    // One version-check override on every door: rig_up's skipVersionCheck reaches /api/up as rig up --skip-version-check does.
    postFn.mockClear();
    await mcpClient.callTool({ name: "rig_up", arguments: { sourceRef: "/tmp/b.rigbundle", skipVersionCheck: true } });
    expect(postFn).toHaveBeenCalledWith("/api/up", expect.objectContaining({ sourceRef: "/tmp/b.rigbundle", skipVersionCheck: true }), { timeoutMs: 120_000 });
    await cleanup();
  });

  // T3: rig_down calls POST /api/down
  it("rig_up passes cwd, env, a rig name and fresh seats, and refuses an env the daemon would drop", async () => {
    const postFn = vi.fn(async () => ({ status: 201, data: { status: "completed" } }));
    await setup({ post: postFn });

    const ok = await mcpClient.callTool({
      name: "rig_up",
      arguments: { sourceRef: "/work/rig.yaml", cwd: "/work/app", env: { API_MODE: "test" }, rigName: "app-team", fresh: ["dev.impl"] },
    });
    expect(ok.isError).toBeFalsy();
    expect(postFn).toHaveBeenCalledWith("/api/up", expect.objectContaining({
      sourceRef: "/work/rig.yaml", cwdOverride: "/work/app", envOverride: { API_MODE: "test" }, rigName: "app-team", freshLogicalIds: ["dev.impl"],
    }), { timeoutMs: 120_000 });

    // The daemon ignores an env block with any invalid entry, so the launch would run without it; refuse it before sending.
    for (const env of [{ "lower-case": "x" }, { OPENRIG_HOME: "/tmp" }, { EMPTY: "" }]) {
      const refused = await mcpClient.callTool({ name: "rig_up", arguments: { sourceRef: "/work/rig.yaml", env } });
      expect(refused.isError).toBe(true);
    }
    const relative = await mcpClient.callTool({ name: "rig_up", arguments: { sourceRef: "/work/rig.yaml", cwd: "app" } });
    expect(relative.isError).toBe(true);
    expect(postFn).toHaveBeenCalledTimes(1);
    await cleanup();
  });

  it("declares read and change hints on every tool, so a client can let the reads through once", async () => {
    await setup(undefined, HTTP_SHAPED);
    const { tools } = await mcpClient.listTools();
    const reads = ["rig_agent_validate", "rig_bundle_inspect", "rig_capture", "rig_chatroom_watch", "rig_ps", "rig_queue_list", "rig_queue_show", "rig_queue_wait",
      "rig_restore_status", "rig_rig_nodes", "rig_rig_validate", "rig_snapshot_list", "rig_status", "rig_telemetry_events", "rig_whoami",
      "rig_team", "rig_slices", "rig_mission", "rig_context_pack", "rig_context_get", "rig_artifact_read", "rig_human_decision_room"];
    const additive = ["rig_network_request", "rig_environment_export", "rig_add", "rig_chatroom_send", "rig_queue_create", "rig_snapshot_create"];
    // Discover refreshes and retires discovered facts; claim ends a blocked row's wait. Both change existing state.
    // A delegated decision closes the person's ask; a handoff closes the item passed on; an unclaim ends a claim; a
    // permission answer decides a seat's ask.
    const destructive = ["rig_bind", "rig_discover", "rig_down", "rig_queue_claim", "rig_queue_decide", "rig_queue_handoff", "rig_queue_tag", "rig_queue_unclaim",
      "rig_queue_update", "rig_restore", "rig_seat_decide_permission", "rig_send", "rig_up"];
    // A title is a display name, not a hint (the plain-wording test checks it).
    const hints = Object.fromEntries(tools.map((tool) => [tool.name, { ...tool.annotations, title: undefined }]));
    expect(Object.keys(hints).sort()).toEqual([...reads, ...additive, ...destructive].sort());
    for (const name of reads) expect(hints[name], name).toEqual({ readOnlyHint: true });
    for (const name of additive) expect(hints[name], name).toEqual({ readOnlyHint: false, destructiveHint: false });
    for (const name of destructive) expect(hints[name], name).toEqual({ readOnlyHint: false, destructiveHint: true });
    await cleanup();
  });

  it("rig_send and rig_capture send the daemon's terminal token when one is configured, as the CLI does", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "terminal-secret");
    try {
      const postFn = vi.fn(async () => ({ status: 200, data: { ok: true } }));
      await setup({ post: postFn });
      await mcpClient.callTool({ name: "rig_send", arguments: { session: "dev-impl@my-rig", text: "hello" } });
      await mcpClient.callTool({ name: "rig_send", arguments: { session: "dev-impl@my-rig", text: "hello", waitForIdleSeconds: 30 } });
      await mcpClient.callTool({ name: "rig_capture", arguments: { session: "dev-impl@my-rig" } });
      const auth = { headers: { Authorization: "Bearer terminal-secret" } };
      expect(postFn.mock.calls.map((call) => (call as unknown[])[2])).toEqual([auth, { timeoutMs: 35000, ...auth }, auth]);
      await cleanup();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rig_restore says it only starts the restore, and rig_restore_status follows the attempt", async () => {
    const getFn = vi.fn(async (path: string) => {
      if (path.startsWith("/api/rigs/summary")) return { status: 200, data: [{ id: "rig-1", name: "my-rig" }] };
      if (path === "/api/rigs/rig-1/restore/status/7") return { status: 409, data: { error: "Restore attempt 7 has no terminal completion event", code: "attempt_incomplete" } };
      if (path === "/api/rigs/rig-1/restore/status/8") return { status: 200, data: { ok: true, attemptId: 8, rigResult: "fully_restored" } };
      return { status: 404, data: { error: "unexpected" } };
    });
    await setup({ get: getFn });
    const { tools } = await mcpClient.listTools();
    expect(tools.find((tool) => tool.name === "rig_restore")?.description).toContain("rig_restore_status");
    // No completion event can also mean the attempt stopped, so the description doesn't promise it's still running.
    expect(tools.find((tool) => tool.name === "rig_restore_status")?.description).toContain("stopped before it finished");

    const incomplete = await mcpClient.callTool({ name: "rig_restore_status", arguments: { rigId: "my-rig", attemptId: 7 } });
    expect(incomplete.isError).toBe(true);
    expect(incomplete.structuredContent).toEqual({ ok: false, code: "attempt_incomplete", message: "Restore attempt 7 has no terminal completion event", status: 409 });

    const done = await mcpClient.callTool({ name: "rig_restore_status", arguments: { rigId: "my-rig", attemptId: 8 } });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent).toEqual({ ok: true, attemptId: 8, rigResult: "fully_restored" });

    // Arguments the input schema refuses never reach the tool: the SDK answers with its own text-only error.
    const invalid = await mcpClient.callTool({ name: "rig_restore_status", arguments: { rigId: "my-rig", attemptId: 0 } });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toBeUndefined();
    expect((invalid.content as Array<{ text: string }>)[0]!.text).toContain("Invalid arguments for tool rig_restore_status");
    await cleanup();
  });

  it("rig_whoami reads the seat this server is configured as, and says plainly when there is none", async () => {
    try {
      vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@my-rig");
      vi.stubEnv("RIGGED_SESSION_NAME", "");
      vi.stubEnv("OPENRIG_TARGET_REPO", "");
      vi.stubEnv("RIGGED_TARGET_REPO", "");
      const identity = { identity: { sessionName: "dev-impl@my-rig", rigName: "my-rig" }, peers: [] };
      const getFn = vi.fn(async () => ({ status: 200, data: identity }));
      await setup({ get: getFn });
      const seated = await mcpClient.callTool({ name: "rig_whoami", arguments: {} });
      expect(getFn).toHaveBeenCalledWith("/api/whoami?sessionName=dev-impl%40my-rig&compact=1");
      // A local server's seat is declared (the env), not authenticated, and says so.
      expect(seated.structuredContent).toEqual({ ...identity, caller: { authenticated: false, identity: "declared" } });
      await cleanup();

      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      const quietGet = vi.fn(async () => ({ status: 200, data: {} }));
      await setup({ get: quietGet });
      const unseated = await mcpClient.callTool({ name: "rig_whoami", arguments: {} });
      expect(unseated.isError).toBeFalsy();
      expect(unseated.structuredContent).toMatchObject({ ok: true, seat: null, caller: { authenticated: false } });
      expect(quietGet).not.toHaveBeenCalled();
      await cleanup();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rig_artifact_read gives an image up to 2 MiB as MCP image content beside its text, read through the same root and path and typed by its bytes; other files, text named like an image and larger images stay text only", async () => {
    const chart = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
    const text = Buffer.from("not an image, only named like one\n");
    const files: Record<string, Buffer> = { "chart.png": chart, "photo.JPG": jpeg, "named.png": jpeg, "notes.png": text };
    const sizes: Record<string, number> = { "huge.png": 2 * 1024 * 1024 + 1, "report.pdf": 40, ...Object.fromEntries(Object.entries(files).map(([n, b]) => [n, b.length])) };
    const items: Record<string, string> = { "q-chart": "chart.png", "q-huge": "huge.png", "q-pdf": "report.pdf", "q-photo": "photo.JPG", "q-named": "named.png", "q-notes": "notes.png" };
    const getFn = vi.fn(async (p: string) => {
      const item = /^\/api\/queue\/(q-[a-z]+)$/.exec(p);
      if (item) return { status: 200, data: { qitemId: item[1], state: "done", evidenceRef: `/shared/proof/${items[item[1]!]}` } };
      if (p === "/api/files/roots") return { status: 200, data: { roots: [{ name: "proof", path: "/shared/proof" }] } };
      const read = /^\/api\/files\/read\?root=proof&path=(.+)$/.exec(p);
      if (read) { const name = decodeURIComponent(read[1]!); return { status: 200, data: { root: "proof", path: name, binary: true, size: sizes[name] } }; }
      return { status: 404, data: {} };
    });
    const bytesFn = vi.fn(async (p: string) => {
      const asset = /^\/api\/files\/asset\?root=proof&path=(.+)$/.exec(p);
      const bytes = asset ? files[decodeURIComponent(asset[1]!)] : undefined;
      return bytes ? { status: 200, data: new Uint8Array(bytes) } : { status: 404, data: new Uint8Array() };
    });
    await setup({ get: getFn, getBytes: bytesFn });
    const shown = await mcpClient.callTool({ name: "rig_artifact_read", arguments: { qitemId: "q-chart" } });
    expect(shown.structuredContent).toMatchObject({ available: true, binary: true, path: "chart.png" });
    const content = shown.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    expect(content.map((part) => part.type)).toEqual(["text", "image"]);
    expect(content[1]).toEqual({ type: "image", data: chart.toString("base64"), mimeType: "image/png" });
    // The extension is matched whatever its case, and the type is the bytes': a JPEG named .png goes as image/jpeg.
    for (const qitemId of ["q-photo", "q-named"]) {
      const photo = await mcpClient.callTool({ name: "rig_artifact_read", arguments: { qitemId } });
      expect((photo.content as Array<{ type: string; mimeType?: string; data?: string }>)[1]).toEqual({ type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" });
    }
    // Text named .png: its bytes are read and aren't an image, so the answer is text only.
    const notes = await mcpClient.callTool({ name: "rig_artifact_read", arguments: { qitemId: "q-notes" } });
    expect((notes.content as Array<{ type: string }>).map((part) => part.type)).toEqual(["text"]);
    // Past the cap, and a file that isn't an image by name, the bytes aren't read and the answer is text only, as before.
    for (const qitemId of ["q-huge", "q-pdf"]) {
      const text = await mcpClient.callTool({ name: "rig_artifact_read", arguments: { qitemId } });
      expect((text.content as Array<{ type: string }>).map((part) => part.type)).toEqual(["text"]);
      expect(text.structuredContent).toMatchObject({ available: true, binary: true });
    }
    expect(bytesFn.mock.calls.map(([p]) => p)).toEqual(["/api/files/asset?root=proof&path=chart.png", "/api/files/asset?root=proof&path=photo.JPG",
      "/api/files/asset?root=proof&path=named.png", "/api/files/asset?root=proof&path=notes.png"]);
    // A read of the picture that fails leaves the text answer.
    bytesFn.mockRejectedValueOnce(new Error("socket hang up"));
    const failed = await mcpClient.callTool({ name: "rig_artifact_read", arguments: { qitemId: "q-chart" } });
    expect(failed.isError).toBeFalsy();
    expect((failed.content as Array<{ type: string }>).map((part) => part.type)).toEqual(["text"]);
    await cleanup();
  });

  it("rig_artifact_read returns a code-result manifest's exact pair as codeResult, and every other file as before", async () => {
    const base = "a".repeat(40), revision = "b".repeat(40);
    const manifest = JSON.stringify({ kind: "openrig.code-result/v1", repo: "/work/app", base, revision, paths: ["src/a.ts"], branch: "feature/x" });
    const files: Record<string, string> = { "result.json": manifest, "report.md": "# Report\n", "loose.json": JSON.stringify({ kind: "openrig.code-result/v1", repo: "/work/app", base: "main", revision }) };
    const getFn = vi.fn(async (p: string) => {
      const item = /^\/api\/queue\/(q-[a-z]+)$/.exec(p);
      if (item) return { status: 200, data: { qitemId: item[1], state: "done", evidenceRef: `/shared/proof/${({ "q-code": "result.json", "q-text": "report.md", "q-loose": "loose.json" } as Record<string, string>)[item[1]!]}` } };
      if (p === "/api/files/roots") return { status: 200, data: { roots: [{ name: "proof", path: "/shared/proof" }] } };
      const read = /^\/api\/files\/read\?root=proof&path=(.+)$/.exec(p);
      if (read) { const name = decodeURIComponent(read[1]!); return { status: 200, data: { root: "proof", path: name, content: files[name], size: files[name]!.length } }; }
      return { status: 404, data: {} };
    });
    await setup({ get: getFn });
    const code = await mcpClient.callTool({ name: "rig_artifact_read", arguments: { qitemId: "q-code" } });
    expect(code.structuredContent).toMatchObject({ available: true, text: manifest,
      codeResult: { repo: "/work/app", base, revision, paths: ["src/a.ts"], branch: "feature/x" } });
    // A manifest whose base is a branch isn't exact: it says why, and gives no pair.
    const loose = await mcpClient.callTool({ name: "rig_artifact_read", arguments: { qitemId: "q-loose" } });
    expect(loose.structuredContent).toMatchObject({ available: true, codeResultIssue: expect.stringContaining("base must be a full commit id") });
    expect(loose.structuredContent).not.toHaveProperty("codeResult");
    const text = await mcpClient.callTool({ name: "rig_artifact_read", arguments: { qitemId: "q-text" } });
    expect(text.structuredContent).toMatchObject({ available: true, text: "# Report\n" });
    expect(text.structuredContent).not.toHaveProperty("codeResult");
    expect(text.structuredContent).not.toHaveProperty("codeResultIssue");
    await cleanup();
  });

  it("rig_artifact_read: an external grant's root_unknown names only its own shared roots, or none when the daemon's list can't be read", async () => {
    let listed = true;
    const getFn = vi.fn(async (p: string) => {
      if (p === "/api/queue/q-ext") return { status: 200, data: { qitemId: "q-ext", sourceSession: "cus-a1-caller@team", destinationSession: "lead@team", evidenceRef: "report.md" } };
      if (p === "/api/files/roots") return { status: 200, data: { roots: [{ name: "proof", path: "/shared/proof" }, { name: "acct-b", path: "/shared/acct-b" }] } };
      if (p.startsWith("/api/files/read?root=stale&")) return { status: 400, data: { error: "root_unknown",
        message: "allowlist root 'stale' is not configured. Allowlist configured roots: proof, acct-b.", rootName: "stale", ...(listed ? { configuredRoots: ["proof", "acct-b"] } : {}) } };
      return { status: 404, data: {} };
    });
    await setup({ get: getFn }, { seat: "cus-a1-caller@team",
      access: { principal: "cus_A1", owner: false, rigs: ["team"], roots: ["proof", "stale"], workspace: false, external: { objects: { artifact: ["read"] } } } });
    const named = await mcpClient.callTool({ name: "rig_artifact_read", arguments: { qitemId: "q-ext", root: "stale" } });
    expect(named.structuredContent).toMatchObject({ ok: false, code: "root_unknown",
      message: "Shared root 'stale' is not configured on this daemon. Shared roots this connection may read: proof." });
    expect(JSON.stringify(named.content)).not.toContain("acct-b");
    listed = false;
    const unlisted = await mcpClient.callTool({ name: "rig_artifact_read", arguments: { qitemId: "q-ext", root: "stale" } });
    expect(unlisted.structuredContent).toMatchObject({ code: "root_unknown",
      message: "Shared root 'stale' is not configured on this daemon. Shared roots this connection may read: (none)." });
    expect(JSON.stringify(unlisted.content)).not.toContain("acct-b");
    await cleanup();
  });

  it("a front door gets front-door instructions, not the member workflow, and its declared seat with no session reads as itself", async () => {
    try {
      vi.stubEnv("OPENRIG_SESSION_NAME", "claude-app@my-rig");
      vi.stubEnv("RIGGED_SESSION_NAME", "");
      vi.stubEnv("OPENRIG_TARGET_REPO", "");
      vi.stubEnv("RIGGED_TARGET_REPO", "");
      // A hosted address has no session, so whoami answers 404; the rig itself exists.
      const getFn = vi.fn(async (p: string) => p.startsWith("/api/whoami") ? { status: 404, data: { error: "session not found" } }
        : p.startsWith("/api/rigs/summary") ? { status: 200, data: [{ id: "rig-1", name: "my-rig", archivedAt: null }] } : { status: 404, data: {} });
      await setup({ get: getFn }, { frontDoor: true });
      const instructions = mcpClient.getInstructions() ?? "";
      expect(FRONT_DOOR_WORKFLOW).toContain(`(${FRONT_DOOR_WORKFLOW_VERSION})`);
      expect(instructions).toContain(FRONT_DOOR_WORKFLOW);
      // The person's harm first: nothing tells this agent to work its inbox without asking.
      expect(instructions).not.toContain(MEMBER_WORKFLOW);
      expect(instructions).not.toContain("without asking whether you may");
      for (const part of ["the person's to answer", "record only what the person tells you", "Never choose an answer for them", "exactly what the person typed in resolution, with no label"]) expect(FRONT_DOOR_WORKFLOW).toContain(part);
      // A decision under the person's instruction is recorded as that, never as their answer.
      expect(FRONT_DOOR_WORKFLOW).toContain("say in resolution that you decided under their instruction, not that they answered");
      // Nothing wakes a plain chat, so its next turn is when it hears the team, whatever the person writes about. A
      // scheduled run in an app that asks before each call shows only "Needs your input" until the person approves.
      for (const part of ["check it whenever it could have moved: when the person comes back, asks about it or what's new, or starts related work",
        "rig_queue_list, destination set to the returnRoute rig_queue_create gave, or owned with a seat",
        "tell them first about any question waiting for them", "an approval that lasts", "shows the person only 'Needs your input', not the team's question",
        "Don't promise that a wake will reach them by itself", "say a run can, not that it will",
        "then answer what they wrote", "if their message answers that question, record it"]) expect(FRONT_DOOR_WORKFLOW).toContain(part);
      // v9: the check is task-directed, not a list call on every turn (a person asking who's on their team paid for one), and a
      // seatless front door lists by its returnRoute address, since owned needs a seat.
      for (const gone of ["by itself until then", "start each of your turns", "whatever the person's message is about", "rig_queue_list with owned set"]) {
        expect(FRONT_DOOR_WORKFLOW).not.toContain(gone);
      }
      // It hands the team the person's work, so which assistant they mean is theirs to say when several fit. Its list shows
      // team seats and connected assistants: only a running team seat picks a request up on its own.
      // The front door says it in fewer words than an external connection does (it has to fit Claude Code's cut), with the same rules.
      for (const part of ["Before sending to another assistant, list the team's members.",
        "ask which, by list names (like \"Sam's Claude\") or plain words (like \"the Claude chat agent\"), never an address or a guess from your own history",
        "If it's detached or stopped, or a connected assistant with no check-in yet or overdue, say so and ask whether to send anyway.",
        "If its person has left the team, don't send, even if asked: it would close unanswered",
        "a running team seat, on its own; a connected assistant, as the list says, else unknown, with no promised time; one sent anyway, when it's back",
        "If your person names one clearly, or says to send anyway, go ahead without asking again."]) expect(FRONT_DOOR_WORKFLOW).toContain(part);
      expect(FRONT_DOOR_WORKFLOW).not.toContain("<name>");
      // An agent told to say the words are the person's wrapped them as `The person's answer: "…"`, so the stored answer wasn't what they typed.
      expect(FRONT_DOOR_WORKFLOW).not.toContain("saying they're the person's");
      const front = await mcpClient.callTool({ name: "rig_whoami", arguments: {} });
      expect(front.isError).toBeFalsy();
      expect(front.structuredContent).toMatchObject({ ok: true, seat: "claude-app@my-rig", rig: "my-rig", session: null,
        caller: { authenticated: false, identity: "declared" } });
      await cleanup();

      // Without --front-door, the same server is a member: the member workflow, and whoami's 404 as today.
      await setup({ get: getFn });
      expect(mcpClient.getInstructions() ?? "").toContain(MEMBER_WORKFLOW);
      expect((await mcpClient.callTool({ name: "rig_whoami", arguments: {} })).isError).toBe(true);
      await cleanup();

      // A front door whose rig isn't here is a misconfiguration, still answered with the 404.
      vi.stubEnv("OPENRIG_SESSION_NAME", "claude-app@no-such-rig");
      await setup({ get: getFn }, { frontDoor: true });
      expect((await mcpClient.callTool({ name: "rig_whoami", arguments: {} })).isError).toBe(true);
      await cleanup();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a front door with a seat and no conversation key sends auto as self, unless its seat isn't an agent's queue address", async () => {
    try {
      vi.stubEnv("RIGGED_SESSION_NAME", "");
      vi.stubEnv("OPENRIG_NODE_ID", "");
      vi.stubEnv("RIGGED_NODE_ID", "");
      const creates: Array<Record<string, unknown>> = [];
      const post = vi.fn(async (route: string, body?: unknown) => {
        if (route !== "/api/queue/create") return { status: 200, data: { ok: true } };
        creates.push(body as Record<string, unknown>);
        return { status: 201, data: { qitemId: (body as { qitemId: string }).qitemId, state: "pending" } };
      });
      // A person's address isn't a return route the daemon takes as self, so auto goes as it did.
      for (const [seat, sent] of [["claude-app@my-rig", "self"], ["human-pat@kernel", "auto"], ["pat@external", "auto"]] as const) {
        vi.stubEnv("OPENRIG_SESSION_NAME", seat);
        await setup({ post }, { frontDoor: true, conversationKey: () => null });
        const result = await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "lead@my-rig", body: "Check the build.", returnRoute: "auto" } });
        expect(result.isError, seat).toBeFalsy();
        expect(creates.at(-1), seat).toMatchObject({ returnRoute: sent });
        // An omitted route asks the daemon for the seat as its last choice, only where auto went as self.
        await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "lead@my-rig", body: "Check the build." } });
        expect(creates.at(-1), seat).not.toHaveProperty("returnRoute");
        if (sent === "self") expect(creates.at(-1), seat).toMatchObject({ returnRouteFallback: "self" });
        else expect(creates.at(-1), seat).not.toHaveProperty("returnRouteFallback");
        await cleanup();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The builder measured Claude Code's 4,096-character cut; 512/2,048 are conservative placement targets here,
  // not live measurements of other clients. Main had 5,731 characters, with turn-start/approval/wake guidance past 4,096.
  it("keeps the front door's must-reach lines inside their placement budgets and the whole inside 4096", async () => {
    try {
      vi.stubEnv("OPENRIG_SESSION_NAME", "claude-app@my-rig");
      await setup({}, { frontDoor: true });
      const instructions = mcpClient.getInstructions() ?? "";
      expect(instructions.length).toBeLessThanOrEqual(4096);
      expect(instructions.split("\n")[0]!.length).toBeLessThanOrEqual(512);
      for (const [text, within] of [
        ["check it whenever it could have moved: when the person comes back, asks about it or what's new, or starts related work", 512],
        ["tell them once that an approval that lasts for OpenRig's read tools", 2048],
        ["Offer a wake only where their app has one", 2048],
        ["Claude Desktop enables phone push for scheduled tasks by default, and the task's chat card cannot change it.", 2048],
        ["Don't promise that a wake will reach them by itself: once they've chosen such an approval, say a run can, not that it will.", 2048],
        ["exactly what the person typed in resolution, with no label, quotation marks or words of your own", 4096],
        ["Never choose an answer for them unless they told you outright to decide that kind of question", 4096],
      ] as const) {
        const at = instructions.indexOf(text);
        expect(at, text).toBeGreaterThanOrEqual(0);
        expect(at + text.length, text).toBeLessThanOrEqual(within);
      }
      await cleanup();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is shorter than v8's 4,069 characters", async () => {
    try {
      vi.stubEnv("OPENRIG_SESSION_NAME", "claude-app@my-rig");
      await setup({}, { frontDoor: true });
      expect((mcpClient.getInstructions() ?? "").length).toBeLessThan(3900);
      await cleanup();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("on stdio, lists no tool or argument only an authenticated HTTP caller can use; a stdio caller that sends one is still refused", async () => {
    const post = vi.fn(async () => ({ status: 201, data: { qitemId: "q-1", state: "pending" } }));
    await setup({ post });
    const stdio = new Map((await mcpClient.listTools()).tools.map((tool) => [tool.name, tool]));
    expect(stdio.has("rig_environment_export")).toBe(false);
    expect(Object.keys(stdio.get("rig_queue_create")!.inputSchema.properties ?? {})).not.toEqual(expect.arrayContaining(["answerConversation"]));
    for (const http of ["answerConversation", "lateAnswer"]) expect(stdio.get("rig_queue_create")!.inputSchema.properties).not.toHaveProperty(http);
    for (const http of ["conversationId", "stop", "confirmedAnswerIds", "confirmedAttentionIds"]) expect(stdio.get("rig_queue_show")!.inputSchema.properties).not.toHaveProperty(http);
    expect(stdio.get("rig_queue_show")!.description).not.toContain("Conversation mode");
    // Unlisted is not silently dropped: the handler sees it and refuses as before, and nothing is created.
    const refused = await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "lead@my-rig", body: "x", answerConversation: { id: "c", position: 0 } } });
    expect(refused).toMatchObject({ isError: true, structuredContent: { code: "answer_conversation_refused" } });
    const late = await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "lead@my-rig", body: "x", lateAnswer: true } });
    expect(late).toMatchObject({ isError: true, structuredContent: { code: "late_answer_refused" } });
    expect(post).not.toHaveBeenCalled();
    await cleanup();
    // Over HTTP they are all listed, as before.
    await setup({ post }, HTTP_SHAPED);
    const http = new Map((await mcpClient.listTools()).tools.map((tool) => [tool.name, tool]));
    expect(http.has("rig_environment_export")).toBe(true);
    for (const arg of ["answerConversation", "lateAnswer"]) expect(http.get("rig_queue_create")!.inputSchema.properties).toHaveProperty(arg);
    for (const arg of ["conversationId", "stop", "confirmedAnswerIds", "confirmedAttentionIds"]) expect(http.get("rig_queue_show")!.inputSchema.properties).toHaveProperty(arg);
    expect(http.get("rig_queue_show")!.description).toContain("Conversation mode");
    await cleanup();
  });

  it("says who may name a host once, on the host argument, not in every description", async () => {
    await setup();
    const { tools } = await mcpClient.listTools();
    const withHost = tools.filter((tool) => tool.inputSchema.properties && "host" in tool.inputSchema.properties);
    expect(withHost.length).toBeGreaterThanOrEqual(8);
    for (const tool of withHost) {
      expect(tool.description, tool.name).not.toContain("host needs the daemon's owner");
      expect(JSON.stringify(tool.inputSchema.properties!.host), tool.name).toContain("Needs this daemon's owner (the stdio server, an HTTP owner token or unauthenticated loopback), not a scoped grant");
    }
    await cleanup();
  });

  // Both were lost once in a shortening (v9's first cut): an answer must not be reused for a later, similar question, and the
  // cross-run approval recommended for scheduled runs is for OpenRig's read tools only.
  it("keeps the answer-reuse guard and the read-tools scope of a cross-run approval", () => {
    expect(FRONT_DOOR_WORKFLOW).toContain("An answer covers only its question: a later one, even one like it, goes back to them.");
    expect(FRONT_DOOR_WORKFLOW).toContain("each run waits and shows the person only 'Needs your input', not the team's question, until they approve it or choose an approval that lasts across runs for OpenRig's read tools ('Always allow', or 'Allow for all scheduled runs'), where the app offers one.");
  });

  it("conditions hook delivery on an address issued to this conversation", () => {
    expect(FRONT_DOOR_WORKFLOW).toContain("addresses OpenRig issued to this conversation");
  });

  it("conditions both lasting approvals on the app offering them", () => {
    const approvalLines = FRONT_DOOR_WORKFLOW.split(/(?<=\.)\s+/).filter(line =>
      line.includes("an approval that lasts") || line.includes("approval that lasts across runs"));
    expect(approvalLines).toHaveLength(2);
    for (const line of approvalLines) expect(line).toContain("where the app offers one");
  });

  it("pins the front door's must-reach list to the lines the guard checks", () => {
    expect(FRONT_DOOR_MUST_REACH.map((m) => m.within)).toEqual([512, 2048, 2048, 2048, 2048, 4096, 4096]);
    for (const { text } of FRONT_DOOR_MUST_REACH) expect(FRONT_DOOR_WORKFLOW).toContain(text);
  });

  it("an empty or unfilled seat, as an app that doesn't fill in its settings passes it, is no seat: never the placeholder or an inherited seat", async () => {
    // What an app hands the server when it doesn't substitute its plugin settings, and what stays a seat.
    const cases: Array<[NodeJS.ProcessEnv, UnfilledSeat | undefined]> = [
      [{ OPENRIG_SESSION_NAME: "${user_config.seat}" }, { variable: "OPENRIG_SESSION_NAME", value: "${user_config.seat}" }],
      [{ OPENRIG_SESSION_NAME: "${input:seat}" }, { variable: "OPENRIG_SESSION_NAME", value: "${input:seat}" }],
      [{ OPENRIG_SESSION_NAME: "$SEAT" }, { variable: "OPENRIG_SESSION_NAME", value: "$SEAT" }],
      // An empty seat doesn't fall back to one inherited under the legacy name.
      [{ OPENRIG_SESSION_NAME: "", RIGGED_SESSION_NAME: "dev-impl@my-rig" }, { variable: "OPENRIG_SESSION_NAME", value: "" }],
      [{ RIGGED_SESSION_NAME: "${user_config.seat}" }, { variable: "RIGGED_SESSION_NAME", value: "${user_config.seat}" }],
      [{ OPENRIG_SESSION_NAME: "claude-app@my-rig" }, undefined],
      [{ RIGGED_SESSION_NAME: "claude-app@my-rig" }, undefined],
      [{}, undefined],
    ];
    for (const [given, dropped] of cases) {
      const env = { ...given };
      expect(dropUnfilledSeat(env), JSON.stringify(given)).toEqual(dropped);
      expect(env, JSON.stringify(given)).toEqual(dropped ? {} : given);
    }

    try {
      vi.stubEnv("OPENRIG_SESSION_NAME", "${user_config.seat}");
      vi.stubEnv("RIGGED_SESSION_NAME", "");
      const unfilledSeat = dropUnfilledSeat()!;
      // No request carries the placeholder as its sender, and whoami asks no daemon about it.
      expect(senderIdentityHeaders()).toEqual({});
      const quietGet = vi.fn(async () => ({ status: 200, data: {} }));
      await setup({ get: quietGet }, { frontDoor: true, unfilledSeat });
      const whoami = await mcpClient.callTool({ name: "rig_whoami", arguments: {} });
      expect(whoami.isError).toBeFalsy();
      expect(whoami.structuredContent).toMatchObject({ ok: true, seat: null, caller: { authenticated: false },
        unfilledSeat: { variable: "OPENRIG_SESSION_NAME", value: "${user_config.seat}" } });
      const message = (whoami.structuredContent as { message: string }).message;
      expect(message).toContain("OPENRIG_SESSION_NAME is \"${user_config.seat}\", a placeholder the app didn't fill in");
      expect(message).toContain("such as cursor@my-team");
      // An app that can't give a plugin's server a value is told what it can do, never only "set it in the env".
      expect(message).toContain("VS Code, Copilot CLI and Cursor can't give a plugin's server a value: add your own rig mcp serve --front-door server");
      expect(message).toContain("lasts only for that launch");
      expect(quietGet).not.toHaveBeenCalled();
      const owned = await mcpClient.callTool({ name: "rig_queue_list", arguments: { owned: true } });
      expect(owned.isError).toBe(true);
      const ownedText = (owned.content as Array<{ text: string }>)[0]!.text;
      expect(ownedText).toContain("rig_whoami says how to give it one");
      expect(ownedText).not.toContain("in its env");
      expect(quietGet).not.toHaveBeenCalled();
      await cleanup();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe("with no seat, messages, new tasks and chat go through as an unknown sender", () => {
    const UNKNOWN = /^unknown-mcp-[0-9a-f]{8}$/;
    const post = () => vi.fn(async (route: string, body?: unknown) => route === "/api/queue/create"
      ? { status: 201, data: { qitemId: (body as { qitemId: string }).qitemId, state: "pending" } }
      : route.startsWith("/api/rigs?") || route === "/api/rigs" ? { status: 200, data: [] } : { status: 200, data: { ok: true } });
    const sent = (fn: ReturnType<typeof post>, route: string) =>
      fn.mock.calls.filter(([path]) => path === route).map(([, body]) => body as Record<string, unknown>);
    const seatless = async (unfilled: string, fn: ReturnType<typeof post>, get?: (path: string) => Promise<DaemonResponse>,
      extra: Parameters<typeof createMcpServer>[1] = {}) => {
      vi.stubEnv("OPENRIG_SESSION_NAME", unfilled);
      vi.stubEnv("RIGGED_SESSION_NAME", "dev-impl@my-rig");
      const unfilledSeat = dropUnfilledSeat()!;
      await setup({ post: fn, ...(get ? { get } : {}) }, { frontDoor: true, unfilledSeat, ...extra });
      const whoami = await mcpClient.callTool({ name: "rig_whoami", arguments: {} });
      return (whoami.structuredContent as { unknownSender: string }).unknownSender;
    };

    // Slice 15: a seatless connection's new task asks for an issued return route by default, so the team's questions come
    // back to this conversation, and a stdio server records the conversation's key beside it for the openrig plugin's hooks.
    it("a new task asks for an issued return route by default, records this conversation's key, and its note says where the questions go", async () => {
      try {
        const fn = post();
        const label = await seatless("${user_config.seat}", fn, undefined, { conversationKey: () => "claude:1a2b3c4d.5000:4242" });
        expect(label).toMatch(UNKNOWN);
        // No request carries the placeholder or the inherited legacy seat: there's no sender header at all.
        expect(senderIdentityHeaders()).toEqual({});

        // A key the caller names (another conversation's, say) is dropped: only the one this server derived is recorded.
        const result = await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "lead@my-team", body: "Check the build.",
          tags: ["mission:m", "conversation-key:claude:1a2b3c4d.6000:5151"] } });
        expect(result.isError).toBeFalsy();
        const [create] = sent(fn, "/api/queue/create");
        // The issued address is the row's declared sender (claimed:v1), so no body sender is sent.
        expect(create).toMatchObject({ destinationSession: "lead@my-team", returnRoute: "auto", tags: ["mission:m", "conversation-key:claude:1a2b3c4d.5000:4242"] });
        expect(create).not.toHaveProperty("sourceSession");
        expect(create!.body).toBe(`[Unknown sender ${label}: this app has no OpenRig seat (OPENRIG_SESSION_NAME is "\${user_config.seat}", a placeholder the app didn't fill in).`
          + ` Its MCP client says it is "test-client 1.0.0". Its team's questions come back to this conversation's issued return route.]\n\nCheck the build.`);
        expect(JSON.stringify(create)).not.toContain("dev-impl@my-rig");
        expect(result.structuredContent).not.toHaveProperty("unknownSender");
        await cleanup();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("with no conversation key (another app, an HTTP connection) asks for no route; a route the caller names is sent as given", async () => {
      try {
        for (const extra of [{ conversationKey: () => null }, {}]) {
          const fn = post();
          const label = await seatless("", fn, undefined, extra);
          await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "lead@my-team", body: "Check the build." } });
          await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "lead@my-team", body: "Check the build.", returnRoute: "auto",
            tags: ["conversation-key:claude:1a2b3c4d.6000:5151"] } });
          await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "lead@my-team", body: "Check the build.", returnRoute: "front@kernel" } });
          const [plain, auto, named] = sent(fn, "/api/queue/create");
          // Nothing could read an issued address here: the create is as before, from the unknown sender, with no route.
          expect(plain).toMatchObject({ sourceSession: label });
          expect(plain).not.toHaveProperty("returnRoute");
          expect(String(plain!.body)).toContain("There's no return address: it follows this by its task id.]");
          // Asked for, auto is sent, with no key to record, and none the caller named.
          expect(auto).toMatchObject({ returnRoute: "auto" });
          expect(auto).not.toHaveProperty("sourceSession");
          expect(auto!.tags).toEqual([]);
          // A named route keeps the unknown sender as the source.
          expect(named).toMatchObject({ returnRoute: "front@kernel", sourceSession: label });
          await cleanup();
        }
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("a message says so in its text and stays unsigned; a chat message declares the unknown sender", async () => {
      try {
        const fn = post();
        const get = vi.fn(async (route: string) => route.startsWith("/api/rigs")
          ? { status: 200, data: [{ id: "rig-1", name: "my-team" }] } : { status: 200, data: {} });
        const label = await seatless("", fn, get);
        await mcpClient.callTool({ name: "rig_send", arguments: { session: "lead@my-team", text: "Is the build green?" } });
        const [send] = sent(fn, "/api/transport/send");
        expect(send!.text).toBe(`[Unknown sender ${label}: this app has no OpenRig seat (OPENRIG_SESSION_NAME is empty).`
          + ` Its MCP client says it is "test-client 1.0.0". There's no return address.]\nIs the build green?`);
        expect(send).not.toHaveProperty("sender");
        expect(send).not.toHaveProperty("actorSession");

        await mcpClient.callTool({ name: "rig_chatroom_send", arguments: { rigName: "my-team", body: "Hello team" } });
        const chat = fn.mock.calls.find(([path]) => /\/chat\/send$/.test(path))?.[1] as Record<string, unknown> | undefined;
        expect(chat).toMatchObject({ sender: label });
        expect(String(chat?.body)).toMatch(/^\[Unknown sender unknown-mcp-[0-9a-f]{8}: .* There's no return address\.\]\nHello team$/);
        await cleanup();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("two seatless servers are two unknown senders, and the writes that need an author still carry none", async () => {
      try {
        const first = await seatless("${user_config.seat}", post());
        await cleanup();
        const fn = post();
        const second = await seatless("${user_config.seat}", fn);
        // Never one shared label: a delegated decision compares the asker with the decider, so two apps must not match.
        expect(first).toMatch(UNKNOWN);
        expect(second).toMatch(UNKNOWN);
        expect(second).not.toBe(first);

        for (const [name, args] of [
          ["rig_queue_claim", { qitemId: "qitem-a" }],
          ["rig_queue_update", { qitemId: "qitem-a", state: "done", closureReason: "no-follow-on", resolution: "done" }],
          ["rig_queue_handoff", { qitemId: "qitem-a", to: "lead@my-team", body: "next" }],
          ["rig_queue_unclaim", { qitemId: "qitem-a" }],
          ["rig_queue_decide", { qitemId: "qitem-a", applicationId: "app-1", choices: [{ chosen: "yes" }], reason: "because", reversible: true }],
        ] as const) {
          fn.mockClear();
          await mcpClient.callTool({ name, arguments: args as unknown as Record<string, unknown> });
          // Each tool reached the daemon, so the check below isn't vacuous.
          expect(fn.mock.calls.length, name).toBeGreaterThan(0);
          for (const [, body] of fn.mock.calls) {
            const text = JSON.stringify(body ?? {});
            expect(text, name).not.toContain("unknown-mcp-");
            expect(text, name).not.toMatch(/"(sourceSession|actorSession|fromSession|destinationSession|actor|sender)":/);
          }
        }
        await cleanup();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("servers given their process's unknown sender all write as it, as HTTP's per-request servers do", async () => {
      try {
        const shared = mintUnknownSender();
        expect(shared).toMatch(UNKNOWN);
        const bodies: unknown[] = [];
        for (const request of [1, 2]) {
          const fn = post();
          expect(await seatless("${user_config.seat}", fn, undefined, { unknownSender: shared }), `request ${request}`).toBe(shared);
          await mcpClient.callTool({ name: "rig_queue_create", arguments: { qitemId: "qitem-retry", destination: "lead@my-team", body: "Check the build." } });
          const [create] = sent(fn, "/api/queue/create");
          expect(create, `request ${request}`).toMatchObject({ qitemId: "qitem-retry", sourceSession: shared });
          bodies.push(create!.body);
          await cleanup();
        }
        // A retry with the same id carries the same source and body, so the daemon's id-reuse check matches it.
        expect(bodies[1]).toBe(bodies[0]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("a seat, from the environment or a grant, keeps its own identity: no unknown sender and no note", async () => {
      try {
        vi.stubEnv("OPENRIG_SESSION_NAME", "claude-app@my-rig");
        const fn = post();
        await setup({ post: fn });
        await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "lead@my-team", body: "Check the build." } });
        const [fromEnv] = sent(fn, "/api/queue/create");
        expect(fromEnv).not.toHaveProperty("sourceSession");
        // A seat is its own return address: no route is asked for and no key recorded unless the caller names one.
        expect(fromEnv).not.toHaveProperty("returnRoute");
        expect(fromEnv!.tags).toBeUndefined();
        expect(fromEnv!.body).toBe("Check the build.");
        expect(senderIdentityHeaders()).toEqual({ "X-OpenRig-Session": "claude-app@my-rig" });
        await cleanup();

        vi.stubEnv("OPENRIG_SESSION_NAME", "");
        dropUnfilledSeat();
        const granted = post();
        const grant: McpAccess = { principal: "grant-1", owner: false, rigs: ["my-team"], roots: [], workspace: false };
        await setup({ post: granted, get: vi.fn(async () => ({ status: 200, data: [] })) }, { seat: "hosted@my-team", access: grant });
        await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "lead@my-team", body: "Check the build." } });
        const [fromGrant] = sent(granted, "/api/queue/create");
        expect(fromGrant).not.toHaveProperty("sourceSession");
        expect(fromGrant!.body).toBe("Check the build.");
        await cleanup();
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("the queue tools return structured content; every error a tool returns carries one shape and keeps its old text", async () => {
    // The queue's missing-item read answers with its code alone, as GET /api/queue/:qitemId does.
    const missing = { error: "qitem_not_found" };
    const getFn = vi.fn(async (path: string) => {
      if (path === "/api/queue/qitem-1") return { status: 200, data: { qitemId: "qitem-1", state: "done" } };
      if (path === "/api/queue/qitem-1/transitions") return { status: 200, data: [{ state: "done" }] };
      if (path === "/api/queue/qitem-x") return { status: 404, data: missing };
      if (path === "/api/queue/qitem-y") return { status: 409, data: { error: "not-found", message: "No pending decision has that id." } };
      if (path.startsWith("/api/queue/list")) return { status: 200, data: [{ qitemId: "qitem-1" }] };
      return { status: 404, data: {} };
    });
    const postFn = vi.fn(async () => { throw new DaemonConnectionError("Cannot reach the OpenRig daemon at http://127.0.0.1:9999"); });
    await setup({ get: getFn, post: postFn });

    const shown = await mcpClient.callTool({ name: "rig_queue_show", arguments: { qitemId: "qitem-1" } });
    expect(shown.structuredContent).toEqual({ item: { qitemId: "qitem-1", state: "done" }, transitions: [{ state: "done" }] });
    const listed = await mcpClient.callTool({ name: "rig_queue_list", arguments: { destination: "dev-impl@my-rig" } });
    expect(listed.structuredContent).toEqual({ items: [{ qitemId: "qitem-1" }] });

    const notFound = await mcpClient.callTool({ name: "rig_queue_show", arguments: { qitemId: "qitem-x" } });
    expect(notFound.isError).toBe(true);
    expect((notFound.content as Array<{ text: string }>)[0]!.text).toBe(JSON.stringify(missing));
    expect(notFound.structuredContent).toEqual({ ok: false, code: "qitem_not_found", message: "qitem_not_found", status: 404 });
    // An error beside a message is the route's code, whatever its spelling, and the message stays readable.
    const paired = await mcpClient.callTool({ name: "rig_queue_show", arguments: { qitemId: "qitem-y" } });
    expect(paired.structuredContent).toEqual({ ok: false, code: "not-found", message: "No pending decision has that id.", status: 409 });

    const unreachable = await mcpClient.callTool({ name: "rig_queue_claim", arguments: { qitemId: "qitem-1" } });
    expect((unreachable.content as Array<{ text: string }>)[0]!.text).toBe("Cannot reach the OpenRig daemon at http://127.0.0.1:9999");
    expect(unreachable.structuredContent).toEqual({ ok: false, code: "daemon_unreachable", message: "Cannot reach the OpenRig daemon at http://127.0.0.1:9999" });
    await cleanup();
  });

  it("rig_queue_show names where a handed-on item went, and says when it can't tell", async () => {
    const lists: string[] = [];
    const getFn = vi.fn(async (path: string) => {
      if (path === "/api/queue/qitem-remote") return { status: 200, data: { qitemId: "qitem-remote", state: "handed-off", closureReason: "handed_off_to", closureTarget: "qitem-remote-successor@mock-host" } };
      if (path === "/api/queue/qitem-done") return { status: 200, data: { qitemId: "qitem-done", state: "done", closureReason: "handed_off_to", closureTarget: "qa@team" } };
      if (path === "/api/queue/qitem-old") return { status: 200, data: { qitemId: "qitem-old", state: "handed-off", closureReason: "handed_off_to", closureTarget: "qa@team" } };
      if (path.endsWith("/transitions")) return { status: 200, data: [] };
      if (path.startsWith("/api/queue/list")) {
        lists.push(path);
        // A daemon without the filter answers the unfiltered list; the newer one answers only the successors.
        if (path.includes("handedOffFrom=qitem-old")) return { status: 200, data: [{ qitemId: "qitem-unrelated", handedOffFrom: null }] };
        return { status: 200, data: [
          { qitemId: "qitem-next", destinationSession: "qa@team", state: "pending", handedOffFrom: "qitem-done" },
          { qitemId: "qitem-earlier", destinationSession: "dev@team", state: "done", handedOffFrom: "qitem-done" },
        ] };
      }
      return { status: 404, data: {} };
    });
    await setup({ get: getFn });
    const successor = async (qitemId: string) => ((await mcpClient.callTool({ name: "rig_queue_show", arguments: { qitemId } })).structuredContent as { successor: unknown }).successor;

    // A cross-host handoff is named from its closure target, not fetched.
    expect(await successor("qitem-remote")).toEqual({ qitemId: "qitem-remote-successor", host: "mock-host" });
    expect(lists).toEqual([]);
    // A handoff-and-complete closes the source done, and it still has a successor: the newest, with the others named.
    expect(await successor("qitem-done")).toEqual({ qitemId: "qitem-next", destinationSession: "qa@team", state: "pending", otherSuccessors: ["qitem-earlier"] });
    // A daemon that ignored the filter can't say which item is the successor.
    expect(await successor("qitem-old")).toEqual({ unknown: true, code: "filter_unsupported" });

    const listed = await mcpClient.callTool({ name: "rig_queue_list", arguments: { handedOffFrom: "qitem-old" } });
    expect(listed.isError).toBe(true);
    expect(listed.structuredContent).toMatchObject({ ok: false, code: "filter_unsupported" });
    // handedOffFrom reads any state and any rig, so neither default narrows it.
    expect(lists.at(-1)).not.toContain("activeOnly");
    expect(lists.at(-1)).not.toContain("rig=");
    await cleanup();
  });

  it("rig_team says why there's no lead: none authored, or a daemon that doesn't report one", async () => {
    const detail = { rig: { id: "rig-1", name: "my-rig" }, nodes: [{ id: "n1", logicalId: "dev.impl" }], edges: [] };
    let served: Record<string, unknown> = { ...detail, representative: null };
    const getFn = vi.fn(async (path: string) => {
      if (path.startsWith("/api/rigs/summary")) return { status: 200, data: [{ id: "rig-1", name: "my-rig" }] };
      if (path === "/api/rigs/rig-1") return { status: 200, data: served };
      if (path === "/api/rigs/rig-1/nodes") return { status: 200, data: [{ logicalId: "dev.impl", canonicalSessionName: "dev-impl@my-rig", agentActivity: { state: "idle" }, activityState: null }] };
      return { status: 404, data: {} };
    });
    await setup({ get: getFn });
    const team = async () => (await mcpClient.callTool({ name: "rig_team", arguments: { rigId: "my-rig" } })).structuredContent as { lead: unknown; leadNote?: string; seats: Array<{ activity: string }> };

    const none = await team();
    expect(none.lead).toBeNull();
    expect(none.leadNote).toContain("No single lead");
    expect(none.seats[0]!.activity).toBe("idle");
    served = detail;
    expect((await team()).leadNote).toContain("doesn't report");
    await cleanup();
  });

  it("rig_team adds the rig's hosted members (marked hosted, on this host, not a node), and says when it can't tell", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-rosters-"));
    const member = (seat: string, host: string, extra: Record<string, unknown> = {}) =>
      ({ seat, host, capabilities: ["web research"], engagement: ["delegate"], use_when: "Current sources", why: "Searches the web", hosted: true, ...extra });
    fs.writeFileSync(path.join(folder, "a.json"), JSON.stringify({ version: 1, id: "research", name: "Research", purpose: "Find things",
      curator: { seat: "dev-impl@my-rig", host: "host-a" }, updated_at: "2026-10-26",
      members: [
        member("grok@my-rig", "host-a", { caveat: "Text only" }),
        member("dev-impl@my-rig", "host-a"), // a node with a session: a seat
        member("dev-qa@my-rig", "host-a"), // a node not launched yet (no session): still a seat
        member("old@my-rig", "host-a", { hosted: undefined }), // a stale entry not marked hosted
        member("bot@my-rig", "host-b"), // another host's
        member("grok@other-rig", "host-a"), // another rig's
      ] }));
    fs.writeFileSync(path.join(folder, "b.json"), "{ not json");
    let hostSelfId: string | null = "host-a";
    let checkIns: unknown = { hostId: "host-a", members: [{ seat: "grok@my-rig", rung: true, status: "check-in-overdue",
      lastCheckInAt: "2026-10-26T09:00:00.000Z", expectedMinutes: 60, reporter: "openrig-observed" }] };
    const getFn = vi.fn(async (p: string) => {
      if (p === "/api/queue/hosted-members") return checkIns === null ? { status: 404, data: {} } : { status: 200, data: checkIns };
      if (p.startsWith("/api/rigs/summary")) return { status: 200, data: [{ id: "rig-1", name: "my-rig" }] };
      if (p === "/api/rigs/rig-1") return { status: 200, data: { rig: { id: "rig-1", name: "my-rig" }, nodes: [{ id: "n1", logicalId: "dev.impl" }, { id: "n2", logicalId: "dev.qa" }], edges: [], representative: null } };
      if (p === "/api/rigs/rig-1/nodes") return { status: 200, data: [
        { logicalId: "dev.impl", canonicalSessionName: "dev-impl@my-rig", hostSelfId, agentActivity: { state: "idle" }, activityState: null },
        { logicalId: "dev.qa", canonicalSessionName: null, hostSelfId, activityState: null },
      ] };
      if (p.startsWith("/api/queue/list?") && new URLSearchParams(p.split("?")[1]).get("destinationSession") === "grok@my-rig") return { status: 200, data: [
        { qitemId: "q-old", destinationSession: "grok@my-rig", lastNudgeAttempt: "2026-10-26T10:00:00.000Z", lastNudgeWireResult: "failed:webhook (GROK_WAKE_URL) answered 500" },
        { qitemId: "q-new", destinationSession: "grok@my-rig", lastNudgeAttempt: "2026-10-26T11:00:00.000Z", lastNudgeWireResult: "wake-accepted:webhook (GROK_WAKE_URL) answered 202" },
        { qitemId: "q-unrung", destinationSession: "grok@my-rig", lastNudgeAttempt: null, lastNudgeWireResult: null },
        // A daemon that ignored the filter: another seat's ring doesn't count.
        { qitemId: "q-other", destinationSession: "lead@my-rig", lastNudgeAttempt: "2026-10-26T12:00:00.000Z", lastNudgeWireResult: "verified" },
      ] };
      return { status: 404, data: {} };
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const presence = path.join(folder, "presence.json");
    fs.writeFileSync(presence, JSON.stringify({ version: 1, seats: { "grok@my-rig": { grant: "grok", lastCallAt: "2026-10-26T11:05:00.000Z" } } }));
    const connectTo = async (rostersFolder: string) => {
      const server = createMcpServer(mockClient({ get: getFn }), { rostersFolder: () => rostersFolder, presenceFile: () => presence });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      return { team: async () => (await client.callTool({ name: "rig_team", arguments: { rigId: "my-rig" } })).structuredContent as { hostedMembers: unknown[]; hostedMembersNote?: string },
        close: async () => { await client.close(); await server.close(); } };
    };
    const blocked = path.join(folder, "a-file");
    fs.writeFileSync(blocked, "not a folder");
    const [here, unreachable] = [await connectTo(folder), await connectTo(path.join(blocked, "rosters"))];
    try {
      const found = await here.team();
      expect(found.hostedMembers).toEqual([{ session: "grok@my-rig", roster: "research", capabilities: ["web research"], useWhen: "Current sources",
        caveat: "Text only", pane: null, activity: "unknown",
        presence: { lastCallAt: "2026-10-26T11:05:00.000Z", lastWakeScope: "the latest ring among its 50 most recent rows",
          lastWake: { at: "2026-10-26T11:00:00.000Z", result: "wake-accepted:webhook (GROK_WAKE_URL) answered 202", qitemId: "q-new" },
          checkIn: { status: "check-in-overdue", lastCheckInAt: "2026-10-26T09:00:00.000Z", expectedMinutes: 60, onRequest: false } } }]);
      // A daemon that gives no check-in status (an older one) leaves it unknown, with the reason, never a guess.
      checkIns = null;
      expect(((await here.team()).hostedMembers[0] as { presence: { checkIn: unknown } }).presence.checkIn)
        .toEqual({ status: "unknown", lastCheckInAt: null, expectedMinutes: null, onRequest: false, reason: "this daemon gave no check-in status" });
      // A scoped caller gets a generic note; the file names and errors go to this server's log.
      expect(found.hostedMembersNote).toBe("Some rosters couldn't be read, so hosted members may be missing.");
      expect(log.mock.calls.flat().join(" ")).toContain("b.json");
      // A folder that can't be inspected isn't "no rosters".
      expect(await unreachable.team()).toMatchObject({ hostedMembers: [], hostedMembersNote: "Some rosters couldn't be read, so hosted members may be missing." });
      // With this daemon's host id unknown (none on the nodes, none from health), it says so instead of listing none.
      hostSelfId = null;
      const unknown = await here.team();
      expect(unknown.hostedMembers).toEqual([]);
      expect(unknown.hostedMembersNote).toContain("host id isn't known");
    } finally {
      await here.close();
      await unreachable.close();
      log.mockRestore();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("the context reads return bounded summaries, cut long text and say so, and keep a route's hint as the message", async () => {
    const slice = (name: string, missionId: string, status = "active") => ({ name, missionId, displayName: name, status, description: null, qitemCount: 2, lastActivityAt: null, slicePath: `/abs/${name}`, readiness: { big: true } });
    const getFn = vi.fn(async (path: string) => {
      if (path === "/api/slices") return { status: 200, data: { slices: [slice("s1", "m1"), slice("s2", "m1"), slice("s3", "m2")], totalCount: 3 } };
      if (path === "/api/slices?filter=done") return { status: 503, data: { error: "slices_root_not_configured", hint: "Run rig config init-workspace" } };
      if (path === "/api/slices?filter=closed") return { status: 200, data: { slices: [slice("s-closed", "m1", "closed")], totalCount: 1 } };
      if (path === "/api/missions/m1") return { status: 200, data: { missionId: "m1", missionPath: "/abs/m1", status: "active", readiness: { big: true }, slices: [slice("s1", "m1")] } };
      if (path.startsWith("/api/context-packs/library/by-ref")) return { status: 200, data: { relativePath: "world", name: "world", version: "1", purpose: "the world", sourcePath: "/abs", files: [{ path: "a.md", role: "atom", summary: null, estimatedTokens: 10, absolutePath: "/abs/a.md" }] } };
      if (path.startsWith("/api/context-packs/library/resolve-address")) return { status: 200, data: { address: "world/a.md", packRef: "world", filePath: "a.md", text: "x".repeat(50_000) } };
      return { status: 404, data: {} };
    });
    await setup({ get: getFn });
    const rigSlicesTool = (await mcpClient.listTools()).tools.find((t) => t.name === "rig_slices");
    expect((rigSlicesTool?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined)?.filter?.enum).toEqual([
      "all",
      "active",
      "done",
      "closed",
      "blocked",
    ]);
    const call = async (name: string, args: Record<string, unknown>) => await mcpClient.callTool({ name, arguments: args });

    const slices = (await call("rig_slices", { missionId: "m1", limit: 1 })).structuredContent as { slices: Array<Record<string, unknown>>; totalCount: number; truncated: boolean };
    expect(slices).toMatchObject({ totalCount: 2, truncated: true });
    expect(slices.slices).toEqual([{ name: "s1", missionId: "m1", displayName: "s1", status: "active", description: null, qitemCount: 2, lastActivityAt: null }]);
    expect((await call("rig_slices", { filter: "done" })).structuredContent).toEqual({ ok: false, code: "slices_root_not_configured", message: "Run rig config init-workspace", status: 503 });
    const closedSlices = await call("rig_slices", { filter: "closed" });
    expect(closedSlices.isError).not.toBe(true);
    expect(closedSlices.structuredContent).toEqual({
      slices: [{ name: "s-closed", missionId: "m1", displayName: "s-closed", status: "closed", description: null, qitemCount: 2, lastActivityAt: null }],
      totalCount: 1,
      truncated: false,
    });

    const mission = (await call("rig_mission", { missionId: "m1" })).structuredContent as Record<string, unknown>;
    expect(mission).toEqual({ missionId: "m1", status: "active", slices: [expect.objectContaining({ name: "s1" })] });

    const pack = (await call("rig_context_pack", { ref: "world" })).structuredContent as Record<string, unknown>;
    expect(pack).toEqual({ ref: "world", name: "world", version: "1", purpose: "the world", files: [{ path: "a.md", role: "atom", summary: null, estimatedTokens: 10 }] });

    const got = (await call("rig_context_get", { address: "world/a.md" })).structuredContent as { text: string; truncated?: boolean; totalChars?: number };
    expect(got.text.length).toBe(48_000);
    expect(got).toMatchObject({ truncated: true, totalChars: 50_000 });
    await cleanup();
  });

  it("cuts long context text before an emoji instead of through it", async () => {
    const text = `${"x".repeat(47_999)}🚀${"y".repeat(10)}`;
    await setup({ get: vi.fn(async (path: string) => path.startsWith("/api/context-packs/library/resolve-address")
      ? { status: 200, data: { address: "world/a.md", packRef: "world", filePath: "a.md", text } }
      : { status: 404, data: {} }) });
    const got = (await mcpClient.callTool({ name: "rig_context_get", arguments: { address: "world/a.md" } })).structuredContent as { text: string };
    expect(got).toMatchObject({ text: "x".repeat(47_999), truncated: true, totalChars: 48_011 });
    await cleanup();
  });

  it("gives the client short instructions on the seat, durable delegation and reserved questions", async () => {
    await setup();
    const instructions = mcpClient.getInstructions() ?? "";
    expect(instructions).toContain("OPENRIG_SESSION_NAME");
    expect(instructions).toContain("rig_queue_create");
    expect(instructions).toContain("not idle");
    expect(instructions).toContain("reserved for a person");
    expect(instructions).toContain("beside their answers and never as one");
    await cleanup();
  });

  it("carries the member workflow as one versioned text, quoted word for word in the hosted-members doc", async () => {
    await setup();
    const instructions = mcpClient.getInstructions() ?? "";
    expect(MEMBER_WORKFLOW).toContain(`(${MEMBER_WORKFLOW_VERSION})`);
    expect(instructions).toContain(MEMBER_WORKFLOW);
    // The inbox, the claim before work, and keeping an item blocked while a person is asked.
    for (const part of ["rig_queue_list with owned set", "rig_queue_claim", "blockedOn that person", "blockedOn that new qitemId"]) expect(MEMBER_WORKFLOW).toContain(part);
    // v2: the closure reason a finished item takes, and scope described from the grant, not the tool list.
    for (const part of ["closure reason no-follow-on", "a listed tool isn't access", "names the shared roots you may read"]) expect(MEMBER_WORKFLOW).toContain(part);
    // v3: an item titled "Checked on …" is OpenRig's check on other work, to act on, not a task to close.
    // v4: requester questions use the imported work's route, never its copied sender name.
    expect(MEMBER_WORKFLOW_VERSION).toBe("member-workflow/v4");
    expect(MEMBER_WORKFLOW).toContain("An item titled \"Checked on …\" is OpenRig's check on other work, not a task: act on the item it names, or the items it lists, and the check closes itself.");
    const doc = fs.readFileSync(new URL("../../../docs/reference/hosted-members.md", import.meta.url), "utf8");
    expect(doc).toContain(`> ${MEMBER_WORKFLOW}`);
    for (const old of ["member-workflow/v1", "member-workflow/v2", "member-workflow/v3"]) expect(doc).not.toContain(old);
    await cleanup();
  });

  it("names the closure reasons rig_queue_update takes, finished work first", async () => {
    await setup();
    const { tools } = await mcpClient.listTools();
    const update = tools.find((tool) => tool.name === "rig_queue_update");
    const reason = (update?.inputSchema as { properties?: Record<string, { description?: string }> } | undefined)?.properties?.closureReason?.description ?? "";
    expect(reason).toContain("no-follow-on for finished work");
    for (const value of ["handed_off_to", "denied", "canceled", "escalation", "superseded"]) expect(reason).toContain(value);
    expect(reason).not.toContain("completed");
    await cleanup();
  });

  it("lets a grant change an item's tags only when the item's owner is in its scope, as rig_queue_update does", async () => {
    // A team seat's item handed to another team: readable by the grant (its sender is in scope), not its to change.
    const row = { qitemId: "qitem-away", sourceSession: "dev@team", destinationSession: "qa@other", state: "pending", tags: ["mission:a"] };
    const post = vi.fn(async () => ({ status: 200, data: { qitemId: "qitem-away", added: ["mission:b"], removed: ["mission:a"], changed: true } }));
    const server = createMcpServer(mockClient({ get: async () => ({ status: 200, data: row }), post }), { seat: "dev@team",
      access: { principal: "p-1", owner: false, rigs: ["team"], roots: [], workspace: false } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const member = new Client({ name: "member-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await member.connect(clientTransport);
    const r = await member.callTool({ name: "rig_queue_tag", arguments: { qitemId: "qitem-away", remove: ["mission:a"], add: ["mission:b"] } });
    expect(r.structuredContent).toMatchObject({ code: "out_of_scope" });
    expect(post).not.toHaveBeenCalled();
    await member.close();
    await server.close();
  });

  it("gives an external caller its request workflow without member tools or authority", async () => {
    const server = createMcpServer(mockClient(), { seat: "cus-1-caller@team",
      access: { principal: "cus-1", owner: false, rigs: ["team"], roots: [], workspace: false, external: { objects: { queue: ["create", "show", "list"] } } } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const external = new Client({ name: "external-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await external.connect(clientTransport);
    const instructions = external.getInstructions() ?? "";
    expect(instructions).toContain("reserved for a person");
    expect(instructions).not.toContain(MEMBER_WORKFLOW_VERSION);
    expect(instructions).not.toContain("basically authorized");
    expect(instructions).toContain("You may omit destination");
    // Asked to "send my Claude assistant one request" on a team with four Claude seats, a client picked one from its own history.
    // Without rig_team it can't list the team, and its destinations aren't other connected assistants: it's told only to ask.
    expect(instructions).toContain(ASK_UNLISTED);
    expect(instructions).not.toContain("list the team's members");
    expect(instructions).not.toContain("no longer on the team");
    expect(instructions).not.toContain("closed unanswered");
    expect(instructions).not.toMatch(/picked up|pick it up/);
    expect(instructions).not.toMatch(/rig_whoami|rig_team|rig_queue_handoff|rig_queue_decide/);
    await external.close();
    await server.close();
  });

  it("an external request grant with team/list lists the team before asking which assistant, and says when another connected one picks up", async () => {
    const server = createMcpServer(mockClient(), { seat: "cus-1-caller@team",
      access: { principal: "cus-1", owner: false, rigs: ["team"], roots: [], workspace: false, external: { objects: { queue: ["create", "show", "list"], team: ["list"] } } } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const external = new Client({ name: "external-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await external.connect(clientTransport);
    const instructions = external.getInstructions() ?? "";
    expect(instructions).toContain(`${ASK_LISTED} ${ASK_CONNECTED_PICKUP} ${ASK_GO_AHEAD} ${ASK_REMOVED_FACT}`);
    expect(instructions).not.toContain(ASK_RUNNING_PICKUP);
    expect(instructions).not.toContain(ASK_SENT_ANYWAY);
    await external.close();
    await server.close();
  });

  it.each([
    ["a full inbox grant", { queue: ["create", "show", "list", "claim", "update"], team: ["list"] }],
    ["a narrow inbox grant", { queue: ["claim", "update"] }],
  ])("%s's instructions name only tools its connection offers", async (_label, objects) => {
    const server = createMcpServer(mockClient(), { seat: "cus-1-caller@team",
      access: { principal: "cus-1", owner: false, rigs: ["team"], roots: [], workspace: false, external: { objects } } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const external = new Client({ name: "external-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await external.connect(clientTransport);
    const instructions = external.getInstructions() ?? "";
    const offered = new Set((await external.listTools()).tools.map((tool) => tool.name));
    const named = [...new Set(instructions.match(/\brig_[a-z_]+/g) ?? [])];
    expect(instructions).toContain("claim it (rig_queue_claim)");
    expect(named.filter((tool) => !offered.has(tool))).toEqual([]);
    expect(instructions).not.toMatch(/rig_whoami|rig_queue_handoff|rig_queue_decide/);
    expect(instructions.includes("rig_team")).toBe(offered.has("rig_team"));
    // Only a grant that can hand the team work is told to ask which assistant the person means; with team/list it lists the
    // team first and may reach another connected assistant, so it's told when that one picks the request up.
    expect(instructions.includes("ask which")).toBe(offered.has("rig_queue_create"));
    if (offered.has("rig_queue_create")) expect(instructions).toContain(`${ASK_LISTED} ${ASK_CONNECTED_PICKUP} ${ASK_GO_AHEAD} ${ASK_REMOVED_FACT}`);
    // A grant that can send and read back what it sent carries the retry rule; one that only works its inbox doesn't.
    expect(instructions.includes(RETRY_RULE)).toBe(offered.has("rig_queue_create"));
    // Core's rig_queue_create never offers requesterOf, so the old "check tools/list for requesterOf" probe always ended in
    // "unsupported" here: it's said directly now. (A hub's own list may offer it; Core's network connector checks that.)
    expect(instructions).not.toContain("requesterOf");
    expect(instructions.includes("asking the requester is unsupported here")).toBe(offered.has("rig_queue_create"));
    if (offered.has("rig_queue_create")) {
      expect(instructions).toContain("write no question or name-based fallback");
      expect(instructions).toContain("A person address is not a blocker this scoped connection may name");
      expect(instructions).toContain("canceled, denied or failed is not approval");
    }
    await external.close();
    await server.close();
  });

  it("names rig_queue_show in rig_queue_create's description only for a grant that offers it", async () => {
    const createDescription = async (objects: Record<string, string[]>) => {
      const server = createMcpServer(mockClient(), { seat: "cus-1-caller@team",
        access: { principal: "cus-1", owner: false, rigs: ["team"], roots: [], workspace: false, external: { objects } } });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "create-only", version: "1.0.0" });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const description = (await client.listTools()).tools.find((tool) => tool.name === "rig_queue_create")?.description ?? "";
      await client.close();
      await server.close();
      return description;
    };
    const createOnly = await createDescription({ queue: ["create"] });
    expect(createOnly).not.toContain("rig_queue_show");
    expect(createOnly).toContain("Pass a qitemId you choose, and retry an uncertain create (a timeout, or an error after sending) only with that same id, never a new one");
    expect(await createDescription({ queue: ["create", "show"] })).toContain("check rig_queue_show with that qitemId first, and retry only with the same id, never a new one.");
  });

  it("a network grant's tool descriptions carry the request rules on their own, for a client that drops instructions", async () => {
    const server = createMcpServer(mockClient(), { seat: "cus-1-caller@team",
      access: { principal: "cus-1", owner: false, rigs: ["team"], roots: [], workspace: false,
        external: { objects: { queue: ["create", "show", "list", "claim", "update"], team: ["list"] } } } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const external = new Client({ name: "external-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await external.connect(clientTransport);
    const described = new Map((await external.listTools()).tools.map((tool) => [tool.name, tool.description ?? ""]));
    // Send: choose the id, check by it, retry only with it; the pickup is the recipient's; a no-requests seat is said after.
    expect(described.get("rig_queue_create")).toContain("Pass a qitemId you choose, so an uncertain create can be checked: if the call times out or errors after sending, check rig_queue_show with that qitemId first, and retry only with the same id, never a new one.");
    expect(described.get("rig_queue_create")).toContain("When it's picked up depends on that assistant: rig_team shows how each one checks for requests, where that's known.");
    expect(described.get("rig_queue_create")).toContain("requestsAdvisory says so");
    // Answer: on the same item, where its sender reads it.
    expect(described.get("rig_queue_update")).toContain("the answer in resolution, which the item keeps and its sender reads on this same item");
    expect(described.get("rig_queue_show")).toContain("this is where its answer is");
    // Who to send to: an address as listed, and which ones take no requests.
    expect(described.get("rig_team")).toContain("Send to an address exactly as shown.");
    expect(described.get("rig_team")).toContain("An entry with takesRequests: false is one whose owner says it takes no requests");
    await external.close();
    await server.close();
  });

  it("a member's instructions keep every shared paragraph word for word", async () => {
    const instructions = mcpClient.getInstructions() ?? "";
    for (const paragraph of [
      "This server reaches an OpenRig team as one seat: the one named by OPENRIG_SESSION_NAME where the server was configured, or, over authenticated HTTP, the seat of the caller's grant (rig_whoami shows which, and whether the caller is authenticated; rig_team shows a rig's seats and its lead). The daemon attributes this server's writes to that seat.",
      "To hand work to a seat, use rig_queue_create and keep its qitemId; read the answer later with rig_queue_show, which names the next item when the work was handed off. To pass on work this seat holds, use rig_queue_handoff rather than closing it and creating another, so the work stays one chain. Queue items are durable: they outlive this conversation and this server.",
      "Tools marked read-only change nothing. A seat whose activity is unknown is not idle, and an accepted request (a restore's attemptId) is not a finished one.",
      "A question reserved for a person is theirs to answer: don't answer it on their behalf. rig_queue_decide records a decision only inside the decision room of the mode they have on, beside their answers and never as one.",
    ]) expect(instructions).toContain(paragraph);
    // A member works items rather than relaying a person's request, so it isn't told to ask which assistant they mean.
    expect(instructions).not.toContain("ask which");
  });

  it("shows a connected assistant's person plain titles and openings, keeping each tool's rules and hints", async () => {
    // What a person sees: each tool's title and the first sentence of its description.
    const plain: Record<string, [title: string, sentence: string]> = {
      rig_queue_list: ["List my OpenRig requests", "Lists the requests addressed to this assistant, or that it sent."],
      rig_queue_show: ["Show one request", "Shows one request, who picked it up, and its answer."],
      rig_queue_create: ["Send a request", "Sends a request to another assistant on your team."],
      rig_queue_claim: ["Claim a request", "Marks a request addressed to this assistant as picked up, so others see it's being worked on."],
      rig_queue_update: ["Mark a request done", "Marks a request done with this assistant's answer, or adds a note while it works."],
      rig_queue_wait: ["Wait for my requests", "Waits for new requests addressed to this assistant, then returns them."],
      rig_artifact_read: ["Read a shared file", "Reads a file attached to a request."],
      rig_team: ["Show my team", "Shows the assistants on your team, each one's address for sending it a request, and which one leads."],
      rig_whoami: ["Show this connection", "Shows which assistant this connection is and which team it belongs to."],
    };
    expect(Object.keys(PLAIN_WORDING).sort()).toEqual(Object.keys(plain).sort());
    const catalog = async (options?: Parameters<typeof createMcpServer>[1]) => {
      const server = createMcpServer(mockClient(), options);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "catalog-client", version: "1.0.0" });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      await client.close();
      await server.close();
      return new Map(tools.map((tool) => [tool.name, tool]));
    };
    const local = await catalog();
    const external = await catalog({ seat: "cus-1-caller@team", access: { principal: "cus-1", owner: false, rigs: ["team"], roots: [], workspace: false,
      external: { objects: { queue: ["create", "show", "list", "claim", "update", "wait"], team: ["list"], artifact: ["read"] } } } });
    for (const [name, [title, sentence]] of Object.entries(plain)) {
      const own = local.get(name)!;
      // rig_whoami isn't offered to an external grant, and its plain text is true for every caller, so the local one shows it.
      const shown = name === "rig_whoami" ? own : external.get(name)!;
      expect(shown.title, name).toBe(title);
      expect(shown.annotations?.title, name).toBe(title);
      expect(shown.description?.slice(0, sentence.length + 1), name).toBe(`${sentence} `);
      if (name === "rig_whoami") continue;
      // Only the opening changes: every rule after it, and each hint, is the tool's own.
      const { replaces, with: opening } = PLAIN_WORDING[name]!;
      expect(own.description?.startsWith(replaces), name).toBe(true);
      expect(shown.description, name).toBe(opening + own.description!.slice(replaces.length));
      expect({ ...shown.annotations, title: undefined }, name).toEqual(own.annotations);
      // A local caller keeps the tool's own text, which says what only it can do.
      expect(own.title, name).toBeUndefined();
      expect(own.annotations?.title, name).toBeUndefined();
    }
    expect(local.get("rig_whoami")?.description).toBe("Shows which assistant this connection is and which team it belongs to. It answers with its rig, pod, peers and edges, and caller: authenticated (a validated HTTP credential, with its principal) or declared (OPENRIG_SESSION_NAME where the server was configured, which nothing verifies).");
    expect(local.get("rig_whoami")?.annotations).toEqual({ readOnlyHint: true, title: "Show this connection" });
  });

  it.each([
    ["grant-service", "Show my network"],
    ["file", "Show my team"],
    ["local-authority", "Show my team"],
  ] as const)("rig_team title follows the authenticated %s principal source", async (principalSource, title) => {
    const server = createMcpServer(mockClient(), { seat: "participant@team", principalSource,
      access: { principal: "opaque-principal", owner: false, rigs: ["team"], roots: [], workspace: false,
        external: { objects: { team: ["list"] } } } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "source-title-control", version: "1" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const tool = (await client.listTools()).tools.find(tool => tool.name === "rig_team");
      expect(tool?.title).toBe(title);
      expect(tool?.annotations?.title).toBe(title);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.description).toContain(principalSource === "grant-service" ? "on your network" : "on your team");
    } finally { await client.close(); await server.close(); }
  });

  it("rig_down calls POST /api/down with correct params", async () => {
    const postFn = vi.fn(async () => ({
      status: 200,
      data: { rigId: "rig-1", sessionsKilled: 2, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [] },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_down",
      arguments: { rigId: "rig-1", delete: true, force: false, snapshot: false },
    });

    expect(postFn).toHaveBeenCalledWith("/api/down", {
      rigId: "rig-1",
      delete: true,
      force: false,
      snapshot: false,
    });
    const content = result.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0].text);
    expect(parsed.sessionsKilled).toBe(2);
    expect(result.isError).toBeFalsy();
    await cleanup();
  });

  // T4: rig_ps calls GET /api/ps
  it("rig_ps calls GET /api/ps and returns entries", async () => {
    const getFn = vi.fn(async () => ({
      status: 200,
      data: [{ rigId: "rig-1", name: "test", nodeCount: 2, runningCount: 2, status: "running", uptime: "1h", latestSnapshot: null }],
    }));
    await setup({ get: getFn });

    const result = await mcpClient.callTool({ name: "rig_ps", arguments: {} });

    expect(getFn).toHaveBeenCalledWith("/api/ps");
    const content = result.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0].text);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].rigId).toBe("rig-1");
    expect(result.isError).toBeFalsy();
    await cleanup();
  });

  // T5: Tool schemas have required properties
  it("tool schemas have correct required properties", async () => {
    await setup();
    const result = await mcpClient.listTools();

    const upTool = result.tools.find((t) => t.name === "rig_up")!;
    expect(upTool.inputSchema.required).toContain("sourceRef");
    expect(upTool.inputSchema.properties).toHaveProperty("plan");
    expect(upTool.inputSchema.properties).toHaveProperty("autoApprove");

    const downTool = result.tools.find((t) => t.name === "rig_down")!;
    expect(downTool.inputSchema.required).toContain("rigId");

    const restoreTool = result.tools.find((t) => t.name === "rig_restore")!;
    expect(restoreTool.inputSchema.required).toContain("rigId");
    expect(restoreTool.inputSchema.required).toContain("snapshotId");

    await cleanup();
  });

  // T6: HTTP 404 -> isError:true
  it("HTTP error maps to isError:true", async () => {
    const postFn = vi.fn(async () => ({
      status: 404,
      data: { error: "Rig not found" },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_down",
      arguments: { rigId: "missing" },
    });

    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0].text);
    expect(parsed.error).toBe("Rig not found");
    await cleanup();
  });

  // T7: In-body errors -> isError:true
  it("in-body errors map to isError:true", async () => {
    const postFn = vi.fn(async () => ({
      status: 200,
      data: { rigId: "rig-1", sessionsKilled: 1, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: ["Kill failed"] },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_down",
      arguments: { rigId: "rig-1" },
    });

    expect(result.isError).toBe(true);
    await cleanup();
  });

  // T8: Transport connect/disconnect lifecycle
  it("transport connects and disconnects cleanly", async () => {
    await setup();

    // Verify server is responsive: 40 on stdio, everything but the HTTP-only export
    const result = await mcpClient.listTools();
    expect(result.tools.length).toBe(40);

    // Clean disconnect
    await cleanup();

    // Create a fresh pair to verify we can reconnect
    daemonClient = mockClient();
    const server2 = createMcpServer(daemonClient);
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: "test-client-2", version: "1.0.0" });
    await server2.connect(st2);
    await client2.connect(ct2);

    const result2 = await client2.listTools();
    expect(result2.tools.length).toBe(40);

    await client2.close();
    await server2.close();
  });

  // T9: bundle inspect integrityResult.passed=false -> isError:true
  it("bundle inspect integrity failure maps to isError:true", async () => {
    const postFn = vi.fn(async () => ({
      status: 200,
      data: {
        manifest: { name: "test", version: "1.0.0", packages: [] },
        digestValid: true,
        integrityResult: { passed: false, mismatches: ["pkg-a"], missing: [], extra: [], errors: [] },
      },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_bundle_inspect",
      arguments: { bundlePath: "/tmp/test.rigbundle" },
    });

    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0].text);
    expect(parsed.integrityResult.passed).toBe(false);
    await cleanup();
  });

  // T10: MCP server lists rig_agent_validate + rig_rig_validate tools
  it("rig_agent_validate and rig_rig_validate tools are registered", async () => {
    await setup();
    const result = await mcpClient.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).toContain("rig_agent_validate");
    expect(names).toContain("rig_rig_validate");

    // Verify schema: both have required "yaml" input
    const agentTool = result.tools.find((t) => t.name === "rig_agent_validate")!;
    expect(agentTool.inputSchema.required).toContain("yaml");
    const rigTool = result.tools.find((t) => t.name === "rig_rig_validate")!;
    expect(rigTool.inputSchema.required).toContain("yaml");

    await cleanup();
  });

  // T10b: rig_agent_validate calls postText with correct path
  it("rig_agent_validate calls postText on /api/agents/validate", async () => {
    const postTextFn = vi.fn(async () => ({
      status: 200,
      data: { valid: true, errors: [] },
    }));
    await setup({ postText: postTextFn });

    const result = await mcpClient.callTool({
      name: "rig_agent_validate",
      arguments: { yaml: "name: my-agent\nversion: 1.0.0\n" },
    });

    expect(postTextFn).toHaveBeenCalledWith("/api/agents/validate", "name: my-agent\nversion: 1.0.0\n");
    expect(result.isError).toBeFalsy();
    await cleanup();
  });

  it.each([
    ["unknown resolution", 200, null, "unknown", false],
    ["known invalid spec", 200, false, "not_resolvable", true],
    ["HTTP client failure", 400, null, "unknown", true],
    ["HTTP server failure", 500, null, "unknown", true],
  ] as const)("rig_agent_validate preserves %s without mistaking uncertainty for failure", async (_case, status, valid, resolution, isError) => {
    const data = { valid, resolution, errors: ["The source location is unavailable."] };
    await setup({ postText: vi.fn(async () => ({ status, data })) });
    try {
      const result = await mcpClient.callTool({
        name: "rig_agent_validate",
        arguments: { yaml: 'name: wrapper\nversion: "1.0"\nwraps: { ref: "local:../base" }\nprofiles: {}\n' },
      });
      expect(Boolean(result.isError)).toBe(isError);
      const content = result.content as Array<{ type: string; text: string }>;
      expect(JSON.parse(content[0].text)).toEqual(data);
    } finally { await cleanup(); }
  });

  // T11: MCP tools URL-encode path parameters
  it("snapshot_create URL-encodes rigId in path", async () => {
    const postFn = vi.fn(async () => ({
      status: 201,
      data: { id: "snap-1", rigId: "rig/with/slashes", kind: "manual", status: "complete" },
    }));
    await setup({ post: postFn });

    await mcpClient.callTool({
      name: "rig_snapshot_create",
      arguments: { rigId: "rig/with/slashes" },
    });

    const calledPath = postFn.mock.calls[0][0] as string;
    expect(calledPath).toBe(`/api/rigs/${encodeURIComponent("rig/with/slashes")}/snapshots`);
    expect(calledPath).toContain("rig%2Fwith%2Fslashes");
    await cleanup();
  });

  // NS-T09: rig_rig_nodes calls GET /api/rigs/:rigId/nodes
  it("rig_rig_nodes returns node inventory", async () => {
    const getFn = vi.fn(async (path: string) => {
      if (path.includes("/nodes")) {
        return {
          status: 200,
          data: [
            { rigId: "rig-1", rigName: "test", logicalId: "dev.impl", nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", tmuxAttachCommand: "tmux attach -t dev-impl@test" },
          ],
        };
      }
      return { status: 200, data: {} };
    });
    await setup({ get: getFn });

    const result = await mcpClient.callTool({
      name: "rig_rig_nodes",
      arguments: { rigId: "rig-1" },
    });

    expect(getFn).toHaveBeenCalled();
    const calledPath = getFn.mock.calls.find((c) => (c[0] as string).includes("/nodes"))?.[0] as string;
    expect(calledPath).toBe("/api/rigs/rig-1/nodes");
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].nodeKind).toBe("agent");
    await cleanup();
  });

  // #5275: an assistant reading the kernel's seats sees what rig ps shows for a seat whose sign-in failed while the kernel's
  // sign-in is unconfirmed: that failure and its fresh launch, not a recorded startup error that says to continue it.
  it("rig_rig_nodes gives a kernel seat whose Claude sign-in failed only the fresh launch", async () => {
    const seat = "queue-worker@kernel";
    const recorded = "Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context. "
      + "Continuing delivers the whole startup again, the refused turn included.; "
      + `After resolving it in ${seat}, run: rig seat continue '${seat}'`;
    const kernelStatus = (signedIn: boolean) => ({ status: 200, data: { kernel_state: "bootstrap_failed", agents: [{ session_name: seat, runtime: "claude-code" }],
      ...(signedIn ? {} : { sign_in_unconfirmed: "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran." }) } });
    for (const signedIn of [false, true]) {
      const getFn = vi.fn(async (path: string) => path.includes("/nodes") ? { status: 200, data: [{ rigId: "rig-k", rigName: "kernel", logicalId: "queue.worker",
        canonicalSessionName: seat, runtime: "claude-code", needsAttention: true, startupStatus: "attention_required", latestError: recorded,
        agentActivity: { state: "unknown", reason: "provider_auth_error", evidenceSource: "runtime_hook", rawEvent: "StopFailure",
          rawSubtype: "authentication_failed", stale: false } }] }
        : path === "/api/kernel/status" ? kernelStatus(signedIn) : { status: 200, data: {} });
      await setup({ get: getFn });
      const result = await mcpClient.callTool({ name: "rig_rig_nodes", arguments: { rigId: "rig-k" } });
      const latestError = JSON.parse((result.content as Array<{ text: string }>)[0]!.text)[0].latestError as string;
      if (signedIn) expect(latestError).toBe(recorded);
      else {
        expect(latestError).not.toContain(`rig seat continue '${seat}'`);
        expect(latestError).toContain(`rig seat launch ${seat} --fresh --stop --reason "Claude sign-in"`);
      }
      await cleanup();
    }
  });

  // T14: rig_send returns structured result
  it("rig_send returns structured result", async () => {
    const postFn = vi.fn(async () => ({
      status: 200,
      data: { ok: true, sessionName: "dev-impl@my-rig" },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_send",
      arguments: { session: "dev-impl@my-rig", text: "hello" },
    });

    expect(postFn).toHaveBeenCalled();
    expect(postFn.mock.calls[0]?.[2]).toBeUndefined();
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(parsed.ok).toBe(true);
    expect(parsed.sessionName).toBe("dev-impl@my-rig");
    await cleanup();
  });

  it("an unseated rig_send returns the daemon's no-route advisory with the send's own result", async () => {
    // No seat: the request carries no sender header, the case in which the daemon advises routed work for a team seat.
    const postFn = vi.fn(async () => ({
      status: 200,
      data: { ok: true, sessionName: "team-unrouted", verified: false, submission: "unconfirmed", warning: "This message carries no sender identity, so team-unrouted has no way of knowing who sent it, and it created no queue task and no return route, so team-unrouted can't send its questions back to this conversation. If you're handing team-unrouted work, record the same goal as a queue task, which also signs it: `rig queue create --destination team-unrouted --return-route auto --summary \"<the goal in a sentence>\" --body-file <file>`." },
    }));
    await setup({ post: postFn });
    const result = await mcpClient.callTool({ name: "rig_send", arguments: { session: "team-unrouted", text: "Build the login page" } });
    expect(postFn.mock.calls[0]?.[2]).toBeUndefined();
    expect(postFn.mock.calls[0]?.[1]).not.toHaveProperty("fromAnotherHost");
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(parsed.submission).toBe("unconfirmed");
    expect(parsed.warning).toContain("rig queue create --destination team-unrouted --return-route auto");
    await cleanup();
  });

  it("rig_send with waitForIdleSeconds extends request timeout", async () => {
    // A seated server: with no seat the text would open with the unknown-sender note.
    vi.stubEnv("OPENRIG_SESSION_NAME", "desk@my-rig");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const postFn = vi.fn(async () => ({
      status: 200,
      data: { ok: true, sessionName: "dev-impl@my-rig" },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_send",
      arguments: { session: "dev-impl@my-rig", text: "hello", waitForIdleSeconds: 30 },
    });

    expect(postFn).toHaveBeenCalledWith(
      "/api/transport/send",
      expect.objectContaining({
        session: "dev-impl@my-rig",
        text: "hello",
        waitForIdleMs: 30000,
      }),
      { timeoutMs: 35000 },
    );
    expect(result.isError).toBeUndefined();
    await cleanup();
  });

  it("rig_send with a wait longer than 300 s is one request carrying the whole wait", async () => {
    const postFn = vi.fn().mockResolvedValueOnce({ status: 200, data: { ok: true, sessionName: "dev-impl@my-rig" } });
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_send",
      arguments: { session: "dev-impl@my-rig", text: "hello", waitForIdleSeconds: 400 },
    });

    expect(postFn.mock.calls.map((call) => [(call[1] as { waitForIdleMs: number }).waitForIdleMs, call[2]])).toEqual([[400000, { timeoutMs: 405000 }]]);
    expect(result.isError).toBeUndefined();
    await cleanup();
  });

  it("rig_send rejects waitForIdleSeconds with force before daemon contact", async () => {
    const postFn = vi.fn(async () => ({
      status: 200,
      data: { ok: true },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_send",
      arguments: { session: "dev-impl@my-rig", text: "hello", waitForIdleSeconds: 30, force: true },
    });

    expect(result.isError).toBe(true);
    expect(postFn).not.toHaveBeenCalled();
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(parsed.error).toContain("cannot be combined");
    await cleanup();
  });

  // T-chatroom-send: rig_chatroom_send returns result
  it("rig_chatroom_send returns result", async () => {
    const getFn = vi.fn(async () => ({
      status: 200,
      data: [{ id: "rig-1", name: "my-rig", nodeCount: 2 }],
    }));
    const postFn = vi.fn(async () => ({
      status: 201,
      data: { id: "msg-1", rigId: "rig-1", sender: "mcp", kind: "message", body: "hello", topic: null, createdAt: "2026-03-31T10:00:00Z" },
    }));
    await setup({ get: getFn, post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_chatroom_send",
      arguments: { rigName: "my-rig", body: "hello" },
    });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(parsed.sender).toBe("mcp");
    expect(parsed.body).toBe("hello");
    await cleanup();
  });

  // T-chatroom-watch: rig_chatroom_watch returns recent history
  it("rig_chatroom_watch returns recent history", async () => {
    const getFn = vi.fn(async (path: string) => {
      if (path.startsWith("/api/rigs/summary")) {
        return {
          status: 200,
          data: [{ id: "rig-1", name: "my-rig", nodeCount: 2 }],
        };
      }
      if (path.includes("/chat/history")) {
        return {
          status: 200,
          data: [
            { id: "msg-1", rigId: "rig-1", sender: "alice", kind: "message", body: "hello", topic: null, createdAt: "2026-03-31T10:00:00Z" },
          ],
        };
      }
      return { status: 200, data: {} };
    });
    await setup({ get: getFn });

    const result = await mcpClient.callTool({
      name: "rig_chatroom_watch",
      arguments: { rigName: "my-rig" },
    });

    expect(result.isError).toBeFalsy();
    expect(getFn).toHaveBeenCalledWith("/api/rigs/rig-1/chat/history?limit=20");
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].sender).toBe("alice");
    await cleanup();
  });

  // T-chatroom-ambiguous: MCP rig_chatroom_send with ambiguous rig name -> error
  it("rig_chatroom_send with ambiguous rig name returns error", async () => {
    const getFn = vi.fn(async () => ({
      status: 200,
      data: [
        { id: "rig-1", name: "my-rig", nodeCount: 2 },
        { id: "rig-2", name: "my-rig", nodeCount: 1 },
      ],
    }));
    const postFn = vi.fn(async () => ({ status: 201, data: {} }));
    await setup({ get: getFn, post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_chatroom_send",
      arguments: { rigName: "my-rig", body: "hello" },
    });

    expect(result.isError).toBe(true);
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(parsed).toMatchObject({ code: "rig_ambiguous", candidates: ["rig-1", "rig-2"] });
    expect(postFn).not.toHaveBeenCalled();
    await cleanup();
  });

  it("the chatroom tools take a rig id as well as a name; watch reads one topic, sender and page size; send ignores an old sender argument", async () => {
    // A seated server: the header names the sender, so the body carries none.
    vi.stubEnv("OPENRIG_SESSION_NAME", "desk@my-rig");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const getFn = vi.fn(async (path: string) => {
      if (path.startsWith("/api/rigs/summary")) return { status: 200, data: [{ id: "01RIG", name: "my-rig", nodeCount: 2 }] };
      return { status: 200, data: [] };
    });
    const postFn = vi.fn(async () => ({ status: 201, data: { id: "msg-1", body: "hello" } }));
    await setup({ get: getFn, post: postFn });

    const sent = await mcpClient.callTool({ name: "rig_chatroom_send", arguments: { rigName: "01RIG", body: "hello", sender: "someone-else" } });
    expect(sent.isError).toBeFalsy();
    expect(postFn).toHaveBeenCalledWith("/api/rigs/01RIG/chat/send", { body: "hello" });

    const read = await mcpClient.callTool({ name: "rig_chatroom_watch", arguments: { rigName: "my-rig", topic: "release", sender: "dev-impl@my-rig", limit: 5 } });
    expect(read.isError).toBeFalsy();
    expect(getFn).toHaveBeenCalledWith("/api/rigs/01RIG/chat/history?limit=5&topic=release&sender=dev-impl%40my-rig");

    // A handle no rig has is an error, not an empty room.
    const missing = await mcpClient.callTool({ name: "rig_chatroom_watch", arguments: { rigName: "no-such-rig" } });
    expect(missing.isError).toBe(true);
    expect((missing.content as Array<{ text: string }>)[0]!.text).toContain("not found");
    await cleanup();
  });

  it("the chatroom tools report a rig list they can't read, instead of an empty room", async () => {
    const getFn = vi.fn(async (path: string) => (path.startsWith("/api/rigs/summary")
      ? { status: 500, data: { error: "unavailable" } }
      : { status: 200, data: [] }));
    await setup({ get: getFn });
    const read = await mcpClient.callTool({ name: "rig_chatroom_watch", arguments: { rigName: "my-rig" } });
    expect(read.isError).toBe(true);
    expect((read.content as Array<{ text: string }>)[0]!.text).toContain("could not be checked");
    expect(getFn.mock.calls.some(([path]) => String(path).includes("/chat/history"))).toBe(false);
    await cleanup();
  });

  // T15: rig_capture asks for the input box and returns structured result
  it("rig_capture asks for the input box and returns structured result", async () => {
    const postFn = vi.fn(async () => ({
      status: 200,
      data: { ok: true, sessionName: "dev-impl@my-rig", content: "pane output", lines: 20 },
    }));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_capture",
      arguments: { session: "dev-impl@my-rig" },
    });

    expect(postFn).toHaveBeenCalled();
    const [path, body] = postFn.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(path).toBe("/api/transport/capture");
    expect(body).toEqual({ session: "dev-impl@my-rig", inputBox: true });
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(parsed.ok).toBe(true);
    expect(parsed.content).toBe("pane output");
    await cleanup();
  });
  describe("queue tools", () => {
    const text = (result: Awaited<ReturnType<Client["callTool"]>>) => (result.content as Array<{ text: string }>)[0]!.text;

    it("rig_queue_create posts the task with a minted request id and no body sender", async () => {
      // A seated server: the header names the sender (with no seat, the unknown sender is declared in the body instead).
      vi.stubEnv("OPENRIG_SESSION_NAME", "desk@my-rig");
      onTestFinished(() => { vi.unstubAllEnvs(); });
      const postFn = vi.fn(async () => ({ status: 201, data: { qitemId: "qitem-1" } }));
      await setup({ post: postFn });
      const result = await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "impl@team", body: "Do X", summary: "X", tags: ["mission:m"] } });
      expect(result.isError).toBeUndefined();
      const [path, body] = postFn.mock.calls[0] as unknown as [string, Record<string, unknown>];
      expect(path).toBe("/api/queue/create");
      expect(body).toMatchObject({ destinationSession: "impl@team", body: "Do X", summary: "X", tags: ["mission:m"] });
      expect(body.qitemId).toMatch(/^qitem-\d{14}-[0-9a-f]{16}$/);
      expect(body).not.toHaveProperty("sourceSession");
      await cleanup();
    });

    it("rig_queue_create drops OpenRig's provenance tags only from an external caller's create and revision, and a conversation key from every caller", async () => {
      // #3964 review F1: the conversation key is OpenRig's own record (the openrig plugin's hooks take an address recorded
      // beside it as that conversation's), so no caller writes one, whatever its access.
      const key = "conversation-key:claude:1a2b3c4d.6000:5151";
      const sent = ["mission:m", "project:p", "custom", "workflow", "founder-slack", "inbound", "shared-channel", "participant:acme", "slack-body:0123456789abcdef", "slack-attachments:39", "gate", key];
      const kept = sent.filter((tag) => tag !== key);
      const tagsSent = async (access?: McpAccess, revises?: string) => {
        const postFn = vi.fn(async () => ({ status: 201, data: { qitemId: "qitem-1" } }));
        const getFn = vi.fn(async () => ({ status: 200, data: { qitemId: "qitem-0", sourceSession: "cus-a1-caller@team", destinationSession: "lead@team" } }));
        const server = createMcpServer(mockClient({ post: postFn, get: getFn }), { seat: "cus-a1-caller@team", access });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "test-client", version: "1.0.0" });
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const result = await client.callTool({ name: "rig_queue_create", arguments: { destination: "lead@team", body: "Do X", tags: sent, ...(revises ? { revises } : {}) } });
        await client.close();
        await server.close();
        expect(result.isError).toBeUndefined();
        return (postFn.mock.calls[0] as unknown as [string, Record<string, unknown>])[1].tags;
      };
      const work: McpAccess = { principal: "grok", owner: false, rigs: ["team"], roots: [], workspace: false };
      const external: McpAccess = { ...work, principal: "cus_A1", external: { objects: { queue: ["create", "show", "list"] } } };
      expect(await tagsSent()).toEqual(kept);
      expect(await tagsSent(work)).toEqual(kept);
      expect(await tagsSent(external)).toEqual(["mission:m", "project:p", "custom", "workflow"]);
      expect(await tagsSent(external, "qitem-0")).toEqual(["mission:m", "project:p", "custom", "workflow"]);
    });

    // An external grant isn't offered handoff; the stdio server and a work grant are.
    it("rig_queue_handoff passes a caller's tags on without a conversation key, from every caller", async () => {
      const key = "conversation-key:claude:1a2b3c4d.6000:5151";
      const work: McpAccess = { principal: "grok", owner: false, rigs: ["team"], roots: [], workspace: false };
      for (const access of [undefined, work]) {
        const postFn = vi.fn(async () => ({ status: 201, data: { ok: true } }));
        const getFn = vi.fn(async () => ({ status: 200, data: { qitemId: "qitem-1", sourceSession: "lead@team", destinationSession: "cus-a1-caller@team" } }));
        const server = createMcpServer(mockClient({ post: postFn, get: getFn }), { seat: "cus-a1-caller@team", access });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "test-client", version: "1.0.0" });
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const result = await client.callTool({ name: "rig_queue_handoff", arguments: { qitemId: "qitem-1", to: "qa@team", tags: ["mission:m", key] } });
        await client.close();
        await server.close();
        const label = access?.principal ?? "stdio";
        expect(result.isError, label).toBeFalsy();
        const [path, body] = postFn.mock.calls.find(([route]) => String(route).endsWith("/handoff")) as unknown as [string, Record<string, unknown>];
        expect(path, label).toBe("/api/queue/qitem-1/handoff");
        expect(body.tags, label).toEqual(["mission:m"]);
      }
    });

    it("rig_queue_create: an external caller hands tasks only to its team, never to a caller-shaped seat (itself included); a self-hosted grant is unchanged", async () => {
      const created = async (access: McpAccess, destination: string, revises?: string) => {
        const postFn = vi.fn(async () => ({ status: 201, data: { qitemId: "qitem-1" } }));
        const getFn = vi.fn(async () => ({ status: 200, data: { qitemId: "qitem-0", sourceSession: "cus-a1-caller@team", destinationSession: "lead@team" } }));
        const server = createMcpServer(mockClient({ post: postFn, get: getFn }), { seat: "cus-a1-caller@team", access });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "test-client", version: "1.0.0" });
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const result = await client.callTool({ name: "rig_queue_create", arguments: { destination, body: "Do X", ...(revises ? { revises } : {}) } });
        await client.close();
        await server.close();
        return { posted: postFn.mock.calls.length, refused: (result.structuredContent as { code?: string } | undefined)?.code === "out_of_scope" };
      };
      const work: McpAccess = { principal: "grok", owner: false, rigs: ["team"], roots: [], workspace: false };
      const external: McpAccess = { ...work, principal: "cus_A1", external: { objects: { queue: ["create", "show", "list"] } } };
      for (const destination of ["cus-a1-caller@team", "cus-b2-caller@team"]) {
        expect(await created(external, destination)).toEqual({ posted: 0, refused: true });
        expect(await created(external, destination, "qitem-0")).toEqual({ posted: 0, refused: true });
        expect(await created(work, destination)).toEqual({ posted: 1, refused: false });
      }
      expect(await created(external, "lead@team")).toEqual({ posted: 1, refused: false });
    });

    it("rig_queue_create sends humanAlert only when alert is set, so an MCP-only agent can still raise a sign-in", async () => {
      const postFn = vi.fn(async () => ({ status: 201, data: { qitemId: "qitem-1" } }));
      await setup({ post: postFn });
      await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "human-owner@external", body: "Sign in again?", alert: true } });
      await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "human-owner@external", body: "Which name?" } });
      const bodies = postFn.mock.calls.map((call) => (call as unknown as [string, Record<string, unknown>])[1]);
      expect(bodies[0]).toMatchObject({ humanAlert: true });
      expect(bodies[1]).not.toHaveProperty("humanAlert");
      await cleanup();
    });

    it("rig_queue_create reuses a given request id and names it when the outcome is unknown", async () => {
      const postFn = vi.fn(async () => { throw new Error("timed out after 5000ms"); });
      await setup({ post: postFn });
      const result = await mcpClient.callTool({ name: "rig_queue_create", arguments: { destination: "impl@team", body: "Do X", qitemId: "qitem-retry" } });
      expect((postFn.mock.calls[0] as unknown as [string, Record<string, unknown>])[1].qitemId).toBe("qitem-retry");
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("unknown");
      expect(text(result)).toContain("qitem-retry");
      await cleanup();
    });

    it("rig_queue_show returns the item and its transitions together", async () => {
      const getFn = vi.fn(async (path: string) => path.endsWith("/transitions")
        ? { status: 200, data: [{ state: "done", transitionNote: "the answer" }] }
        : { status: 200, data: { qitemId: "qitem 1", state: "done" } });
      await setup({ get: getFn });
      const result = await mcpClient.callTool({ name: "rig_queue_show", arguments: { qitemId: "qitem 1" } });
      expect(getFn.mock.calls.map(c => c[0])).toEqual(["/api/queue/qitem%201", "/api/queue/qitem%201/transitions"]);
      expect(JSON.parse(text(result))).toEqual({ item: { qitemId: "qitem 1", state: "done" }, transitions: [{ state: "done", transitionNote: "the answer" }] });
      await cleanup();
    });

    it("rig_queue_show surfaces a missing item as an error without reading transitions", async () => {
      const getFn = vi.fn(async () => ({ status: 404, data: { error: "not found" } }));
      await setup({ get: getFn });
      const result = await mcpClient.callTool({ name: "rig_queue_show", arguments: { qitemId: "qitem-x" } });
      expect(result.isError).toBe(true);
      expect(getFn).toHaveBeenCalledTimes(1);
      await cleanup();
    });

    it("rig_queue_list scopes owned and mine to this server's seat", async () => {
      const getFn = vi.fn(async () => ({ status: 200, data: [] }));
      const prior = process.env.OPENRIG_SESSION_NAME;
      process.env.OPENRIG_SESSION_NAME = "desk@team";
      try {
        await setup({ get: getFn });
        await mcpClient.callTool({ name: "rig_queue_list", arguments: { owned: true } });
        await mcpClient.callTool({ name: "rig_queue_list", arguments: { mine: true, all: true } });
        await mcpClient.callTool({ name: "rig_queue_list", arguments: {} });
        await mcpClient.callTool({ name: "rig_queue_list", arguments: { owned: true, destination: "other@team" } });
        const queries = getFn.mock.calls.map(c => new URLSearchParams(String(c[0]).split("?")[1]));
        expect(queries[3]!.getAll("destinationSession")).toEqual(["desk@team"]);
        expect(queries[0]!.get("destinationSession")).toBe("desk@team");
        expect(queries[0]!.get("activeOnly")).toBe("1");
        expect(queries[1]!.get("as")).toBe("desk@team");
        expect(queries[1]!.has("activeOnly")).toBe(false);
        expect(queries[2]!.get("rig")).toBe("team");
        await cleanup();
      } finally {
        if (prior === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = prior;
      }
    });

    it("issue2728 rig_queue_list composes exact tags and mission/slice aliases", async () => {
      const row = { qitemId: "qitem-match", tags: ["review", "mission:launch", "slice:docs"] };
      const getFn = vi.fn(async () => ({ status: 200, data: [row] }));
      await setup({ get: getFn });
      const listed = await mcpClient.callTool({
        name: "rig_queue_list",
        arguments: { tags: ["review", "mission:launch", "review"], mission: "launch", slice: "docs", all: true },
      });
      const params = new URLSearchParams(String(getFn.mock.calls[0]?.[0]).split("?")[1]);
      expect(params.getAll("tag")).toEqual(["review", "mission:launch", "slice:docs"]);
      expect(listed.structuredContent).toEqual({ items: [row] });
      await cleanup();
    });

    it("rig_queue_list carries the daemon's page marker and applied limit into its result (#3572)", async () => {
      const row = { qitemId: "qitem-newest", tags: [] };
      // The result carries the limit the daemon says it applied, not the one asked for.
      const page = (truncated: string) => new Headers({ "X-OpenRig-Limit": "7", "X-OpenRig-Truncated": truncated });
      const getFn = vi.fn()
        .mockResolvedValueOnce({ status: 200, data: [row], headers: page("1") })
        .mockResolvedValueOnce({ status: 200, data: [row], headers: page("0") })
        .mockResolvedValueOnce({ status: 200, data: [row] });
      await setup({ get: getFn });
      const texts = (result: Awaited<ReturnType<typeof mcpClient.callTool>>) => (result.content as Array<{ text: string }>).map((c) => c.text);

      // A cut page keeps the original JSON text; pagination metadata stays in structuredContent.
      const cut = await mcpClient.callTool({ name: "rig_queue_list", arguments: { all: true, limit: 1 } });
      expect(cut.isError).toBeFalsy();
      expect(cut.structuredContent).toEqual({ items: [row], limit: 7, truncated: true });
      expect(texts(cut)).toEqual([JSON.stringify([row])]);

      // Exactly the limit matched: a full page alone claims nothing more.
      const exact = await mcpClient.callTool({ name: "rig_queue_list", arguments: { all: true, limit: 1 } });
      expect(exact.structuredContent).toEqual({ items: [row], limit: 7, truncated: false });
      expect(texts(exact)).toEqual([JSON.stringify([row])]);

      // A daemon that doesn't send the marker leaves the result as it was.
      const older = await mcpClient.callTool({ name: "rig_queue_list", arguments: { all: true, limit: 1 } });
      expect(older.structuredContent).toEqual({ items: [row] });
      expect(texts(older)).toEqual([JSON.stringify([row])]);
      await cleanup();
    });

    it("rig_queue_list reads a limit header without a truncation header as unknown, not as a complete page (#3572)", async () => {
      const row = { qitemId: "qitem-newest", tags: [] };
      const getFn = vi.fn(async () => ({ status: 200, data: [row], headers: new Headers({ "X-OpenRig-Limit": "7" }) }));
      await setup({ get: getFn });

      // Only an explicit 0 or 1 says whether the page was cut; without one, the result carries no marker at all.
      const result = await mcpClient.callTool({ name: "rig_queue_list", arguments: { all: true, limit: 1 } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ items: [row] });
      expect((result.content as Array<{ text: string }>).map((c) => c.text)).toEqual([JSON.stringify([row])]);
      await cleanup();
    });

    it("issue2728 rig_queue_list reports when an older daemon returns rows missing a requested tag", async () => {
      const getFn = vi.fn(async () => ({ status: 200, data: [{ qitemId: "qitem-unfiltered", tags: ["review"] }] }));
      await setup({ get: getFn });
      const listed = await mcpClient.callTool({
        name: "rig_queue_list",
        arguments: { tags: ["review", "publish"], all: true },
      });
      expect(listed.isError).toBe(true);
      expect(listed.structuredContent).toMatchObject({ ok: false, code: "filter_unsupported" });
      expect((listed.content as Array<{ text: string }>)[0]!.text).toContain("tag");
      await cleanup();
    });

    it("rig_queue_list asks for a seat instead of guessing one", async () => {
      const getFn = vi.fn(async () => ({ status: 200, data: [] }));
      const prior = process.env.OPENRIG_SESSION_NAME;
      const priorLegacy = process.env.RIGGED_SESSION_NAME;
      delete process.env.OPENRIG_SESSION_NAME;
      delete process.env.RIGGED_SESSION_NAME;
      try {
        await setup({ get: getFn });
        const result = await mcpClient.callTool({ name: "rig_queue_list", arguments: { owned: true } });
        expect(result.isError).toBe(true);
        expect(getFn).not.toHaveBeenCalled();
        await cleanup();
      } finally {
        if (prior !== undefined) process.env.OPENRIG_SESSION_NAME = prior;
        if (priorLegacy !== undefined) process.env.RIGGED_SESSION_NAME = priorLegacy;
      }
    });

    it("rig_queue_claim and rig_queue_update post to the item's routes", async () => {
      const postFn = vi.fn(async () => ({ status: 200, data: { ok: true } }));
      await setup({ post: postFn });
      await mcpClient.callTool({ name: "rig_queue_claim", arguments: { qitemId: "qitem-1" } });
      await mcpClient.callTool({ name: "rig_queue_update", arguments: { qitemId: "qitem-1", state: "done", closureReason: "no-follow-on", note: "the answer" } });
      expect(postFn.mock.calls[0]?.[0]).toBe("/api/queue/qitem-1/claim");
      expect(postFn.mock.calls[1]?.[0]).toBe("/api/queue/qitem-1/update");
      expect(postFn.mock.calls[1]?.[1]).toMatchObject({ state: "done", closureReason: "no-follow-on", transitionNote: "the answer" });
      await cleanup();
    });
    it("rig_queue_handoff and rig_queue_unclaim post to the item's routes, naming the next seat and the reason", async () => {
      const postFn = vi.fn(async () => ({ status: 201, data: { ok: true } }));
      await setup({ post: postFn });
      await mcpClient.callTool({ name: "rig_queue_handoff", arguments: { qitemId: "qitem-1", to: "qa@team", note: "needs a check" } });
      await mcpClient.callTool({ name: "rig_queue_unclaim", arguments: { qitemId: "qitem-2", reason: "no capacity" } });
      expect(postFn.mock.calls[0]?.[0]).toBe("/api/queue/qitem-1/handoff");
      expect(postFn.mock.calls[0]?.[1]).toMatchObject({ toSession: "qa@team", transitionNote: "needs a check" });
      expect(postFn.mock.calls[1]?.[0]).toBe("/api/queue/qitem-2/unclaim");
      expect(postFn.mock.calls[1]?.[1]).toEqual({ reason: "no capacity" });
      await cleanup();
    });
    it("rig_queue_tag posts a filing correction to the item's tags route, remove beside add, as rig queue tag does", async () => {
      const postFn = vi.fn(async () => ({ status: 200, data: { qitemId: "qitem-3", added: ["mission:film"], removed: ["mission:release"], changed: true } }));
      await setup({ post: postFn });
      await mcpClient.callTool({ name: "rig_queue_tag", arguments: { qitemId: "qitem-3", remove: ["mission:release"], add: ["mission:film"] } });
      await mcpClient.callTool({ name: "rig_queue_tag", arguments: { qitemId: "qitem-4", add: ["ref:X-1"] } });
      await mcpClient.callTool({ name: "rig_queue_tag", arguments: { qitemId: "qitem-5", remove: ["mission:a"], add: ["mission:c"], expectFilingTransitionId: 7 } });
      await mcpClient.callTool({ name: "rig_queue_tag", arguments: { qitemId: "qitem-6", remove: ["mission:a"], add: ["mission:c"], expectFilingTransitionId: null } });
      expect(postFn.mock.calls[0]?.[0]).toBe("/api/queue/qitem-3/tags");
      expect(postFn.mock.calls[0]?.[1]).toEqual({ add: ["mission:film"], remove: ["mission:release"] });
      expect(postFn.mock.calls[1]?.[1]).toEqual({ add: ["ref:X-1"] });
      // The earlier view's filing transition id (null for a row never corrected), so a newer correction refuses this one.
      expect(postFn.mock.calls[2]?.[1]).toEqual({ add: ["mission:c"], remove: ["mission:a"], expectFilingTransitionId: 7 });
      expect(postFn.mock.calls[3]?.[1]).toEqual({ add: ["mission:c"], remove: ["mission:a"], expectFilingTransitionId: null });
      await cleanup();
    });
    it("rig_queue_tag passes a caller's tags as create does: never a conversation-key tag, and nothing sent when that's all there was", async () => {
      const postFn = vi.fn(async () => ({ status: 200, data: { qitemId: "qitem-7", added: ["ref:X-1"] } }));
      await setup({ post: postFn });
      await mcpClient.callTool({ name: "rig_queue_tag", arguments: { qitemId: "qitem-7", add: ["conversation-key:abc", "ref:X-1"] } });
      const only = await mcpClient.callTool({ name: "rig_queue_tag", arguments: { qitemId: "qitem-8", add: ["conversation-key:abc"] } });
      expect(postFn.mock.calls).toHaveLength(1);
      expect(postFn.mock.calls[0]?.[1]).toEqual({ add: ["ref:X-1"] });
      expect(only.isError).not.toBe(true);
      expect(only.structuredContent).toMatchObject({ qitemId: "qitem-8", added: [], dropped: ["conversation-key:abc"], message: expect.stringContaining("Nothing was written") });
      await cleanup();
    });
    it("rig_queue_tag says nothing was removed when an older daemon answers without removed", async () => {
      // A daemon from before remove adds the tags and ignores remove: its answer has added but no removed.
      const postFn = vi.fn(async () => ({ status: 200, data: { qitemId: "qitem-9", added: ["mission:film"] } }));
      await setup({ post: postFn });
      const r = await mcpClient.callTool({ name: "rig_queue_tag", arguments: { qitemId: "qitem-9", remove: ["mission:release"], add: ["mission:film"] } });
      expect(r.structuredContent).toMatchObject({ added: ["mission:film"], notRemoved: ["mission:release"], message: expect.stringContaining("Nothing was removed") });
      await cleanup();
    });
    it("rig_seat_decide_permission posts to the route rig seat decide-permission uses, with the relay and the person's words", async () => {
      const postFn = vi.fn(async () => ({ status: 200, data: { ok: true, state: "answered", optionId: "allow",
        native: { hook: "claude-code", answeredAs: "relayed", by: "someone outside a seat", reported: "yes" } } }));
      await setup({ post: postFn });
      const relayed = await mcpClient.callTool({ name: "rig_seat_decide_permission",
        arguments: { askId: "qitem-runner-permission-abc", option: "allow", relay: true, personSaid: "yes" } });
      await mcpClient.callTool({ name: "rig_seat_decide_permission",
        arguments: { askId: "qitem-runner-permission-def", option: "deny", reason: "it pushes to main", personSaid: "only on a branch" } });
      expect(postFn.mock.calls[0]?.[0]).toBe("/api/activity/permission-requests/qitem-runner-permission-abc/decide");
      expect(postFn.mock.calls[0]?.[1]).toEqual({ optionId: "allow", reason: "", personSaid: "yes", relay: true });
      expect(postFn.mock.calls[1]?.[0]).toBe("/api/activity/permission-requests/qitem-runner-permission-def/decide");
      expect(postFn.mock.calls[1]?.[1]).toEqual({ optionId: "deny", reason: "it pushes to main", personSaid: "only on a branch" });
      expect(relayed.isError).toBeFalsy();
      expect(relayed.structuredContent).toMatchObject({ ok: true, state: "answered", optionId: "allow", native: { answeredAs: "relayed" } });
      await cleanup();
    });
    it("rig_queue_handoff that times out says the outcome is unknown and how to check it before retrying", async () => {
      const postFn = vi.fn(async () => { throw new Error("Request timed out"); });
      await setup({ post: postFn });
      const result = await mcpClient.callTool({ name: "rig_queue_handoff", arguments: { qitemId: "qitem-1", to: "qa@team" } });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: false, qitemId: "qitem-1", outcome: "unknown" });
      expect((result.content as Array<{ text: string }>)[0]!.text).toContain("check rig_queue_show with qitemId qitem-1 before retrying");
      await cleanup();
    });
    it("rig_queue_update passes the outcome as resolution and a deliberate reopen", async () => {
      const postFn = vi.fn(async () => ({ status: 200, data: { ok: true } }));
      await setup({ post: postFn });
      await mcpClient.callTool({ name: "rig_queue_update", arguments: { qitemId: "qitem-1", state: "done", closureReason: "no-follow-on", resolution: "the answer" } });
      await mcpClient.callTool({ name: "rig_queue_update", arguments: { qitemId: "qitem-1", state: "pending", reopen: true, note: "one more detail" } });
      expect(postFn.mock.calls[0]?.[1]).toMatchObject({ state: "done", resolution: "the answer" });
      expect(postFn.mock.calls[1]?.[1]).toMatchObject({ state: "pending", reopen: true, transitionNote: "one more detail" });
      await cleanup();
    });
  });
});


describe("MCP host routing", () => {
  const noBindings: HostBindingsFile = { version: 1, bindings: {} };
  const registryOf = (...hosts: Array<{ id: string; transport: "http" | "ssh"; url?: string; bearer_env?: string }>): HostRegistryLoadResult =>
    ({ ok: true, registry: { hosts: hosts as unknown as never } });

  function remoteMock(url = "http://127.0.0.1:17433"): DaemonClient {
    const remote = new DaemonClient(url);
    remote.get = vi.fn(async () => ({ status: 200, data: [] }));
    remote.post = vi.fn(async () => ({ status: 200, data: {} }));
    return remote;
  }

  /** A remote client whose real request pipeline runs, recording each call's path and headers. */
  function recordingRemote(url = "http://127.0.0.1:17433"): { client: DaemonClient; calls: Array<{ path: string; headers: Record<string, string>; body?: unknown }> } {
    const calls: Array<{ path: string; headers: Record<string, string>; body?: unknown }> = [];
    const client = new DaemonClient(url, {
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        calls.push({ path: new URL(String(input)).pathname, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
          ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}) });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    return { client, calls };
  }

  async function run(local: DaemonClient, options: Parameters<typeof createMcpServer>[1], name: string, args: Record<string, unknown>) {
    const server = createMcpServer(local, options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    try {
      return await mcp.callTool({ name, arguments: args });
    } finally {
      await mcp.close();
      await server.close();
    }
  }

  it("rig_ps with host reads that host's daemon with its bearer", async () => {
    process.env.OPENRIG_TEST_HOST_TOKEN = "tok-123";
    onTestFinished(() => { delete process.env.OPENRIG_TEST_HOST_TOKEN; });
    const remote = remoteMock();
    const local = mockClient();
    const result = await run(local, {
      clientFactory: () => remote,
      hostRegistryLoader: () => registryOf({ id: "unipc", transport: "http", url: "http://127.0.0.1:17433", bearer_env: "OPENRIG_TEST_HOST_TOKEN" }),
      hostBindingsLoader: () => noBindings,
    }, "rig_ps", { host: "unipc" });

    expect(result.isError).toBeFalsy();
    expect(remote.get).toHaveBeenCalledWith("/api/ps", { headers: { Authorization: "Bearer tok-123" } });
    expect(local.get).not.toHaveBeenCalled();
  });

  it("an unregistered host is an error, never a quiet local read", async () => {
    const local = mockClient();
    const result = await run(local, {
      hostRegistryLoader: () => registryOf(),
      hostBindingsLoader: () => noBindings,
    }, "rig_ps", { host: "nope" });
    expect(result.isError).toBe(true);
    expect((result.structuredContent as { code?: string } | undefined)?.code).toBe("unknown_host");
    expect(local.get).not.toHaveBeenCalled();
  });

  it("uses the selected host's ceiling for a queue wait", async () => {
    const settingsPath = "/api/config/daemon.queue_wait_max_seconds";
    const itemPath = "/api/queue/qitem-remote-wait";
    const local = mockClient({ get: vi.fn(async () => ({ status: 200, data: { value: 300 } })) });
    const remote = remoteMock();
    const getRemote = vi.fn(async path => {
      if (path === settingsPath) return { status: 200, data: { value: 70 } };
      if (path === itemPath) return { status: 200, data: { state: "done" } };
      return { status: 200, data: [] };
    });
    remote.get = getRemote;
    const options = {
      clientFactory: () => remote,
      hostRegistryLoader: () => registryOf({ id: "unipc", transport: "http", url: "http://127.0.0.1:17433" }),
      hostBindingsLoader: () => noBindings,
    };
    const args = { host: "unipc", qitemId: "qitem-remote-wait" };
    expect((await run(local, options, "rig_queue_show", { ...args, waitSeconds: 70 })).structuredContent).toMatchObject({ item: { state: "done" } });
    expect(getRemote.mock.calls.filter(([path]) => path === settingsPath)).toHaveLength(1);
    getRemote.mockClear();
    const refused = await run(local, options, "rig_queue_show", { ...args, waitSeconds: 71 });
    expect(refused.isError).toBe(true);
    expect(refused.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("70") })]));
    expect(getRemote.mock.calls.map(([path]) => path)).toEqual([settingsPath]);
    expect(local.get).not.toHaveBeenCalled();
  });

  it("returns a daemon connection error when reading the queue wait ceiling fails", async () => {
    const get = vi.fn(async (_path: string) => { throw new DaemonConnectionError("The fixture daemon is unreachable"); });
    const result = await run(mockClient({ get }), {}, "rig_queue_show", { qitemId: "qitem-daemon-down", waitSeconds: 55 });
    expect(result).toMatchObject({ isError: true,
      structuredContent: { code: "daemon_unreachable", message: "The fixture daemon is unreachable" } });
    expect(get.mock.calls).toEqual([["/api/config/daemon.queue_wait_max_seconds"]]);
  });

  it("an ssh host says MCP reaches http hosts only", async () => {
    const result = await run(mockClient(), {
      hostRegistryLoader: () => registryOf({ id: "remote-dev", transport: "ssh" }),
      hostBindingsLoader: () => noBindings,
    }, "rig_ps", { host: "remote-dev" });
    expect(result.isError).toBe(true);
    expect((result.structuredContent as { code?: string } | undefined)?.code).toBe("host_not_http");
  });

  it("a blank host is an error, never a quiet local read", async () => {
    const local = mockClient();
    const result = await run(local, {
      hostRegistryLoader: () => registryOf({ id: "unipc", transport: "http", url: "http://127.0.0.1:17433" }),
      hostBindingsLoader: () => noBindings,
    }, "rig_ps", { host: " " });
    expect(result.isError).toBe(true);
    expect((result.structuredContent as { code?: string } | undefined)?.code).toBe("invalid_host");
    expect(local.get).not.toHaveBeenCalled();
  });

  it("an omitted host keeps reading the local daemon", async () => {
    const local = mockClient();
    const result = await run(local, {
      hostRegistryLoader: () => registryOf(),
      hostBindingsLoader: () => noBindings,
    }, "rig_ps", {});
    expect(result.isError).toBeFalsy();
    expect(local.get).toHaveBeenCalledWith("/api/ps");
  });

  // The maintainer's narrowed ask: the remote client is bound to the calling agent, so a row written on the other host
  // names that agent as its sender. The daemon derives it from X-OpenRig-Session, exactly as a local write's.
  it("a remote queue_create names the calling seat as the item's sender", async () => {
    const box = recordingRemote();
    const result = await run(mockClient(), {
      seat: "impl@team",
      clientFactory: () => box.client,
      hostRegistryLoader: () => registryOf({ id: "unipc", transport: "http", url: "http://127.0.0.1:17433" }),
      hostBindingsLoader: () => noBindings,
    }, "rig_queue_create", { host: "unipc", destination: "qa@team", body: "Review the diff." });

    expect(result.isError).toBeFalsy();
    const create = box.calls.find((call) => call.path === "/api/queue/create");
    // The origin may qualify the seat; the agent it names is the caller's either way.
    expect(create?.headers["X-OpenRig-Session"]).toMatch(/^impl@team(@.+)?$/);
  });

  it("a remote queue_update note's advice names commands that reach the owner from here", async () => {
    const remote = remoteMock();
    const advice = (to: string) => `Recorded on qitem-remote's history. This note does not wake ops@devbox. If they need it now, `
      + `send them a message or create a queue item addressed to them: rig send ops@devbox "<message>"${to}, or rig queue create `
      + `--destination ops@devbox${to} --summary "<what they need>" --body-file <file>.`;
    remote.post = vi.fn(async () => ({ status: 200, data: { qitemId: "qitem-remote", state: "in-progress",
      advisories: [{ code: "note_without_wake", qitemId: "qitem-remote", owner: "ops@devbox", message: advice("") }] } }));
    const result = await run(mockClient(), {
      seat: "impl@team",
      clientFactory: () => remote,
      hostRegistryLoader: () => registryOf({ id: "unipc", transport: "http", url: "http://127.0.0.1:17433" }),
      hostBindingsLoader: () => noBindings,
    }, "rig_queue_update", { host: "unipc", qitemId: "qitem-remote", note: "the answer you asked for" });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { advisories?: unknown } | undefined)?.advisories).toEqual([
      { code: "note_without_wake", qitemId: "qitem-remote", owner: "ops@devbox", host: "unipc", message: advice(" --host unipc") }]);
  });

  it("checks a landed same-id retry on the selected remote host before applying new-work backoff", async () => {
    process.env.OPENRIG_TEST_HOST_TOKEN = "tok-123";
    onTestFinished(() => { delete process.env.OPENRIG_TEST_HOST_TOKEN; });
    const box = recordingRemote();
    const local = mockClient();
    local.get = vi.fn(async () => ({ status: 404, data: {} }));
    const result = await run(local, {
      seat: "impl@team",
      access: { principal: "local", owner: true, rigs: ["team"], roots: [], newWorkRetryAfterMs: 9000 },
      clientFactory: () => box.client,
      hostRegistryLoader: () => registryOf({ id: "unipc", transport: "http", url: "http://127.0.0.1:17433", bearer_env: "OPENRIG_TEST_HOST_TOKEN" }),
      hostBindingsLoader: () => noBindings,
    }, "rig_queue_create", { host: "unipc", qitemId: "qitem-already-remote", destination: "qa@team", body: "already landed" });
    expect(result.isError).toBeFalsy();
    expect(box.calls.find(call => call.path === "/api/queue/qitem-already-remote")?.headers.Authorization).toBe("Bearer tok-123");
    expect(box.calls.some(call => call.path === "/api/queue/create")).toBe(true);
    expect(local.get).not.toHaveBeenCalledWith("/api/queue/qitem-already-remote");
  });

  it("a remote send names the calling seat as the sender", async () => {
    const box = recordingRemote();
    const result = await run(mockClient(), {
      seat: "impl@team",
      clientFactory: () => box.client,
      hostRegistryLoader: () => registryOf({ id: "unipc", transport: "http", url: "http://127.0.0.1:17433" }),
      hostBindingsLoader: () => noBindings,
    }, "rig_send", { host: "unipc", session: "qa@team", text: "Build is green." });

    expect(result.isError).toBeFalsy();
    const send = box.calls.find((call) => call.path === "/api/transport/send");
    expect(send?.headers["X-OpenRig-Session"]).toMatch(/^impl@team(@.+)?$/);
  });

  it("a remote write from a server with no seat carries no sender, as a local one doesn't", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    dropUnfilledSeat();
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const box = recordingRemote();
    const result = await run(mockClient(), {
      clientFactory: () => box.client,
      hostRegistryLoader: () => registryOf({ id: "unipc", transport: "http", url: "http://127.0.0.1:17433" }),
      hostBindingsLoader: () => noBindings,
    }, "rig_send", { host: "unipc", session: "qa@team", text: "Build is green." });

    expect(result.isError).toBeFalsy();
    const send = box.calls.find((call) => call.path === "/api/transport/send");
    expect(send?.headers["X-OpenRig-Session"]).toBeUndefined();
    // The remote daemon learns the send came from another host, so its receipt offers no queue create made from here.
    expect(send?.body).toMatchObject({ session: "qa@team", fromAnotherHost: true });
  });

  /** The eight tools that take a `host`, with arguments each accepts. */
  const hostToolCalls = (host: string): Array<[string, Record<string, unknown>]> => [
    ["rig_ps", { host }],
    ["rig_send", { host, session: "qa@team", text: "Build is green." }],
    ["rig_capture", { host, session: "qa@team" }],
    ["rig_queue_create", { host, destination: "qa@team", body: "Review the diff." }],
    ["rig_queue_show", { host, qitemId: "qitem-1" }],
    ["rig_queue_list", { host }],
    ["rig_queue_update", { host, qitemId: "qitem-1", state: "done", closureReason: "no-follow-on" }],
    ["rig_queue_handoff", { host, qitemId: "qitem-1", to: "qa@team" }],
  ];
  const httpHost = { id: "unipc", transport: "http" as const, url: "http://127.0.0.1:17433" };

  // How access is decided (mcp-http.ts): stdio and unauthenticated loopback build no access (a local owner),
  // an HTTP token's grant builds one, and only `owner: true` marks it the daemon's owner. `host` needs that owner.
  it("a non-owner grant can't name a host on any of the eight host-aware tools", async () => {
    const nonOwner: McpAccess = { principal: "grok", owner: false, rigs: ["team"], roots: [], workspace: false };
    const calls = hostToolCalls("unipc");
    expect(calls).toHaveLength(8);
    for (const [tool, args] of calls) {
      const local = mockClient();
      const result = await run(local, {
        access: nonOwner,
        clientFactory: () => remoteMock(),
        hostRegistryLoader: () => registryOf(httpHost),
        hostBindingsLoader: () => noBindings,
      }, tool, args);
      expect(result.isError, tool).toBe(true);
      expect((result.structuredContent as { code?: string } | undefined)?.code, tool).toBe("host_not_available");
      expect(local.get, tool).not.toHaveBeenCalled();
      expect(local.post, tool).not.toHaveBeenCalled();
    }
  });

  it("an HTTP owner token's caller reaches the named host on all eight", async () => {
    const owner: McpAccess = { principal: "owner", owner: true, rigs: [], roots: [], workspace: false };
    for (const [tool, args] of hostToolCalls("unipc")) {
      const remote = remoteMock();
      await run(mockClient(), {
        access: owner,
        clientFactory: () => remote,
        hostRegistryLoader: () => registryOf(httpHost),
        hostBindingsLoader: () => noBindings,
      }, tool, args);
      expect(vi.mocked(remote.get).mock.calls.length + vi.mocked(remote.post).mock.calls.length, tool).toBeGreaterThan(0);
    }
  });

  it("a loopback caller with no auth (the stdio owner) reaches the named host on all eight", async () => {
    for (const [tool, args] of hostToolCalls("unipc")) {
      const remote = remoteMock();
      await run(mockClient(), {
        clientFactory: () => remote,
        hostRegistryLoader: () => registryOf(httpHost),
        hostBindingsLoader: () => noBindings,
      }, tool, args);
      expect(vi.mocked(remote.get).mock.calls.length + vi.mocked(remote.post).mock.calls.length, tool).toBeGreaterThan(0);
    }
  });

  it("a learned binding routes a host token only when eligibleQueueBindings admits it", async () => {
    const stale: HostBindingsFile = { version: 1, bindings: {
      unipc: { hostId: "self-abc", firstObservedAt: "", lastObservedAt: "", observedUrl: "http://127.0.0.1:9999" },
    } };
    const local = mockClient();
    const refused = await run(local, {
      hostRegistryLoader: () => registryOf(httpHost),
      hostBindingsLoader: () => stale,
    }, "rig_ps", { host: "self-abc" });
    expect(refused.isError).toBe(true);
    expect((refused.structuredContent as { code?: string } | undefined)?.code).toBe("unknown_host");
    expect((refused.content as Array<{ text: string }>)[0]?.text).toContain("isn't used");
    expect(local.get).not.toHaveBeenCalled();

    const eligible: HostBindingsFile = { version: 1, bindings: {
      unipc: { hostId: "self-abc", firstObservedAt: "", lastObservedAt: "", observedUrl: "http://127.0.0.1:17433" },
    } };
    const remote = remoteMock();
    const ok = await run(mockClient(), {
      clientFactory: () => remote,
      hostRegistryLoader: () => registryOf(httpHost),
      hostBindingsLoader: () => eligible,
    }, "rig_ps", { host: "self-abc" });
    expect(ok.isError).toBeFalsy();
    expect(remote.get).toHaveBeenCalled();
  });

  it("a host-targeted queue_show reads every follow-up row through that host's bearer", async () => {
    process.env.OPENRIG_TEST_HOST_TOKEN = "tok-show";
    onTestFinished(() => { delete process.env.OPENRIG_TEST_HOST_TOKEN; });
    const calls: Array<{ path: string; headers: Record<string, string> }> = [];
    const remote = new DaemonClient("http://127.0.0.1:17433", {
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const pathname = new URL(String(input)).pathname;
        calls.push({ path: pathname, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)) });
        const data = pathname.endsWith("/transitions") ? []
          : pathname === "/api/queue/list" ? [{ qitemId: "qitem-2", destinationSession: "qa@team", state: "pending" }]
            : { qitemId: "qitem-1", state: "handed-off", closureReason: "handed_off_to", closureTarget: "qa@team" };
        return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const result = await run(mockClient(), {
      seat: "impl@team",
      clientFactory: () => remote,
      hostRegistryLoader: () => registryOf({ ...httpHost, bearer_env: "OPENRIG_TEST_HOST_TOKEN" }),
      hostBindingsLoader: () => noBindings,
    }, "rig_queue_show", { host: "unipc", qitemId: "qitem-1" });

    expect(result.isError).toBeFalsy();
    expect(calls.map((call) => call.path)).toEqual(["/api/queue/qitem-1", "/api/queue/qitem-1/transitions", "/api/queue/list"]);
    for (const call of calls) {
      expect(call.headers.Authorization, call.path).toBe("Bearer tok-show");
      expect(call.headers["X-OpenRig-Session"], call.path).toMatch(/^impl@team(@.+)?$/);
    }
  });

  it("a host-targeted create reads its revises original through that host's bearer", async () => {
    process.env.OPENRIG_TEST_HOST_TOKEN = "tok-create";
    onTestFinished(() => { delete process.env.OPENRIG_TEST_HOST_TOKEN; });
    const calls: Array<{ path: string; headers: Record<string, string> }> = [];
    const remote = new DaemonClient("http://127.0.0.1:17433", {
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const pathname = new URL(String(input)).pathname;
        calls.push({ path: pathname, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)) });
        return new Response(JSON.stringify({ qitemId: "qitem-orig", chainOfRecord: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const result = await run(mockClient(), {
      seat: "impl@team",
      clientFactory: () => remote,
      hostRegistryLoader: () => registryOf({ ...httpHost, bearer_env: "OPENRIG_TEST_HOST_TOKEN" }),
      hostBindingsLoader: () => noBindings,
    }, "rig_queue_create", { host: "unipc", destination: "qa@team", body: "Also cover the README.", revises: "qitem-orig" });

    expect(result.isError).toBeFalsy();
    const original = calls.find((call) => call.path === "/api/queue/qitem-orig");
    expect(original?.headers.Authorization).toBe("Bearer tok-create");
    expect(original?.headers["X-OpenRig-Session"]).toMatch(/^impl@team(@.+)?$/);
  });

  it("the unknown-outcome recovery hint names the host it acted on", async () => {
    for (const [tool, args] of [["rig_queue_create", { host: "unipc", destination: "qa@team", body: "x" }],
      ["rig_queue_handoff", { host: "unipc", qitemId: "qitem-1", to: "qa@team" }]] as Array<[string, Record<string, unknown>]>) {
      const remote = remoteMock();
      remote.post = vi.fn(async () => { throw new Error("connection reset"); });
      const result = await run(mockClient(), {
        clientFactory: () => remote,
        hostRegistryLoader: () => registryOf(httpHost),
        hostBindingsLoader: () => noBindings,
      }, tool, args);
      expect(result.isError, tool).toBe(true);
      expect((result.content as Array<{ text: string }>)[0]?.text, tool).toContain("and host unipc");
      expect(result.structuredContent, tool).toMatchObject({ outcome: "unknown", host: "unipc" });
    }
  });

  it("a local unknown-outcome receipt carries no host", async () => {
    const local = mockClient();
    vi.mocked(local.post).mockRejectedValueOnce(new Error("connection reset"));
    const result = await run(local, {}, "rig_queue_handoff", { qitemId: "qitem-1", to: "qa@team" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ outcome: "unknown" });
    expect(result.structuredContent).not.toHaveProperty("host");
    expect((result.content as Array<{ text: string }>)[0]?.text).not.toContain("host");
  });

  it("a remote create with no return address names the host in its follow-up", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    dropUnfilledSeat();
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const box = recordingRemote();
    const result = await run(mockClient(), {
      clientFactory: () => box.client,
      hostRegistryLoader: () => registryOf(httpHost),
      hostBindingsLoader: () => noBindings,
    }, "rig_queue_create", { host: "unipc", destination: "qa@team", body: "Review the diff." });

    expect(result.isError).toBeFalsy();
    const unknownSender = (result.structuredContent as { unknownSender?: { followUp?: string } } | undefined)?.unknownSender;
    expect(unknownSender?.followUp).toContain("and host unipc");
  });
});


describe("MCP instruction resources", () => {
  const coreUri = "openrig://reference/coordination";
  async function connectInstructions(options: Parameters<typeof createMcpServer>[1] = {}) {
    const server = createMcpServer(mockClient(), options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "instruction-consumer", version: "1.0.0" });
    onTestFinished(async () => { await client.close(); await server.close(); });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }

  it("serves the generic coordination reference without an instruction extension", async () => {
    const client = await connectInstructions();
    expect((await client.listResources()).resources.map(resource => resource.uri)).toEqual([coreUri]);
    expect(await client.readResource({ uri: coreUri })).toEqual({
      contents: [{ uri: coreUri, mimeType: "text/plain", text: client.getInstructions() }],
    });
  });

  it("canonicalizes configured resource URIs for SDK list-then-read", async () => {
    const client = await connectInstructions({ instructions: { resources: [
      { uri: "https://example.com", name: "site-guide", mimeType: "text/markdown", text: "# Site guide" },
    ] } });
    const listed = (await client.listResources()).resources.find(resource => resource.name === "site-guide");
    expect(listed).toBeDefined();
    const read = await client.readResource({ uri: listed!.uri });
    expect(listed).toMatchObject({ uri: "https://example.com/", name: "site-guide", mimeType: "text/markdown" });
    expect(read).toEqual({ contents: [{ uri: "https://example.com/", mimeType: "text/markdown", text: "# Site guide" }] });
  });

  it("composes endpoint introductions without broadening read-only guidance or sharing resources", async () => {
    const access: McpAccess = {
      principal: "reader", owner: false, rigs: ["team"], roots: [], readOnly: true,
      external: { objects: { queue: ["show", "create"] } },
    };
    const aUri = "embedding://a/guide";
    const bUri = "embedding://b/guide";
    const a = await connectInstructions({ access, instructions: {
      introduction: "Use A's guide.", resources: [{ uri: aUri, name: "a-guide", mimeType: "text/markdown", text: "# A guide" }],
    } });
    const b = await connectInstructions({ access, instructions: {
      introduction: "Use B's guide.", resources: [{ uri: bUri, name: "b-guide", mimeType: "text/plain", text: "B guide" }],
    } });
    const core = await a.readResource({ uri: coreUri });
    const generic = (core.contents[0] as { text: string }).text;
    expect(generic).toContain("read operations only");
    expect(generic).not.toContain("rig_queue_create");
    expect(a.getInstructions()).toBe(`${generic}\n\nUse A's guide.`);
    expect(b.getInstructions()).toBe(`${generic}\n\nUse B's guide.`);
    expect((await a.listTools()).tools.map(tool => tool.name)).toEqual(["rig_queue_show"]);
    expect((await a.listResources()).resources.map(resource => resource.uri).sort()).toEqual([coreUri, aUri].sort());
    expect((await b.listResources()).resources.map(resource => resource.uri).sort()).toEqual([coreUri, bUri].sort());
    expect(await a.readResource({ uri: aUri })).toEqual({ contents: [{ uri: aUri, mimeType: "text/markdown", text: "# A guide" }] });
    expect(await b.readResource({ uri: bUri })).toEqual({ contents: [{ uri: bUri, mimeType: "text/plain", text: "B guide" }] });
    await expect(a.readResource({ uri: bUri })).rejects.toThrow();
    await expect(b.readResource({ uri: aUri })).rejects.toThrow();
  });
});
