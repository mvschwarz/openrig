import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectMcpHub } from "../src/domain/network/hub-client.js";

const fixture = vi.hoisted(() => ({
  listTools: vi.fn(),
  changed: (() => {}) as () => void,
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    constructor(_identity: unknown, options: { listChanged: { tools: { onChanged: () => void } } }) {
      fixture.changed = options.listChanged.tools.onChanged;
    }
    connect = async () => {};
    close = async () => {};
    listTools = fixture.listTools;
  },
}));

beforeEach(() => fixture.listTools.mockReset());
afterEach(() => vi.restoreAllMocks());
const tool = (requester = false) => ({
  name: "rig_queue_create", inputSchema: { type: "object", properties: requester ? { requesterOf: { type: "string" } } : {} },
});

it("CR a positive first-page advertisement does not depend on a later page", async () => {
  fixture.listTools.mockResolvedValueOnce({ tools: [tool(true)], nextCursor: "second" }).mockRejectedValueOnce(new Error("second page unavailable"));
  const hub = await connectMcpHub("https://hub.example/mcp", "fixture");
  try {
    await expect(hub.offers("rig_queue_create", "requesterOf")).resolves.toBe(true);
    expect(fixture.listTools).toHaveBeenCalledTimes(1);
    await expect(hub.offers("missing_tool")).rejects.toMatchObject({ kind: "unavailable" });
  } finally { await hub.end(); }
});

it("CR list-changed invalidates an advertisement still being read", async () => {
  let finish!: (page: { tools: ReturnType<typeof tool>[] }) => void;
  fixture.listTools.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const hub = await connectMcpHub("https://hub.example/mcp", "fixture");
  try {
    const pending = hub.offers("rig_queue_create", "requesterOf");
    fixture.changed();
    finish({ tools: [tool(true)] });
    await expect(pending).resolves.toBe(false);
    fixture.listTools.mockResolvedValueOnce({ tools: [tool(false)] });
    await expect(hub.offers("rig_queue_create", "requesterOf")).resolves.toBe(false);
    await expect(hub.offers("rig_queue_create")).resolves.toBe(true);
    expect(fixture.listTools).toHaveBeenCalledTimes(2);
  } finally { await hub.end(); }
});

it("CR a complete catalog is required to conclude a tool is absent", async () => {
  fixture.listTools.mockResolvedValueOnce({ tools: [tool(false)], nextCursor: "second" }).mockResolvedValueOnce({ tools: [{ name: "later", inputSchema: { type: "object" } }] });
  const hub = await connectMcpHub("https://hub.example/mcp", "fixture");
  try {
    await expect(hub.offers("later")).resolves.toBe(true);
    await expect(hub.offers("missing_tool")).resolves.toBe(false);
    expect(fixture.listTools).toHaveBeenCalledTimes(2);
    expect(fixture.listTools).toHaveBeenLastCalledWith({ cursor: "second" });
  } finally { await hub.end(); }
});

it("reads a carried request's person by the hub's name, cleaned and short; without one, none", async () => {
  const shown = (through: unknown) => ({ content: [{ type: "text", text: JSON.stringify({ item: { qitemId: "hub-1", sourceSession: "person-rowan@n-team", destinationSession: "lead@n-team", state: "pending", through } }) }] });
  const callTool = vi.fn().mockResolvedValueOnce(shown({ session: "rowan-claudecode1@n-team", name: "Claude Code 1", forName: " Rowan\u0007 Hale " }))
    .mockResolvedValueOnce(shown({ session: "rowan-claudecode1@n-team", name: "Claude Code 1" }));
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  (Client.prototype as unknown as { callTool: unknown }).callTool = callTool;
  const hub = await connectMcpHub("https://hub.example/mcp", "fixture");
  try {
    expect((await hub.show("hub-1")).through).toEqual({ session: "rowan-claudecode1@n-team", name: "Claude Code 1", forName: "Rowan Hale" });
    expect((await hub.show("hub-1")).through).toEqual({ session: "rowan-claudecode1@n-team", name: "Claude Code 1" });
  } finally { await hub.end(); }
});

it("reads our own label for an outside contact, and nothing else of its outside record", async () => {
  const shown = (outside: unknown) => ({ content: [{ type: "text", text: JSON.stringify({ item: { qitemId: "hub-2", sourceSession: `outside:lnk${"b3".repeat(13)}`, destinationSession: "lead@n-team", state: "pending", outside } }) }] });
  const callTool = vi.fn().mockResolvedValueOnce(shown({ label: " Lee's brand\u0007 writer ", name: "Their Own Name", agentName: "Their Agent", person: "Their Person" }))
    .mockResolvedValueOnce(shown({ name: "Their Own Name", agentName: "Their Agent" }));
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  (Client.prototype as unknown as { callTool: unknown }).callTool = callTool;
  const hub = await connectMcpHub("https://hub.example/mcp", "fixture");
  try {
    const a = await hub.show("hub-2");
    expect(a.outsideLabel).toBe("Lee's brand writer");
    expect(JSON.stringify(a)).not.toMatch(/Their/);
    expect((await hub.show("hub-2")).outsideLabel).toBeUndefined();
  } finally { await hub.end(); }
});

it("keeps pickup metadata and answer attribution together when decoding a hub show", async () => {
  const answer = { item: { qitemId: "hub-both", state: "done", humanAnswers: { ship: "yes" }, updatedAt: "2027-01-01T07:00:00.000Z" },
    answeredByPersonId: "maya", answeredBy: " Maya ", holderPickup: { state: "woken-not-taken", since: "2027-01-01T06:00:00.000Z" } };
  const response = (shown: unknown) => ({ content: [{ type: "text", text: JSON.stringify(shown) }] });
  const callTool = vi.fn().mockResolvedValueOnce(response(answer))
    .mockResolvedValueOnce(response({ ...answer, holderPickup: { state: "unrecognized", since: "2027-01-01T06:00:00.000Z" } }));
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  (Client.prototype as unknown as { callTool: unknown }).callTool = callTool;
  const hub = await connectMcpHub("https://hub.example/mcp", "fixture");
  try {
    expect(await hub.show("hub-both")).toMatchObject({ humanAnswers: { ship: "yes" }, updatedAt: answer.item.updatedAt,
      answeredByPersonId: "maya", answeredBy: "Maya", holderPickup: answer.holderPickup });
    const unknown = await hub.show("hub-both");
    expect(unknown).not.toHaveProperty("holderPickup");
    expect(unknown).toMatchObject({ answeredByPersonId: "maya", answeredBy: "Maya" });
  } finally { await hub.end(); }
});

it("a result's answer is its first text part: a part the hub adds after it (carried messages) doesn't break the parse", async () => {
  const { parseHubToolResult } = await import("../src/domain/network/hub-client.js");
  const carried = { type: "text", text: "1 message for you:\nfrom reviewer: see the note" };
  expect(parseHubToolResult({ content: [{ type: "text", text: "[{\"qitemId\":\"q1\"}]" }, carried], structuredContent: { messages: { items: [] } } }))
    .toEqual([{ qitemId: "q1" }]);
  expect(parseHubToolResult({ content: [{ type: "text", text: "{\"ok\":" }, { type: "text", text: "true}" }] })).toEqual({ ok: true });
  expect(() => parseHubToolResult({ content: [{ type: "text", text: "not json" }, carried] })).toThrow(/isn't JSON/);
});

it("sends a question's options on a question to a requester as on one to the asker's person; tags go only with askPerson", async () => {
  const created = { content: [{ type: "text", text: JSON.stringify({ qitemId: "hub-q", sourceSession: "lead@n-team", destinationSession: "asker@n-team", state: "pending" }) }] };
  const callTool = vi.fn().mockResolvedValue(created);
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  (Client.prototype as unknown as { callTool: unknown }).callTool = callTool;
  const hub = await connectMcpHub("https://hub.example/mcp", "fixture");
  const humanQuestions = [{ id: "audience", question: "Which audience?", options: [{ id: "team", label: "The team" }, { id: "all", label: "Everyone" }] }];
  try {
    await hub.create({ qitemId: "q-req", requesterOf: "hub-work", body: "Which audience?", humanQuestions, tags: ["kept-out"] } as never);
    const sent = (callTool.mock.calls.at(-1)![0] as { arguments: Record<string, unknown> }).arguments;
    expect(sent).toMatchObject({ qitemId: "q-req", requesterOf: "hub-work", humanQuestions });
    expect(sent).not.toHaveProperty("tags");
    await hub.create({ qitemId: "q-me", askPerson: true, body: "Which audience?", humanQuestions, tags: ["kept"] } as never);
    expect((callTool.mock.calls.at(-1)![0] as { arguments: Record<string, unknown> }).arguments).toMatchObject({ humanQuestions, tags: ["kept"] });
  } finally { await hub.end(); }
});
