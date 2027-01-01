import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, appendFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  callWeights, classifyTrigger, createPiTranscriptParser, evalKinds, piToolKinds, sharesOf, tallyTurns,
  type OverheadTurn,
} from "../src/domain/coordination-overhead.js";
import { nativeIdFromLine } from "../src/domain/native-record-identity.js";
import { nativeSessionRecord, nativeSessionsForNode, piNativeRecord } from "../src/domain/native-session-history.js";
import { TranscriptTurnCache, readRigOverhead, seatTranscripts, type SeatTranscripts } from "../src/domain/coordination-overhead-reader.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// The pi transcript (senpi JSONL, session format v3): the same method, a third runtime. Every entry is {type, id,
// parentId, timestamp}; the first line is the session header; a call is one assistant message entry, kept also when it
// aborted with no usage (Pi persists those, the DB's usage facts count them, and the seat did spend the read).

const PI_ID = "3f9d2a10-1111-4222-8333-444455556666";
let seq = 0;
const header = (extra: Record<string, unknown> = {}, ts = "2026-12-24T10:00:00.000Z") =>
  JSON.stringify({ type: "session", version: 3, id: PI_ID, timestamp: ts, cwd: "/w/team/seat", ...extra });
const entry = (type: string, ts: string, body: Record<string, unknown> = {}) =>
  JSON.stringify({ type, id: `a${(++seq).toString(16).padStart(7, "0")}`, parentId: null, timestamp: ts, ...body });
const user = (text: string, ts: string, extra: Record<string, unknown> = {}) =>
  entry("message", ts, { message: { role: "user", content: text }, ...extra });
const usageOf = (over: Record<string, unknown> = {}) =>
  ({ input: 100, output: 10, cacheRead: 4000, cacheWrite: 50, reasoning: 5, totalTokens: 4110, cost: { total: 0.0001 }, ...over });
const assistant = (ts: string, opts: { usage?: Record<string, unknown> | null; toolCalls?: Array<{ name: string; args?: unknown }>; responseId?: string; stopReason?: string } = {}) =>
  entry("message", ts, {
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Working." },
        ...(opts.toolCalls ?? []).map((t, i) => ({ type: "toolCall", id: `tc_${seq}_${i}`, name: t.name, arguments: t.args ?? {} })),
      ],
      ...(opts.usage === null ? {} : { usage: opts.usage ?? usageOf() }),
      stopReason: opts.stopReason ?? "stop",
      model: "deepseek-v4.1-flash",
      provider: "openai-completions",
      ...(opts.responseId ? { responseId: opts.responseId } : {}),
    },
  });
const feed = (lines: string[]) => { const p = createPiTranscriptParser(); for (const l of lines) p.feed(l); return p; };
const callsOf = (t: { calls: Record<string, number> }) => Object.values(t.calls).reduce((a, b) => a + b, 0);

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "pi-overhead-")); dirs.push(d); return d; };

describe("pi parser — what started a turn", () => {
  it("OpenRig's own seat prompts are system, queue pastes are handoffs, a person's line is human", () => {
    const p = feed([
      header(),
      user("[OpenRig watchdog] wake: you have open work", "2026-12-24T10:00:01.000Z"),
      user("From: lead@team\nTo: seat@team\n---\nQueue handoff: qitem-20261224-abc - check your queue.", "2026-12-24T10:00:02.000Z"),
      user("# Seat rebuild handover for core.supervisor — restore your role and continue.", "2026-12-24T10:00:03.000Z"),
      user("=== OpenRig seat handover ===\nThe previous seat stopped mid-task.", "2026-12-24T10:00:04.000Z"),
      user("# Role: Queue Worker\nYou are the queue worker for rig coordination.", "2026-12-24T10:00:05.000Z"),
      user("Read your role file and durable campaign brief before acting.", "2026-12-24T10:00:06.000Z"),
      user("# Queue Worker — Startup Context\nYour rig: coordination.", "2026-12-24T10:00:07.000Z"),
      user("[REVIEW-GATE] Review the queued item before merging.", "2026-12-24T10:00:08.000Z"),
      user("Can you fix the failing test?", "2026-12-24T10:00:09.000Z"),
      user("From: peer@team\nTo: seat@team\n---\nFYI the tests pass, no reply needed.", "2026-12-24T10:00:10.000Z"),
    ]);
    expect(p.turns.map((t) => [t.trigger, t.fyi])).toEqual([
      ["watchdog", false], ["agent_handoff", false], ["system", false], ["system", false], ["system", false],
      ["system", false], ["system", false], ["system", false], ["human", false], ["agent_message", true],
    ]);
  });
  it("a user message carried as content blocks reads like a string", () => {
    const p = createPiTranscriptParser();
    p.feed(header());
    p.feed(JSON.stringify({ type: "message", id: "a1", parentId: null, timestamp: "2026-12-24T10:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "<system-reminder>x</system-reminder>please fix it" }] } }));
    expect(p.turns[0]).toMatchObject({ trigger: "human", fyi: false });
  });
});

describe("pi parser — what one toolCall counts as", () => {
  it("the pi tool map", () => {
    const p = feed([
      header(),
      user("go", "2026-12-24T10:00:01.000Z"),
      assistant("2026-12-24T10:00:02.000Z", { toolCalls: [
        { name: "bash", args: { command: "git push" } },
        { name: "write", args: { path: "/w/src/app.ts" } },
        { name: "write", args: { path: "/tmp/reply.md" } },
        { name: "write", args: { path: "/w/notes/RECAP.md" } },
        { name: "read" },
        { name: "task_send", args: { to: "peer@team" } },
        { name: "task", args: { prompt: "do it" } },
        { name: "memory", args: { command: "create" } },
        { name: "todo" },
        { name: "tool.monitor", args: {} },
        { name: "frobnicate", args: {} },
      ] }),
    ]);
    expect(p.turns[0]!.calls[0]!.kinds).toEqual({ prod: 3, scratch: 1, orient: 2, read: 1, coord_msg: 1, wait: 2, script_read: 1 });
  });
  it("senpi's tool.-prefixed names map like their bare names", () => {
    expect(piToolKinds("tool.write", { path: "/w/src/app.ts" })).toEqual(["prod"]);
    expect(piToolKinds("tool.read", {})).toEqual(["read"]);
    expect(piToolKinds("tool.bash", { command: "rig send a@b hi" })).toEqual(["coord_msg"]);
  });
});

describe("pi parser — eval reads the code it carries", () => {
  it("Bun.$ templates are shell commands", () => {
    expect(piToolKinds("eval", { code: "const r = await Bun.$`rig send peer@team hi`.text();" })).toEqual(["coord_msg"]);
    expect(piToolKinds("eval", { code: "await Bun.$`npm test`;" })).toEqual(["prod"]);
    expect(piToolKinds("eval", { code: "await Bun.$`rig queue list`;" })).toEqual(["coord_board"]);
    expect(piToolKinds("eval", { code: "await Bun.$`cat /w/src/app.ts`;" })).toEqual(["read"]);
  });
  it("tool.bash calls are read by their command string", () => {
    expect(evalKinds(`await tool.bash({ command: "git commit -m x" })`)).toEqual(["prod"]);
    expect(evalKinds(`await tool.bash({ "command": "sleep 5" })`)).toEqual(["wait"]);
    expect(evalKinds(`await tool.bash({ command: 'rig whoami --json' })`)).toEqual(["orient"]);
  });
  it("direct tool references keep their kind, and a write's target decides where it goes", () => {
    expect(evalKinds(`tool.read("/w/src/app.ts")`)).toEqual(["read"]);
    expect(evalKinds(`tool.task_send({ to: "a@b", body })`)).toEqual(["coord_msg"]);
    expect(evalKinds(`tool.write("/tmp/msg.md", body)`)).toEqual(["scratch"]);
    expect(evalKinds(`tool.edit("/w/src/app.ts", ...)`)).toEqual(["prod"]);
  });
  it("code naming no tool is judged by what it does", () => {
    expect(evalKinds(`open('f.txt','w').write('x')`)).toEqual(["script_prod"]);
    expect(evalKinds(`const rows = db.prepare("SELECT ...").all();`)).toEqual(["script_read"]);
    expect(evalKinds("")).toEqual(["script_read"]);
  });
});

describe("pi parser — calls, usage and dedupe", () => {
  it("one assistant entry is one call with its usage; cacheWrite1h splits the write weight", () => {
    const p = feed([header(), user("go", "2026-12-24T10:00:01.000Z"),
      assistant("2026-12-24T10:00:02.000Z", { usage: usageOf({ cacheWrite1h: 20 }), responseId: "r1" })]);
    expect(p.turns[0]!.calls).toHaveLength(1);
    expect(p.turns[0]!.calls[0]!.tokens).toEqual({ input: 100, cacheWrite: 50, cacheRead: 4000, output: 10, cacheWrite1h: 20 });
    expect(callWeights(p.turns[0]!.calls[0]!.tokens).cost).toBeCloseTo(627.5, 6);
  });
  it("without cacheWrite1h the whole write weighs 1.25", () => {
    const p = feed([header(), user("go", "2026-12-24T10:00:01.000Z"),
      assistant("2026-12-24T10:00:02.000Z", { usage: usageOf() })]);
    expect(p.turns[0]!.calls[0]!.tokens.cacheWrite1h).toBe(0);
    expect(callWeights(p.turns[0]!.calls[0]!.tokens).cost).toBeCloseTo(100 + 1.25 * 50 + 400 + 50, 6);
  });
  it("a repeated responseId is one call, with the final usage", () => {
    const p = feed([header(), user("go", "2026-12-24T10:00:01.000Z"),
      assistant("2026-12-24T10:00:02.000Z", { usage: usageOf({ output: 1 }), responseId: "r1" }),
      assistant("2026-12-24T10:00:02.000Z", { usage: usageOf({ output: 40 }), responseId: "r1" })]);
    expect(p.turns[0]!.calls).toHaveLength(1);
    expect(p.turns[0]!.calls[0]!.tokens.output).toBe(40);
  });
  it("an aborted or errored entry is still a call, weighing nothing", () => {
    const p = feed([header(), user("go", "2026-12-24T10:00:01.000Z"),
      assistant("2026-12-24T10:00:02.000Z", { usage: usageOf({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), stopReason: "aborted" }),
      assistant("2026-12-24T10:00:03.000Z", { usage: null, stopReason: "error" })]);
    const t = tallyTurns(p.turns);
    expect(callsOf(t)).toBe(2);
    expect(t.weight.cost.P + t.weight.cost.C + t.weight.cost.O + t.weight.cost.H).toBe(0);
    expect(sharesOf(t)).toBeNull();
  });
  it("injected context, compaction, tool results and standalone usage entries are neither turns nor calls", () => {
    const p = feed([
      header(),
      entry("custom_message", "2026-12-24T10:00:00.000Z", { message: { role: "user", content: "injected" } }),
      entry("session_info", "2026-12-24T10:00:00.000Z", { info: {} }),
      entry("model_change", "2026-12-24T10:00:00.000Z", { model: "x" }),
      entry("custom", "2026-12-24T10:00:00.000Z", { custom: {} }),
      entry("compaction", "2026-12-24T10:00:00.500Z", { summary: "so far" }),
      entry("toolResult", "2026-12-24T10:00:01.000Z", { message: { role: "toolResult", content: "ok", usage: usageOf() } }),
      entry("usage", "2026-12-24T10:00:01.500Z", { usage: usageOf(), kind: "model_call" }),
      user("go", "2026-12-24T10:00:02.000Z"),
      assistant("2026-12-24T10:00:03.000Z", {}),
    ]);
    expect(p.turns).toHaveLength(1);
    expect(callsOf(tallyTurns(p.turns))).toBe(1);
  });
  it("an assistant entry before any user message opens a human turn, as Claude's parser does", () => {
    const p = feed([header(), assistant("2026-12-24T10:00:02.000Z", {})]);
    expect(p.turns[0]).toMatchObject({ trigger: "human" });
    expect(callsOf(tallyTurns(p.turns))).toBe(1);
  });
  it("keeps no transcript text: only counts, kinds and times", () => {
    const p = feed([header(), user("the secret plan is xyzzy", "2026-12-24T10:00:01.000Z"), assistant("2026-12-24T10:00:02.000Z", {})]);
    expect(JSON.stringify(p.turns)).not.toContain("xyzzy");
    expect(JSON.stringify(p.turns)).not.toContain("Working.");
  });
});

describe("pi parser — a fork's copied history is not the fork's spend", () => {
  it("entries at or before the fork header's time are the parent's and stay out", () => {
    const p = feed([
      header({ parentSession: "/home/seat/.openrig/state/pi/s1/sessions/2026-12-23_xx.jsonl" }, "2026-12-24T10:00:00.000Z"),
      user("inherited first message", "2026-12-24T09:59:00.000Z"),
      assistant("2026-12-24T09:59:30.000Z", {}),
      user("stamped exactly at the header, like a copy can be", "2026-12-24T10:00:00.000Z"),
      user("the fork's own first message", "2026-12-24T10:00:01.000Z"),
      assistant("2026-12-24T10:00:02.000Z", {}),
    ]);
    expect(p.turns.map((t) => t.ts)).toEqual(["2026-12-24T10:00:01.000Z"]);
    expect(callsOf(tallyTurns(p.turns))).toBe(1);
  });
  it("a session without parentSession counts every entry, whenever it is stamped", () => {
    const p = feed([
      header({}, "2026-12-24T10:00:00.000Z"),
      user("resumed into place, stamped before the header", "2026-12-24T09:00:00.000Z"),
      assistant("2026-12-24T09:00:01.000Z", {}),
    ]);
    expect(p.turns).toHaveLength(1);
    expect(callsOf(tallyTurns(p.turns))).toBe(1);
  });
});

describe("pi identity — the session header names the conversation", () => {
  it("the header's id, and only it", () => {
    expect(nativeIdFromLine(header(), "pi")).toBe(PI_ID);
    expect(nativeIdFromLine(header({ id: "other-id" }), "pi")).toBe("other-id");
    expect(nativeIdFromLine(user("x", "2026-12-24T10:00:01.000Z"), "pi")).toBe(""); // an entry's own id never decides
    expect(nativeIdFromLine("not json", "pi")).toBe("");
    expect(nativeIdFromLine(header(), "claude-code")).toBeUndefined();
  });
  it("the cache binds a pi file to the expected conversation, and refuses another's", async () => {
    const f = join(tmp(), `${PI_ID}.jsonl`);
    writeFileSync(f, [header(), user("go", "2026-12-24T10:00:01.000Z"), assistant("2026-12-24T10:00:02.000Z", {})].join("\n") + "\n");
    expect(await new TranscriptTurnCache().read(f, "pi", { expectedId: PI_ID })).toMatchObject({ ok: true });
    expect(await new TranscriptTurnCache().read(f, "pi", { expectedId: "another" })).toEqual({ ok: false, mismatch: true });
    const p = feed([header(), user("go", "2026-12-24T10:00:01.000Z"), assistant("2026-12-24T10:00:02.000Z", {})]);
    expect(p.nativeId).toBe(PI_ID);
  });
  it("appended in uneven pieces, a pi file reads the same as it does in one go", async () => {
    const d = tmp(), f = join(d, "s.jsonl");
    const lines = [header(), user("go", "2026-12-24T10:00:01.000Z"), assistant("2026-12-24T10:00:02.000Z", {}),
      user("more", "2026-12-24T10:01:00.000Z"), assistant("2026-12-24T10:01:01.000Z", { toolCalls: [{ name: "write", args: { path: "/w/src/b.ts" } }] })];
    const text = lines.join("\n") + "\n";
    const cache = new TranscriptTurnCache();
    writeFileSync(f, "");
    let at = 0;
    for (const size of [1, 17, 120, 500, 3, 4096]) {
      const piece = text.slice(at, at + size); at += piece.length;
      appendFileSync(f, piece);
    }
    appendFileSync(f, text.slice(at));
    const r = await cache.read(f, "pi");
    expect(r.ok).toBe(true);
    if (r.ok) expect(tallyTurns(r.turns)).toEqual(tallyTurns(feed(lines).turns));
  });
});

describe("the rig read measures pi seats", () => {
  function seed() {
    const db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-1", "demo", "2026-12-24 09:59:00");
    const node = db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)");
    node.run("n-pi", "rig-1", "core.supervisor", "pi");
    node.run("n-term", "rig-1", "shell", "terminal");
    return db;
  }
  function piTranscripts(opts: { id?: string } = {}) {
    const d = tmp(), f = join(d, `${opts.id ?? PI_ID}.jsonl`);
    writeFileSync(f, [header({ id: opts.id ?? PI_ID }), user("go", "2026-12-24T10:00:01.000Z"),
      assistant("2026-12-24T10:00:02.000Z", { toolCalls: [{ name: "write", args: { path: "/w/src/app.ts" } }] }),
      assistant("2026-12-24T10:00:03.000Z", { toolCalls: [{ name: "task_send", args: { to: "peer@team" } }] })].join("\n") + "\n");
    return (nodeId: string): SeatTranscripts => nodeId === "n-pi"
      ? { sources: [{ path: f, runtime: "pi", nativeId: opts.id ?? PI_ID }], unreadable: 0 }
      : { sources: [], unreadable: 0 };
  }

  it("a pi seat is measured with a share, never rough; a terminal seat stays unmeasured", async () => {
    const out = (await readRigOverhead(seed(), "demo", new TranscriptTurnCache(), { transcriptsOf: piTranscripts(), now: () => "2026-12-24T12:00:00.000Z" }))!;
    const seat = out.seats.find((s) => s.logicalId === "core.supervisor")!;
    expect(seat).toMatchObject({ runtime: "pi", status: "measured", rough: false, reason: null });
    expect(seat.shares!.overhead).toBeGreaterThan(0);
    expect(out.seats.find((s) => s.logicalId === "shell")).toMatchObject({ status: "unknown", reason: "runtime_not_measured" });
    expect(out.coverage).toEqual({ seats: 2, measured: 1, noCalls: 0, unknown: 1 });
    expect(out.team.seatsRough).toBe(0);
    expect(out.method.limits.some((l) => l.includes("Pi seats"))).toBe(true);
  });
  it("a pi file naming another conversation is refused, never credited", async () => {
    const out = (await readRigOverhead(seed(), "demo", new TranscriptTurnCache(),
      { transcriptsOf: piTranscripts({ id: PI_ID }), now: () => "2026-12-24T12:00:00.000Z" }))!;
    expect(out.seats[0]!.status).toBe("measured");
    const swapped = join(tmp(), `${PI_ID}.jsonl`);
    writeFileSync(swapped, [header({ id: "someone-else" }), user("go", "2026-12-24T10:00:01.000Z")].join("\n") + "\n");
    const refused = (await readRigOverhead(seed(), "demo", new TranscriptTurnCache(),
      { transcriptsOf: () => ({ sources: [{ path: swapped, runtime: "pi", nativeId: PI_ID }], unreadable: 0 }), now: () => "2026-12-24T12:00:00.000Z" }))!;
    expect(refused.seats[0]).toMatchObject({ status: "unknown", reason: "transcript_unreadable", transcripts: { read: 0, unreadable: 1 } });
  });

  it("a pi seat whose calls carry no cost is measured with no share, said as no cost recorded", async () => {
    const d = tmp(), f = join(d, `${PI_ID}.jsonl`);
    writeFileSync(f, [header(), user("go", "2026-12-24T10:00:01.000Z"), assistant("2026-12-24T10:00:02.000Z", { usage: null, stopReason: "aborted" })].join("\n") + "\n");
    const out = (await readRigOverhead(seed(), "demo", new TranscriptTurnCache(),
      { transcriptsOf: () => ({ sources: [{ path: f, runtime: "pi", nativeId: PI_ID }], unreadable: 0 }), since: "2026-12-24T10:00:00Z", until: "2026-12-24T11:00:00Z" }))!;
    expect(out.seats[0]).toMatchObject({ status: "measured", reason: "no_cost_recorded", shares: null });
    expect(out.team.seatsMeasured).toBe(1);
  });

  it("a pi session row resolves through the DB the way Claude's does, its id from the file's name", () => {
    const db = seed(), d = tmp(), f = join(d, `${PI_ID}.jsonl`);
    writeFileSync(f, [header(), user("go", "2026-12-24T10:00:01.000Z")].join("\n") + "\n");
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("n-pi", "core-supervisor@demo", "running", "pi_session_file", f, "2026-12-24 10:00:00");
    const found = seatTranscripts(db, "n-pi", { since: "2026-12-24T00:00:00.000Z", until: null });
    expect(found.sources).toEqual([{ path: f, runtime: "pi", nativeId: PI_ID }]);
  });

  it("a pi session whose file is gone reads as absent, not unreadable", () => {
    const db = seed();
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("n-pi", "core-supervisor@demo", "exited", "pi_session_file", join(tmp(), "gone.jsonl"), "2026-12-24 10:00:00");
    const found = seatTranscripts(db, "n-pi", { since: "2026-12-24T00:00:00.000Z", until: null });
    expect(found.sources).toEqual([]);
    expect(found.absent).toBe(1);
  });
});

describe("pi session records — the token is the record", () => {
  it("piNativeRecord: the file, absent when gone, unknown when it isn't a file", () => {
    const d = tmp(), f = join(d, "s.jsonl");
    writeFileSync(f, header() + "\n");
    expect(piNativeRecord(f)).toBe(f);
    expect(piNativeRecord(join(d, "none.jsonl"))).toBe("absent");
    expect(piNativeRecord(d)).toBe("unknown"); // a directory is not a record
  });
  it("nativeSessionRecord and the native-sessions list read a pi row from its path", () => {
    const db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-1", "demo", "2026-12-24 09:59:00");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run("n-pi", "rig-1", "dev.a", "pi");
    const d = tmp(), f = join(d, `${PI_ID}.jsonl`);
    writeFileSync(f, header() + "\n");
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("n-pi", "dev-a@demo", "running", "pi_session_file", f, "2026-12-24 10:00:00");
    const entryId = (nativeSessionsForNode(db, "n-pi")!.sessions[0] as { id: string }).id;
    expect(nativeSessionRecord(db, "n-pi", entryId)).toEqual({ nativeId: f, runtime: "pi", record: f });
    expect(nativeSessionsForNode(db, "n-pi")!.sessions[0]).toMatchObject({ runtime: "pi", readable: true });
    rmSync(f);
    expect(nativeSessionRecord(db, "n-pi", entryId)).toEqual({ nativeId: f, runtime: "pi", record: "absent" });
    expect(nativeSessionsForNode(db, "n-pi")!.sessions[0]).toMatchObject({ readable: false });
  });
  it("a row without a token still lists, with nothing recorded", () => {
    const db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-1", "demo", "2026-12-24 09:59:00");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run("n-pi", "rig-1", "dev.a", "pi");
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("n-pi", "dev-a@demo", "running", "pi_session_file", null, "2026-12-24 10:00:00");
    expect(nativeSessionsForNode(db, "n-pi")!.sessions[0]).toMatchObject({ runtime: "pi", readable: null });
  });
});

describe("pi trigger prefixes leave Claude's rules untouched", () => {
  it("the shared classifier keeps its Claude behaviour", () => {
    expect(classifyTrigger("This session is being continued from a previous conversation.").trigger).toBe("system");
    expect(classifyTrigger("<task-notification>x</task-notification>").trigger).toBe("subagent");
    expect(classifyTrigger("[OpenRig watchdog] wake").trigger).toBe("watchdog");
    expect(classifyTrigger("# Role: a heading in a human paste").trigger).toBe("system");
  });
  it("the pi turn shapes tally like Claude's", () => {
    const turns: OverheadTurn[] = feed([header(), user("go", "2026-12-24T10:00:01.000Z"),
      assistant("2026-12-24T10:00:02.000Z", { toolCalls: [{ name: "read" }] }),
      assistant("2026-12-24T10:00:03.000Z", { toolCalls: [{ name: "write", args: { path: "/w/src/app.ts" } }] })]).turns;
    expect(tallyTurns(turns).calls).toEqual({ P: 2, C: 0, O: 0, H: 0 }); // the read call carries the write's class
  });
});
