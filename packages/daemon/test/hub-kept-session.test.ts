import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { carriedMessagesOf, HubError, keptHubConnect, KEPT_HUB_SESSION_MS, type HubSession } from "../src/domain/network/hub-client.js";

// The connector used to open a new MCP session for every pass and every look (initialize, initialized, a stream GET, then its
// calls). keptHubConnect keeps one per hub address and credential. These fix its rules; the mocked SDK below shows one connect for many calls.
const fixture = vi.hoisted(() => ({ connects: 0, closes: 0, calls: [] as Array<{ name: string; signal: AbortSignal | undefined }>, fail: null as Error | null,
  listTools: null as null | ((options?: { signal?: AbortSignal }) => Promise<unknown>), result: null as unknown }));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    connect = async () => { fixture.connects++; };
    close = async () => { fixture.closes++; };
    listTools = async (_params?: unknown, options?: { signal?: AbortSignal }) => fixture.listTools ? fixture.listTools(options) : { tools: [] };
    callTool = async (params: { name: string }, _schema: unknown, options?: { signal?: AbortSignal }) => {
      fixture.calls.push({ name: params.name, signal: options?.signal });
      if (fixture.fail) { const e = fixture.fail; fixture.fail = null; throw e; }
      if (fixture.result) { const r = fixture.result; fixture.result = null; return r; }
      return { content: [{ type: "text", text: "[]" }] };
    };
  },
}));
beforeEach(() => { fixture.connects = 0; fixture.closes = 0; fixture.calls = []; fixture.fail = null; fixture.listTools = null; fixture.result = null; });
afterEach(() => vi.restoreAllMocks());

/** A fake kept-session opener: counts opens and closes, and lets a test make one call fail. */
/** One pass as the connector makes it: connect, a call, then end() in a finally. */
async function pass(connect: (url: string, token: string) => Promise<HubSession>, url: string, token: string) {
  const hub = await connect(url, token);
  try { return await hub.listOwned("pending", 5); } finally { await hub.end(); }
}
const settle = () => new Promise((r) => setTimeout(r, 0));

function fakes() {
  const state = { opens: 0, closes: 0, next: null as Error | null };
  const session = (): HubSession => ({ listOwned: async () => { if (state.next) { const e = state.next; state.next = null; throw e; } return []; }, end: async () => {} } as unknown as HubSession);
  const open = async () => { state.opens++; return { lease: () => session(), close: async () => { state.closes++; } }; };
  return { state, open };
}

it("one kept session per hub and credential: a view's end leaves it open; another credential is another session", async () => {
  const { state, open } = fakes(), connect = keptHubConnect({ open });
  for (let i = 0; i < 5; i++) { const hub = await connect("https://hub.example/n/a/mcp", "tok-1"); await hub.listOwned("pending", 5); await hub.end(); }
  expect(state.opens).toBe(1); expect(state.closes).toBe(0);
  await connect("https://hub.example/n/a/mcp", "tok-2");
  expect(state.opens).toBe(2); expect(connect.size()).toBe(2);
  await connect.closeAll();
  expect(state.closes).toBe(2); expect(connect.size()).toBe(0);
});

it("a call that finds the hub unreachable or the credential refused drops the session; a refused call keeps it", async () => {
  const { state, open } = fakes(), connect = keptHubConnect({ open });
  const url = "https://hub.example/n/a/mcp";
  state.next = new HubError("refused", "out of scope");
  await expect(pass(connect, url, "t")).rejects.toMatchObject({ kind: "refused" });
  await pass(connect, url, "t");
  expect(state.opens).toBe(1);
  // An answer the hub gave (an MCP error) drops the session, with no retry: the session wasn't what failed.
  state.next = new HubError("unavailable", "The hub answered with an error: busy", undefined, undefined, { mcpError: true });
  await expect(pass(connect, url, "t")).rejects.toMatchObject({ kind: "unavailable" });
  await settle();
  expect(state.closes).toBe(1);
  await pass(connect, url, "t");
  expect(state.opens).toBe(2);
  state.next = new HubError("revoked", "refused this credential");
  await expect(pass(connect, url, "t")).rejects.toMatchObject({ kind: "revoked" });
  await pass(connect, url, "t");
  expect(state.opens).toBe(3);
});

it("a call its own caller aborted (a deadline, a look a pass cut short) leaves the session kept", async () => {
  const { state, open } = fakes(), connect = keptHubConnect({ open });
  const ac = new AbortController();
  const hub = await connect("https://hub.example/n/a/mcp", "t", ac.signal);
  ac.abort();
  state.next = new HubError("unavailable", "aborted");
  await expect(hub.listOwned("pending", 5)).rejects.toMatchObject({ kind: "unavailable" });
  await connect("https://hub.example/n/a/mcp", "t");
  expect(state.opens).toBe(1); expect(state.closes).toBe(0);
});

it("a session older than its age is closed and a fresh one opened (the tool list is read again); a failed open isn't kept", async () => {
  let t = 1_000_000;
  const { state, open } = fakes(), connect = keptHubConnect({ open, now: () => t });
  await pass(connect, "https://hub.example/n/a/mcp", "t");
  t += KEPT_HUB_SESSION_MS - 1;
  await pass(connect, "https://hub.example/n/a/mcp", "t");
  expect(state.opens).toBe(1);
  t += 1;
  await pass(connect, "https://hub.example/n/a/mcp", "t");
  await settle();
  expect(state.opens).toBe(2); expect(state.closes).toBe(1);
  let opens = 0;
  const flaky = keptHubConnect({ open: async () => { if (opens++ === 0) throw new HubError("unavailable", "down"); return { lease: () => ({ end: async () => {} } as unknown as HubSession), close: async () => {} }; } });
  await expect(flaky("https://hub.example/n/b/mcp", "t")).rejects.toMatchObject({ kind: "unavailable" });
  await flaky("https://hub.example/n/b/mcp", "t");
  expect(opens).toBe(2);
});

it("through the real client: one MCP connect for many passes, each call carrying its own pass's signal, and closeAll closes it", async () => {
  const connect = keptHubConnect();
  const signals = [new AbortController().signal, new AbortController().signal, new AbortController().signal];
  for (const signal of signals) { const hub = await connect("https://hub.example/n/a/mcp", "tok", signal); await hub.listOwned("pending", 5); await hub.end(); }
  expect(fixture.connects).toBe(1);
  expect(fixture.calls.map((c) => c.name)).toEqual(["rig_queue_list", "rig_queue_list", "rig_queue_list"]);
  expect(fixture.calls.map((c) => c.signal)).toEqual(signals);
  expect(fixture.closes).toBe(0);
  await connect.closeAll();
  expect(fixture.closes).toBe(1);
});

it("a session dropped while a look still reads it is closed only when that look ends", async () => {
  let t = 0;
  const { state, open } = fakes(), connect = keptHubConnect({ open, now: () => t });
  const look = await connect("https://hub.example/n/a/mcp", "t");
  t += KEPT_HUB_SESSION_MS;
  const pass = await connect("https://hub.example/n/a/mcp", "t");
  expect(state.opens).toBe(2);
  expect(state.closes).toBe(0);
  await look.end(); await look.end();
  await new Promise((r) => setTimeout(r, 0));
  expect(state.closes).toBe(1);
  await pass.end();
  expect(state.closes).toBe(1);
});

it("a connect that waited on another's open opens its own when that one's pass ended it", async () => {
  let opens = 0;
  const connect = keptHubConnect({ open: (_url, _token, signal) => {
    opens++;
    return new Promise((resolve, reject) => {
      if (opens > 1) { resolve({ lease: () => ({ listOwned: async () => [], end: async () => {} } as unknown as HubSession), close: async () => {} }); return; }
      signal?.addEventListener("abort", () => reject(new HubError("unavailable", "The pass ended before it reached the hub.")), { once: true });
    });
  } });
  const first = new AbortController(), second = new AbortController();
  const a = connect("https://hub.example/n/a/mcp", "t", first.signal);
  const b = connect("https://hub.example/n/a/mcp", "t", second.signal);
  first.abort();
  await expect(a).rejects.toMatchObject({ kind: "unavailable" });
  await expect((await b).listOwned("pending", 5)).resolves.toEqual([]);
  expect(opens).toBe(2);
});

it("one view's end doesn't fail a tool-list read another view shares, nor drop the session", async () => {
  // As the SDK does, a read given a signal fails when it aborts.
  let finish!: (page: unknown) => void;
  fixture.listTools = (options) => new Promise((resolve, reject) => {
    finish = resolve;
    options?.signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")), { once: true });
  });
  const connect = keptHubConnect();
  const first = new AbortController(), second = new AbortController();
  const a = await connect("https://hub.example/n/a/mcp", "tok", first.signal);
  const b = await connect("https://hub.example/n/a/mcp", "tok", second.signal);
  const readA = a.offers("rig_queue_list"), readB = b.offers("rig_queue_list");
  first.abort();
  await expect(readA).rejects.toMatchObject({ kind: "unavailable" });
  finish({ tools: [{ name: "rig_queue_list", inputSchema: { type: "object" } }] });
  await expect(readB).resolves.toBe(true);
  await a.end(); await b.end();
  expect(connect.size()).toBe(1);
  expect(fixture.connects).toBe(1); expect(fixture.closes).toBe(0);
  await connect.closeAll();
});

it("a call on a reused session the hub let go is made once more on a fresh session; a fresh session's failure isn't retried", async () => {
  let opens = 0;
  const gone = () => new HubError("unavailable", "The hub couldn't be reached: Session not found", undefined, undefined, { status: 404 });
  const open = async () => {
    const n = ++opens;
    return { lease: () => ({ listOwned: async () => { if (n === 1 && opens === 1 && used++ > 0) throw gone(); if (n === 3) throw gone(); return [{ n }]; }, end: async () => {} } as unknown as HubSession),
      close: async () => {} };
  };
  let used = 0;
  const connect = keptHubConnect({ open });
  await expect(pass(connect, "https://hub.example/n/a/mcp", "t")).resolves.toEqual([{ n: 1 }]);
  // The second pass reuses session 1, which the hub has let go: its call is answered by session 2.
  await expect(pass(connect, "https://hub.example/n/a/mcp", "t")).resolves.toEqual([{ n: 2 }]);
  expect(opens).toBe(2);
  // A session just opened that fails the same way isn't opened a third time for the same call.
  await connect.closeAll();
  await expect(pass(connect, "https://hub.example/n/a/mcp", "t")).rejects.toMatchObject({ kind: "unavailable" });
  expect(opens).toBe(3);
});

/** A pool over fake sessions whose `note` fails as `failNote` says on the given session numbers: -> how many notes each session got. */
function writes(failNote: (session: number) => Error | null) {
  const notes: number[] = [];
  let opens = 0;
  const open = async () => {
    const n = ++opens;
    return { lease: () => ({ listOwned: async () => [], note: async () => { notes.push(n); const e = failNote(n); if (e) throw e; },
      end: async () => {} } as unknown as HubSession), close: async () => {} };
  };
  return { notes, opens: () => opens, connect: keptHubConnect({ open }) };
}
const url = "https://hub.example/n/a/mcp";
async function notePass(connect: ReturnType<typeof keptHubConnect>) {
  const hub = await connect(url, "t");
  try { await hub.note("q1", "Picked up."); } finally { await hub.end(); }
}

it("a write whose answer was lost on a reused session isn't sent again: its outcome stays unknown, and the session is dropped", async () => {
  // No answer at all: the hub may have written the note and lost only its reply.
  const w = writes((n) => n === 1 && w.notes.length > 1 ? new HubError("unavailable", "The hub couldn't be reached: other side closed") : null);
  await notePass(w.connect);
  await expect(notePass(w.connect)).rejects.toMatchObject({ kind: "unavailable" });
  expect(w.notes).toEqual([1, 1]);
  expect(w.opens()).toBe(1);
  await notePass(w.connect);
  expect(w.opens()).toBe(2);
});

it("a write on a reused session the hub let go (404), or that never reached the hub, is sent once more on a fresh session", async () => {
  const gone = writes((n) => n === 1 && gone.notes.length > 1 ? new HubError("unavailable", "Session not found", undefined, undefined, { status: 404 }) : null);
  await notePass(gone.connect);
  await notePass(gone.connect);
  expect(gone.notes).toEqual([1, 1, 2]);
  const unsent = writes((n) => n === 1 && unsent.notes.length > 1 ? new HubError("unavailable", "connect ECONNREFUSED", undefined, undefined, undefined, true) : null);
  await notePass(unsent.connect);
  await notePass(unsent.connect);
  expect(unsent.notes).toEqual([1, 1, 2]);
});

it("a retry that fails again follows the drop rule: the fresh session is dropped too, and the call isn't made a third time", async () => {
  const w = writes((n) => (n === 1 && w.notes.length > 1) || n === 2 ? new HubError("unavailable", "Session not found", undefined, undefined, { status: 404 }) : null);
  await notePass(w.connect);
  await expect(notePass(w.connect)).rejects.toMatchObject({ kind: "unavailable" });
  expect(w.notes).toEqual([1, 1, 2]);
  expect(w.connect.size()).toBe(0);
});

it("a refused connection is a request that never reached the hub", async () => {
  const { hubFailure } = await import("../src/domain/network/hub-client.js");
  const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" }) });
  const reset = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  expect(hubFailure(refused)).toMatchObject({ kind: "unavailable", notSent: true });
  expect(hubFailure(reset)).toMatchObject({ kind: "unavailable", notSent: false });
});

it("a result's carried messages are kept for the connector, once, and the result still reads as the tool's own answer", async () => {
  const connect = keptHubConnect();
  const message = { id: "m-1", from: "Dana", text: 'A note on your request "Review": Looks good.', thread: "hub-1", at: "2026-06-01T10:00:00.000Z" };
  fixture.result = { content: [{ type: "text", text: "[]" }, { type: "text", text: '\nFrom Dana (thread "hub-1"): "A note on your request..."' }],
    structuredContent: { messages: { items: [message], more: 0 } } };
  const hub = await connect("https://hub.example/n/a/mcp", "tok");
  expect(await hub.listOwned("pending", 5)).toEqual([]);
  expect(hub.carried?.()).toEqual([message]);
  expect(hub.carried?.()).toEqual([]);
  await hub.end();
  const next = await connect("https://hub.example/n/a/mcp", "tok");
  await next.listOwned("pending", 5);
  expect(next.carried?.()).toEqual([]);
  await connect.closeAll();
});

it("carried messages: both of the hub's shapes, none from an error, and a malformed entry left out", () => {
  const item = { id: "m-2", from: "Lee", text: "Ping.", at: "2026-06-01T10:00:00.000Z" };
  expect(carriedMessagesOf({ structuredContent: { ok: true, messages: [item], more: 0 } })).toEqual([{ ...item, thread: null }]);
  expect(carriedMessagesOf({ structuredContent: { messages: { items: [item, { id: "", text: "x" }, { id: "m-3" }, null], more: 0 } } })).toEqual([{ ...item, thread: null }]);
  expect(carriedMessagesOf({ isError: true, structuredContent: { messages: { items: [item] } } })).toEqual([]);
  expect(carriedMessagesOf({ structuredContent: { messages: "none" } })).toEqual([]);
  expect(carriedMessagesOf({})).toEqual([]);
});

it("the hub's real show answer: the person's note and every note-only transition beside the item are read", async () => {
  const connect = keptHubConnect();
  // The hub's transition id is its row id: a number (network-core.js transitions()).
  const tr = (transitionId: number, state: string, note: string | null, actorConnection: string | null = "conpersondana") =>
    ({ transitionId, qitemId: "hub-1", ts: `2026-06-01T10:00:0${transitionId}.000Z`, state, transitionNote: note, actorSession: "person-dana@n-net", actorConnection });
  const answer = { viewer: { seat: "dev-impl@lab" }, item: { qitemId: "hub-1", sourceSession: "dev-impl@lab", destinationSession: "person-dana@n-net", state: "pending" },
    personNote: { by: "Dana", at: "2026-06-01T10:00:03.000Z", text: "Second." },
    transitions: [tr(1, "pending", "Created.", "conseat"), tr(2, "pending", "First."), tr(3, "pending", "Second."), tr(4, "in-progress", "Picked up.", "conseat")] };
  fixture.result = { content: [{ type: "text", text: JSON.stringify(answer) }] };
  const hub = await connect("https://hub.example/n/a/mcp", "tok");
  const shown = await hub.show("hub-1");
  expect(shown.personNote).toEqual({ by: "Dana", at: "2026-06-01T10:00:03.000Z", text: "Second." });
  // The first transition is the create, and the last changes state: neither is a note.
  expect(shown.notes).toEqual([
    { id: "2", at: "2026-06-01T10:00:02.000Z", by: "person-dana@n-net", byConnection: "conpersondana", text: "First." },
    { id: "3", at: "2026-06-01T10:00:03.000Z", by: "person-dana@n-net", byConnection: "conpersondana", text: "Second." }]);
  await connect.closeAll();
});

// The hub's own answers, captured from the hub in-process (an agent's request, then two notes from the network's owner) and kept to the
// fields the connector reads: its rig_queue_show result, with the latest note's carried copy, and its rig_team result's seats.
const REAL = JSON.parse(readFileSync(new URL("./fixtures/hub-show-person-notes.json", import.meta.url), "utf8")) as { shown: unknown; team: unknown };

it("the hub's captured show answer: both person's notes by their numeric transition ids, the latest person's note, and its carried copy", async () => {
  const connect = keptHubConnect();
  fixture.result = REAL.shown;
  const hub = await connect("https://hub.example/n/a/mcp", "tok");
  const shown = await hub.show("qitem-cap1");
  expect(shown.personNote).toMatchObject({ by: "Rowan", text: "Second: never mind, main." });
  expect(shown.notes?.map((n) => [n.id, n.text, n.byConnection])).toEqual([
    ["5", "First: which branch?", "conrowanaaaaaaaaaaaaaaaaaaaaa"], ["6", "Second: never mind, main.", "conrowanaaaaaaaaaaaaaaaaaaaaa"]]);
  expect(hub.carried?.().map((m) => [m.from, m.thread, m.text])).toEqual([["Rowan", "qitem-cap1", 'A note on your request "Ship the notes today?": Second: never mind, main.']]);
  await connect.closeAll();
});

it("the hub's captured team answer names the network's owner as a person", () => {
  const sc = (REAL.team as { structuredContent: { seats: Array<{ connection: string; kind: string; label: string }> } }).structuredContent;
  expect(sc.seats.find((e) => e.connection === "conrowanaaaaaaaaaaaaaaaaaaaaa")).toMatchObject({ kind: "person", label: "Rowan" });
});
