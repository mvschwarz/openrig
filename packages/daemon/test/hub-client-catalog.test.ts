import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectMcpHub } from "../src/domain/network/hub-client.js";

const fixture = vi.hoisted(() => ({
  listTools: vi.fn(),
  callTool: vi.fn(),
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
    callTool = fixture.callTool;
  },
}));

beforeEach(() => { fixture.listTools.mockReset(); fixture.callTool.mockReset(); });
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

const SHIP = [{ id: "ship", question: "Ship the draft?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }];
const answer = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

it("each connection reads its own tool list, so a hub that started offering options is seen by the next connection", async () => {
  const offered = (yes: boolean) => ({ tools: [{ name: "rig_queue_create", inputSchema: { type: "object", properties: yes ? { humanQuestions: { type: "array" } } : {} } }] });
  fixture.listTools.mockResolvedValueOnce(offered(false)).mockResolvedValueOnce(offered(true));
  const first = await connectMcpHub("https://hub.example/mcp", "fixture");
  try { await expect(first.offers("rig_queue_create", "humanQuestions")).resolves.toBe(false); } finally { await first.end(); }
  const next = await connectMcpHub("https://hub.example/mcp", "fixture");
  try { await expect(next.offers("rig_queue_create", "humanQuestions")).resolves.toBe(true); } finally { await next.end(); }
  expect(fixture.listTools).toHaveBeenCalledTimes(2);
});

it("a create carries options only when given, and a show reads a person's choice back", async () => {
  const hub = await connectMcpHub("https://hub.example/mcp", "fixture");
  try {
    fixture.callTool.mockResolvedValue(answer({ qitemId: "q-1", sourceSession: "alex@team", destinationSession: "pat@team", state: "pending", humanQuestions: SHIP }));
    expect(await hub.create({ qitemId: "q-1", requesterOf: "w-1", body: "Ship the draft?", humanQuestions: SHIP })).toMatchObject({ humanQuestions: SHIP });
    expect(fixture.callTool).toHaveBeenLastCalledWith({ name: "rig_queue_create", arguments: { qitemId: "q-1", requesterOf: "w-1", body: "Ship the draft?", humanQuestions: SHIP } });
    await hub.create({ qitemId: "q-2", destination: "sam@team", body: "Plain" });
    expect(fixture.callTool.mock.calls.at(-1)?.[0].arguments).not.toHaveProperty("humanQuestions");
    fixture.callTool.mockResolvedValueOnce(answer({ item: { qitemId: "q-1", sourceSession: "alex@team", destinationSession: "pat@team", state: "done",
      closureReason: "no-follow-on", resolution: "Ship the draft?: Yes", humanQuestions: SHIP, humanAnswers: { ship: "yes" } } }));
    expect(await hub.show("q-1")).toMatchObject({ resolution: "Ship the draft?: Yes", humanAnswers: { ship: "yes" }, humanQuestions: SHIP });
    // An answer that's neither an option's id nor a typed reply isn't read as one.
    fixture.callTool.mockResolvedValueOnce(answer({ item: { qitemId: "q-1", state: "done", humanAnswers: { ship: 1 } } }));
    expect((await hub.show("q-1")).humanAnswers).toBeNull();
  } finally { await hub.end(); }
});

it("a show keeps a mixed answer: one question's clicked option and the words typed under another", async () => {
  const hub = await connectMcpHub("https://hub.example/mcp", "fixture");
  try {
    // Core records a typed reply under its question beside the clicks (HumanAnswers: an option id or a typed reply).
    const typed = { kind: "typed-reply", text: "After the Tuesday release", placement: "explicit", unansweredCount: 0 };
    fixture.callTool.mockResolvedValueOnce(answer({ item: { qitemId: "q-1", state: "done", humanAnswers: { ship: "yes", when: typed } } }));
    expect((await hub.show("q-1")).humanAnswers).toEqual({ ship: "yes", when: { kind: "typed-reply", text: "After the Tuesday release", placement: "explicit" } });
    // An entry that's neither is left out and the rest kept; nothing is made up for it.
    fixture.callTool.mockResolvedValueOnce(answer({ item: { qitemId: "q-1", state: "done",
      humanAnswers: { ship: "yes", when: { kind: "typed-reply" }, how: { text: "Quietly" }, count: 2 } } }));
    expect((await hub.show("q-1")).humanAnswers).toEqual({ ship: "yes" });
  } finally { await hub.end(); }
});
