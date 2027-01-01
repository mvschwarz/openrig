import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, truncateSync, utimesSync, statSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { claudeTranscript, codexRollout } from "./helpers/overhead-fixtures.js";
import { createClaudeTranscriptParser, createCodexRolloutParser, tallyTurns } from "../src/domain/coordination-overhead.js";
import { TranscriptTurnCache, readRigOverhead, coreTimeToIso, OverheadInputError, seatTranscripts, type SeatTranscripts } from "../src/domain/coordination-overhead-reader.js";

// The rig read: which seats are measured, which say why they aren't, and that a live (incremental) read always equals
// a fresh full read of the same bytes.

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "overhead-")); dirs.push(d); return d; };

function fullTally(lines: string[]) {
  const p = createClaudeTranscriptParser();
  for (const l of lines) p.feed(l);
  return tallyTurns(p.turns);
}

describe("TranscriptTurnCache — incremental reads equal a full read", async () => {
  it("appending in uneven pieces, a line cut mid-way included, gives the same tally as reading the whole file once", async () => {
    const d = tmp(), f = join(d, "s.jsonl"), lines = claudeTranscript(3, { turns: 40 });
    const text = lines.join("\n") + "\n";
    const cache = new TranscriptTurnCache();
    writeFileSync(f, "");
    let at = 0;
    for (const size of [1, 17, 500, 4096, 3, 20_000, 77, 1 << 20]) {
      const piece = text.slice(at, at + size); at += piece.length;
      appendFileSync(f, piece);
      expect((await cache.read(f, "claude-code")).ok).toBe(true);
    }
    appendFileSync(f, text.slice(at));
    const r = await cache.read(f, "claude-code");
    expect(r.ok).toBe(true);
    expect(r.ok).toBe(true);
    if (r.ok) expect(tallyTurns(r.turns)).toEqual(fullTally(lines));
  });

  it("a line still being written is not read until its newline arrives", async () => {
    const d = tmp(), f = join(d, "s.jsonl"), lines = claudeTranscript(4, { turns: 3 });
    const last = lines.pop()!;
    writeFileSync(f, lines.join("\n") + "\n" + last.slice(0, 10));
    const cache = new TranscriptTurnCache();
    const before = await cache.read(f, "claude-code");
    appendFileSync(f, last.slice(10) + "\n");
    const after = await cache.read(f, "claude-code");
    expect(before.ok && after.ok).toBe(true);
    expect(after.ok).toBe(true);
    if (after.ok) expect(tallyTurns(after.turns)).toEqual(fullTally([...lines, last]));
  });

  it("a file that shrank (replaced or truncated) is read again from the start", async () => {
    const d = tmp(), f = join(d, "s.jsonl");
    const cache = new TranscriptTurnCache();
    writeFileSync(f, claudeTranscript(5, { turns: 20 }).join("\n") + "\n");
    await cache.read(f, "claude-code");
    truncateSync(f, 0);
    const small = claudeTranscript(6, { turns: 2 });
    writeFileSync(f, small.join("\n") + "\n");
    const r = await cache.read(f, "claude-code");
    expect(r.ok).toBe(true);
    if (r.ok) expect(tallyTurns(r.turns)).toEqual(fullTally(small));
  });

  it("a missing file is a failed read, not an empty one", async () => {
    expect(await new TranscriptTurnCache().read(join(tmp(), "none.jsonl"), "claude-code")).toEqual({ ok: false });
  });
});

describe("readRigOverhead — per seat, team and honest unknowns", async () => {
  function seed() {
    const db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-1", "demo", "2026-12-24 09:59:00");
    const node = db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)");
    node.run("n-lead", "rig-1", "lead", "claude-code");
    node.run("n-impl", "rig-1", "impl", "codex");
    node.run("n-fresh", "rig-1", "fresh", "claude-code");
    node.run("n-gone", "rig-1", "gone", "claude-code");
    node.run("n-term", "rig-1", "shell", "terminal");
    return db;
  }

  function files() {
    const d = tmp();
    const lead = join(d, "lead.jsonl"), impl = join(d, "impl.jsonl");
    writeFileSync(lead, claudeTranscript(1, { agentName: "lead@demo" }).join("\n") + "\n");
    writeFileSync(impl, codexRollout(2).join("\n") + "\n");
    const map: Record<string, SeatTranscripts> = {
      "n-lead": { sources: [{ path: lead, runtime: "claude-code" }], unreadable: 0 },
      "n-impl": { sources: [{ path: impl, runtime: "codex" }], unreadable: 0 },
      "n-fresh": { sources: [], unreadable: 0, absent: 2 },
      "n-gone": { sources: [{ path: join(d, "deleted.jsonl"), runtime: "claude-code" }], unreadable: 0 },
    };
    return (nodeId: string) => map[nodeId] ?? { sources: [], unreadable: 0 };
  }

  it("measures Claude and Codex seats, flags Codex rough, and says why the others aren't measured", async () => {
    const out = (await readRigOverhead(seed(), "demo", new TranscriptTurnCache(), { transcriptsOf: files(), now: () => "2026-12-24T12:00:00.000Z" }))!;
    const by = Object.fromEntries(out.seats.map((s) => [s.logicalId, s]));
    expect(by.lead!.status).toBe("measured");
    expect(by.impl!.status).toBe("measured");
    expect(by.impl!.rough).toBe(true);
    expect(by.fresh).toMatchObject({ status: "unknown", reason: "no_transcript_recorded", shares: null });
    expect(by.gone).toMatchObject({ status: "unknown", reason: "transcript_unreadable", shares: null });
    expect(by.shell).toMatchObject({ status: "unknown", reason: "runtime_not_measured" });
    expect(out.coverage).toEqual({ seats: 5, measured: 2, noCalls: 0, unknown: 3 });
    expect(out.team.seatsMeasured).toBe(2);
    expect(out.team.seatsRough).toBe(1);
    // The team is the two measured seats' cost together, not an average of their shares.
    const total = by.lead!.shares!.total + by.impl!.shares!.total;
    expect(out.team.shares!.total).toBeCloseTo(total, 6);
    const c = (by.lead!.tally!.weight.cost.C + by.impl!.tally!.weight.cost.C + by.lead!.tally!.weight.cost.O + by.impl!.tally!.weight.cost.O) / total;
    expect(out.team.shares!.overhead).toBeCloseTo(c, 9);
  });

  it("a team name reads the live team, not an archived run of the same name (rig down, then rig up again)", async () => {
    const db = seed();
    db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run("2026-12-24 10:30:00", "rig-1");
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-2", "demo", "2026-12-24 10:30:00");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run("n-lead2", "rig-2", "lead", "claude-code");
    const out = (await readRigOverhead(db, "demo", new TranscriptTurnCache(), { transcriptsOf: files() }))!;
    expect(out.rig).toEqual({ id: "rig-2", name: "demo" });
    expect(out.window.since).toBe("2026-12-24T10:30:00.000Z");
    expect(out.seats.map((s) => s.nodeId)).toEqual(["n-lead2"]);
    // The archived run is still there by its id.
    expect((await readRigOverhead(db, "rig-1", new TranscriptTurnCache(), { transcriptsOf: files() }))!.rig.id).toBe("rig-1");
    // A name with only archived runs is no team.
    db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run("2026-12-24 11:00:00", "rig-2");
    expect(await readRigOverhead(db, "demo", new TranscriptTurnCache(), { transcriptsOf: files() })).toBeNull();
  });

  it("the window defaults to when the rig started; Core's own times read as UTC", async () => {
    const out = (await readRigOverhead(seed(), "rig-1", new TranscriptTurnCache(), { transcriptsOf: files() }))!;
    expect(out.window).toEqual({ since: "2026-12-24T09:59:00.000Z", until: null });
    expect(coreTimeToIso("2026-12-24 09:59:00")).toBe("2026-12-24T09:59:00Z");
  });

  it("a window after every call measures nothing: no_calls, and a team that is not measurable yet", async () => {
    const out = (await readRigOverhead(seed(), "demo", new TranscriptTurnCache(), { transcriptsOf: files(), since: "2026-12-25T00:00:00Z", now: () => "2026-12-26T00:00:00.000Z" }))!;
    expect(out.seats.find((s) => s.logicalId === "lead")!.status).toBe("no_calls");
    expect(out.team.shares).toBeNull();
  });

  it("buckets split the window and add up to the whole", async () => {
    const out = (await readRigOverhead(seed(), "demo", new TranscriptTurnCache(), {
      transcriptsOf: files(), since: "2026-12-24T10:00:00Z", until: "2026-12-24T11:00:00Z", buckets: 6 }))!;
    expect(out.series).toHaveLength(6);
    expect(out.series![0]!.from).toBe("2026-12-24T10:00:00.000Z");
    expect(out.series![5]!.until).toBe("2026-12-24T11:00:00.000Z");
    const calls = out.series!.reduce((a, b) => a + b.calls, 0);
    const teamCalls = Object.values(out.team.tally.calls).reduce((a, b) => a + b, 0);
    expect(calls).toBe(teamCalls);
    // Each measured seat has a strip aligned to the team's buckets, and the strips add up to the team's buckets.
    const lead = out.seats.find((s) => s.logicalId === "lead")!, impl = out.seats.find((s) => s.logicalId === "impl")!;
    expect(lead.series).toHaveLength(6);
    out.series!.forEach((b, i) => expect(lead.series![i]!.calls + impl.series![i]!.calls).toBe(b.calls));
    expect(out.seats.find((s) => s.logicalId === "shell")!.series).toBeNull();
  });

  it("rejects bad bounds plainly, and an unknown rig is null", async () => {
    const db = seed(), cache = new TranscriptTurnCache();
    await expect(readRigOverhead(db, "demo", cache, { since: "yesterday" })).rejects.toThrow(OverheadInputError);
    await expect(readRigOverhead(db, "demo", cache, { since: "2026-12-24T11:00:00Z", until: "2026-12-24T10:00:00Z" })).rejects.toThrow(OverheadInputError);
    await expect(readRigOverhead(db, "demo", cache, { buckets: 0 })).rejects.toThrow(OverheadInputError);
    expect(await readRigOverhead(db, "nope", cache)).toBeNull();
  });

  it("finds the live Claude session's transcript from Core's context reading when no session row names it yet", async () => {
    const db = seed(), d = tmp(), f = join(d, "live.jsonl");
    writeFileSync(f, claudeTranscript(7, { turns: 4, sessionId: "native-live" }).join("\n") + "\n");
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_token) VALUES (?, ?, ?, ?)").run("n-fresh", "fresh@demo", "running", "native-live");
    db.prepare("INSERT INTO context_usage (node_id, transcript_path, session_id, session_name) VALUES (?, ?, ?, ?)").run("n-fresh", f, "native-live", "fresh@demo");
    const out = (await readRigOverhead(db, "demo", new TranscriptTurnCache(), { since: "2026-12-24T00:00:00Z" }))!;
    expect(out.seats.find((s) => s.logicalId === "fresh")!.status).toBe("measured");
    // A sample another session wrote (a stale sidecar) is never counted for this seat.
    db.prepare("UPDATE context_usage SET session_id = ? WHERE node_id = ?").run("native-old", "n-fresh");
    const stale = (await readRigOverhead(db, "demo", new TranscriptTurnCache(), { since: "2026-12-24T00:00:00Z" }))!;
    expect(stale.seats.find((s) => s.logicalId === "fresh")!.status).not.toBe("measured");
  });

  it("a conversation the session rows already name isn't counted again from the live sample's copy at another path", async () => {
    const db = seed(), h = tmp(), d = tmp(), lines = claudeTranscript(14, { turns: 4, sessionId: "native-both", start: "2026-12-24T10:00:00Z" });
    mkdirSync(join(h, ".claude", "projects", "proj"), { recursive: true });
    writeFileSync(join(h, ".claude", "projects", "proj", "native-both.jsonl"), lines.join("\n") + "\n");
    writeFileSync(join(d, "copy.jsonl"), lines.join("\n") + "\n");
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("n-fresh", "fresh@demo", "running", "claude_id", "native-both", "2026-12-24 10:00:00");
    db.prepare("INSERT INTO context_usage (node_id, transcript_path, session_id, session_name) VALUES (?, ?, ?, ?)").run("n-fresh", join(d, "copy.jsonl"), "native-both", "fresh@demo");
    const read = async () => (await readRigOverhead(db, "demo", new TranscriptTurnCache(), { since: "2026-12-24T00:00:00Z", env: {}, homedir: h }))!
      .seats.find((s) => s.logicalId === "fresh")!;
    const once = createClaudeTranscriptParser();
    for (const line of lines) once.feed(line);
    const seat = await read();
    expect(seat).toMatchObject({ status: "measured", transcripts: { read: 1, unreadable: 0 } });
    expect(Object.values(seat.tally!.calls).reduce((a, b) => a + b, 0)).toBe(Object.values(tallyTurns(once.turns).calls).reduce((a, b) => a + b, 0));
    // The session rows' copy names another conversation: the live sample's copy of this one is still read, and nothing is unreadable.
    writeFileSync(join(h, ".claude", "projects", "proj", "native-both.jsonl"), claudeTranscript(17, { turns: 2, sessionId: "someone-else" }).join("\n") + "\n");
    expect(await read()).toMatchObject({ status: "measured", transcripts: { read: 1, unreadable: 0 } });
    // Neither copy reads: the conversation is unreadable once.
    writeFileSync(join(d, "copy.jsonl"), claudeTranscript(18, { turns: 2, sessionId: "someone-else" }).join("\n") + "\n");
    expect(await read()).toMatchObject({ status: "unknown", reason: "transcript_unreadable", transcripts: { read: 0, unreadable: 1 } });
  });
});

// A big or many-file rig must never stall the daemon or re-read everything on each poll, and a
// Codex record is found in its dated folder whatever the size of the Codex home.
describe("the read stays cheap on a big rig", () => {
  /** An opener that counts the bytes read, so a test can see what a read actually did. */
  function counting() {
    const c = { bytes: 0 };
    const open = async (p: string) => {
      const fh = await fsp.open(p, "r");
      const read = fh.read.bind(fh) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
      (fh as unknown as { read: unknown }).read = async (...a: unknown[]) => { const r = await read(...a); c.bytes += r.bytesRead; return r; };
      return fh;
    };
    return { c, open };
  }
  function rig(seats: number) {
    const db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-1", "big", "2026-12-24 09:59:00");
    const d = tmp(), map: Record<string, SeatTranscripts> = {};
    for (let i = 0; i < seats; i++) {
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run(`n${i}`, "rig-1", `pod.s${i}`, "claude-code");
      const f = join(d, `s${i}.jsonl`);
      writeFileSync(f, claudeTranscript(100 + i, { turns: 10 }).join("\n") + "\n");
      map[`n${i}`] = { sources: [{ path: f, runtime: "claude-code" }], unreadable: 0 };
    }
    return { db, d, transcriptsOf: (id: string) => map[id] ?? { sources: [], unreadable: 0 } };
  }

  it("with more transcripts than the cache holds, a second read with nothing appended reads 0 bytes", async () => {
    const { db, transcriptsOf } = rig(5), { c, open } = counting();
    const cache = new TranscriptTurnCache(4, open);
    await readRigOverhead(db, "big", cache, { transcriptsOf });
    expect(c.bytes).toBeGreaterThan(0);
    expect(cache.size).toBe(5);
    c.bytes = 0;
    const again = (await readRigOverhead(db, "big", cache, { transcriptsOf }))!;
    expect(c.bytes).toBe(0);
    expect(again.coverage.measured).toBe(5);
  });

  it("a transcript last written before the window isn't parsed at all, and its seat has no calls in it", async () => {
    const { db, d, transcriptsOf } = rig(1), { c, open } = counting();
    utimesSync(join(d, "s0.jsonl"), new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    const out = (await readRigOverhead(db, "big", new TranscriptTurnCache(256, open), { transcriptsOf, since: "2026-06-01T00:00:00Z" }))!;
    expect(c.bytes).toBe(0);
    expect(out.seats[0]).toMatchObject({ status: "no_calls", transcripts: { read: 1, unreadable: 0 } });
  });

  it("an old transcript checked against its recorded conversation reads only its start, never the whole file", async () => {
    const f = join(tmp(), "old-big.jsonl"), { c, open } = counting();
    writeFileSync(f, claudeTranscript(13, { turns: 2000 }).join("\n") + "\n");
    expect(statSync(f).size).toBeGreaterThan(256 * 1024);
    utimesSync(f, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    const cache = new TranscriptTurnCache(256, open);
    expect(await cache.read(f, "claude-code", { notBefore: Date.parse("2026-06-01T00:00:00Z"), expectedId: "session-13" })).toEqual({ ok: true, turns: [] });
    expect(c.bytes).toBeLessThanOrEqual(64 * 1024);
    expect(cache.size).toBe(0);
  });

  it("a long first read lets the daemon do other work between chunks", async () => {
    const d = tmp(), f = join(d, "long.jsonl"), lines = claudeTranscript(9, { turns: 40 });
    let text = "";
    while (text.length < 6 * (1 << 20)) text += lines.join("\n") + "\n";
    writeFileSync(f, text);
    let ticks = 0, done = false;
    const tick = () => { if (!done) { ticks += 1; setImmediate(tick); } };
    setImmediate(tick);
    const r = await new TranscriptTurnCache().read(f, "claude-code");
    done = true;
    expect(r.ok).toBe(true);
    expect(statSync(f).size).toBeGreaterThan(5 * (1 << 20));
    expect(ticks).toBeGreaterThanOrEqual(5); // at least one turn of the event loop per chunk
  });

  it("two reads of the same file at once read its bytes once and agree", async () => {
    const d = tmp(), f = join(d, "s.jsonl"), { c, open } = counting();
    writeFileSync(f, claudeTranscript(11, { turns: 30 }).join("\n") + "\n");
    const cache = new TranscriptTurnCache(256, open);
    const [a, b] = await Promise.all([cache.read(f, "claude-code"), cache.read(f, "claude-code")]);
    expect(c.bytes).toBe(statSync(f).size);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(tallyTurns(a.turns)).toEqual(tallyTurns(b.turns));
  });

  it("a since in the future with no until is refused, not read as inverted buckets", async () => {
    const { db, transcriptsOf } = rig(1);
    await expect(readRigOverhead(db, "big", new TranscriptTurnCache(), { transcriptsOf, since: "2026-12-25T00:00:00Z", now: () => "2026-12-24T12:00:00.000Z" }))
      .rejects.toThrow(OverheadInputError);
  });
});

describe("a Codex seat's rollout is found in its dated folder, whatever the size of the Codex home", () => {
  it("finds it past the 50,000-entry walk budget", () => {
    const db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-1", "cx", "2026-12-24 09:59:00");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run("n-cx", "rig-1", "dev.cx", "codex");
    const id = "0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000";
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("n-cx", "dev-cx@cx", "running", "codex_id", id, "2026-12-24 10:00:00");
    const home = tmp(), old = join(home, "sessions", "2025", "06", "01"), today = join(home, "sessions", "2026", "12", "24");
    mkdirSync(old, { recursive: true }); mkdirSync(today, { recursive: true });
    for (let i = 0; i < 50_500; i++) writeFileSync(join(old, `rollout-2025-06-01T00-00-00-${i}.jsonl`), "");
    writeFileSync(join(today, `rollout-2026-12-24T10-00-00-${id}.jsonl`), codexRollout(3, { id }).join("\n") + "\n");
    const found = seatTranscripts(db, "n-cx", { since: "2026-12-24T00:00:00.000Z", until: null }, { env: { CODEX_HOME: home }, homedir: home });
    expect(found.unreadable).toBe(0);
    expect(found.sources).toEqual([{ path: join(today, `rollout-2026-12-24T10-00-00-${id}.jsonl`), runtime: "codex", nativeId: id }]);
  }, 60_000);
});

describe("window bounds are instants, and buckets stay inside the window", () => {
  const turn = (ts: string[]) => ({ ts: ts[0]!, trigger: "human" as const, fyi: false,
    calls: ts.map((t) => ({ ts: t, tokens: { input: 10, cacheWrite: 0, cacheRead: 0, output: 1, cacheWrite1h: 0 }, kinds: { prod: 1 } })) });

  it("a call at second precision is compared with a millisecond bound as a time, not as text", () => {
    // As text, "…:00Z" sorts after "…:00.500Z" ('Z' after '.'), which would drop a call that is inside the window.
    const t = tallyTurns([turn(["2026-12-24T12:00:00Z"])] as never, { since: "2026-12-24T11:00:00.000Z", until: "2026-12-24T12:00:00.500Z" });
    expect(t.calls.P + t.calls.C + t.calls.O + t.calls.H).toBe(1);
    expect(t.firstCallAt).toBe("2026-12-24T12:00:00Z");
  });

  it("with a window, a call without a readable time stays outside it", () => {
    const t = tallyTurns([turn(["", "not a time"])] as never, { since: "2026-12-24T11:00:00.000Z" });
    expect(t.calls.P + t.calls.C + t.calls.O + t.calls.H).toBe(0);
  });

  it("totals stop at the moment of the read when no until is given, as the buckets do", async () => {
    const db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-1", "demo", "2026-12-24 09:59:00");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run("n-a", "rig-1", "a", "claude-code");
    const f = join(tmp(), "a.jsonl");
    writeFileSync(f, claudeTranscript(3, { turns: 40, start: "2026-12-24T10:00:00Z" }).join("\n") + "\n");
    const opts = { now: () => "2026-12-24T10:30:00.000Z", buckets: 4, transcriptsOf: () => ({ sources: [{ path: f, runtime: "claude-code" as const }], unreadable: 0 }) };
    const r = (await readRigOverhead(db, "demo", new TranscriptTurnCache(), opts))!;
    const seat = r.seats[0]!;
    const total = callsTotal(seat.tally!);
    expect(total).toBe(seat.series!.reduce((a, b) => a + b.calls, 0));
    expect(Date.parse(seat.tally!.lastCallAt!)).toBeLessThan(Date.parse("2026-12-24T10:30:00.000Z"));
  });

  it("on a tiny window, every bucket ends at or before the window's end", async () => {
    const db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-1", "demo", "2026-12-24 09:59:00");
    const r = (await readRigOverhead(db, "demo", new TranscriptTurnCache(), { since: "2026-12-24T10:00:00.000Z", until: "2026-12-24T10:00:00.002Z", buckets: 96 }))!;
    expect(r.series!).toHaveLength(96);
    for (const b of r.series!) expect(Date.parse(b.until)).toBeLessThanOrEqual(Date.parse("2026-12-24T10:00:00.002Z"));
  });
});
const callsTotal = (t: { calls: Record<string, number> }) => Object.values(t.calls).reduce((a, b) => a + b, 0);

// A seat is credited only with its own conversation: the record must name the conversation Core recorded for it, by the raw
// native-record reader's rule (native-record-identity.ts), on the live fallback and on the historical path alike.
describe("a seat is credited only with its own conversation", () => {
  function oneSeat(runtime: "claude-code" | "codex" = "claude-code") {
    const db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-1", "demo", "2026-12-24 09:59:00");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run("n-a", "rig-1", "dev.a", runtime);
    return db;
  }

  it("the live fallback binds the opened file to the sample's conversation: another conversation's transcript isn't credited", async () => {
    const db = oneSeat(), f = join(tmp(), "other.jsonl");
    writeFileSync(f, claudeTranscript(8, { turns: 4, sessionId: "someone-else" }).join("\n") + "\n");
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_token) VALUES (?, ?, ?, ?)").run("n-a", "dev-a@demo", "running", "native-live");
    db.prepare("INSERT INTO context_usage (node_id, transcript_path, session_id, session_name) VALUES (?, ?, ?, ?)").run("n-a", f, "native-live", "dev-a@demo");
    const found = seatTranscripts(db, "n-a", { since: "2026-12-24T00:00:00.000Z", until: null });
    expect(found.sources).toEqual([{ path: f, runtime: "claude-code", nativeId: "native-live" }]);
    const out = (await readRigOverhead(db, "demo", new TranscriptTurnCache(), { since: "2026-12-24T00:00:00Z" }))!;
    const seat = out.seats[0]!;
    expect([seat.status, seat.reason]).toEqual(["unknown", "transcript_unreadable"]);
    expect(out.team.tally.calls.P + out.team.tally.calls.C + out.team.tally.calls.O + out.team.tally.calls.H).toBe(0);
  });

  it("the historical path keeps the recorded native id: a file at the expected path that names another conversation is refused", async () => {
    const d = tmp(), mine = join(d, "mine.jsonl"), swapped = join(d, "swapped.jsonl");
    writeFileSync(mine, claudeTranscript(9, { turns: 3, sessionId: "recorded-id" }).join("\n") + "\n");
    writeFileSync(swapped, claudeTranscript(9, { turns: 3, sessionId: "another-id" }).join("\n") + "\n");
    const read = (path: string) => readRigOverhead(oneSeat(), "demo", new TranscriptTurnCache(), {
      since: "2026-12-24T00:00:00Z", transcriptsOf: () => ({ sources: [{ path, runtime: "claude-code", nativeId: "recorded-id" }], unreadable: 0 }) });
    expect((await read(mine))!.seats[0]!.status).toBe("measured");
    expect((await read(swapped))!.seats[0]!.reason).toBe("transcript_unreadable");
  });

  it("Codex: the rollout's session metadata is kept, and a rollout naming another conversation is refused", async () => {
    const d = tmp(), f = join(d, "rollout.jsonl");
    writeFileSync(f, codexRollout(4, { id: "thread-b" }).join("\n") + "\n");
    const cache = new TranscriptTurnCache();
    expect(await cache.read(f, "codex", { expectedId: "thread-a" })).toEqual({ ok: false, mismatch: true });
    const ok = await new TranscriptTurnCache().read(f, "codex", { expectedId: "thread-b" });
    expect(ok.ok).toBe(true);
    const p = createCodexRolloutParser();
    for (const line of codexRollout(4, { id: "thread-b" })) p.feed(line);
    expect(p.nativeId).toBe("thread-b");
  });

  it("a transcript last written before the window still has its identity checked: the answer doesn't depend on what was read before", async () => {
    const d = tmp(), f = join(d, "old.jsonl");
    writeFileSync(f, claudeTranscript(12, { turns: 2, sessionId: "another-id" }).join("\n") + "\n");
    utimesSync(f, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    const notBefore = Date.parse("2026-06-01T00:00:00Z");
    // Cold: never read before.
    expect(await new TranscriptTurnCache().read(f, "claude-code", { notBefore, expectedId: "recorded-id" })).toEqual({ ok: false, mismatch: true });
    // Warm: read once without the window, then again with it.
    const warm = new TranscriptTurnCache();
    await warm.read(f, "claude-code");
    expect(await warm.read(f, "claude-code", { notBefore, expectedId: "recorded-id" })).toEqual({ ok: false, mismatch: true });
    // Its own old transcript still answers with nothing in the window.
    expect(await new TranscriptTurnCache().read(f, "claude-code", { notBefore, expectedId: "another-id" })).toEqual({ ok: true, turns: [] });
  });

  it("a file cut short while it's being read isn't counted as read in full", async () => {
    const f = join(tmp(), "shrinks.jsonl");
    writeFileSync(f, claudeTranscript(15, { turns: 40, sessionId: "s-15" }).join("\n") + "\n");
    // The size is taken first; the file is then cut before its bytes are read.
    const open = async (p: string) => { const fh = await fsp.open(p, "r"); const stat = fh.stat.bind(fh);
      (fh as unknown as { stat: unknown }).stat = async () => { const st = await stat(); truncateSync(p, 100); return st; }; return fh; };
    expect((await new TranscriptTurnCache(256, open).read(f, "claude-code", { expectedId: "s-15" })).ok).toBe(false);
  });

  it("a file cut short mid-read and refilled past where the read stopped is read again from its start, not from the old place", async () => {
    const f = join(tmp(), "refilled.jsonl");
    writeFileSync(f, claudeTranscript(19, { turns: 40, sessionId: "s-19" }).join("\n") + "\n");
    let cut = true;
    const open = async (p: string) => { const fh = await fsp.open(p, "r"); const stat = fh.stat.bind(fh);
      (fh as unknown as { stat: unknown }).stat = async () => { const st = await stat(); if (cut) { cut = false; truncateSync(p, 2000); } return st; }; return fh; };
    const cache = new TranscriptTurnCache(256, open);
    expect((await cache.read(f, "claude-code", { expectedId: "s-19" })).ok).toBe(false);
    // Rewritten in place (same inode) with other calls, longer than where the cut read stopped.
    const fresh = claudeTranscript(20, { turns: 40, sessionId: "s-19" });
    writeFileSync(f, fresh.join("\n") + "\n");
    const again = await cache.read(f, "claude-code", { expectedId: "s-19" });
    expect(again.ok).toBe(true);
    expect(tallyTurns(again.ok ? again.turns : [])).toEqual(fullTally(fresh));
  });

  it("an old transcript's identity is read once, not again on every read while it's unchanged", async () => {
    const f = join(tmp(), "old-once.jsonl");
    writeFileSync(f, claudeTranscript(16, { turns: 2 }).join("\n") + "\n");
    utimesSync(f, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    let bytes = 0;
    const open = async (p: string) => { const fh = await fsp.open(p, "r"); const read = fh.read.bind(fh) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
      (fh as unknown as { read: unknown }).read = async (...a: unknown[]) => { const r = await read(...a); bytes += r.bytesRead; return r; }; return fh; };
    const cache = new TranscriptTurnCache(256, open), opts = { notBefore: Date.parse("2026-06-01T00:00:00Z"), expectedId: "session-16" };
    expect(await cache.read(f, "claude-code", opts)).toEqual({ ok: true, turns: [] });
    const first = bytes;
    expect(first).toBeGreaterThan(0);
    expect(await cache.read(f, "claude-code", opts)).toEqual({ ok: true, turns: [] });
    expect(bytes).toBe(first);
    expect(await cache.read(f, "claude-code", { ...opts, expectedId: "another" })).toEqual({ ok: false, mismatch: true });
    // Rewritten as another conversation (a new size and time, the same inode): its identity is read again.
    writeFileSync(f, claudeTranscript(21, { turns: 3, sessionId: "another" }).join("\n") + "\n");
    utimesSync(f, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
    expect(await cache.read(f, "claude-code", { ...opts, expectedId: "another" })).toEqual({ ok: true, turns: [] });
    expect(await cache.read(f, "claude-code", opts)).toEqual({ ok: false, mismatch: true });
  });

  it("Codex: a rollout whose first line is empty identifies nothing, as the raw-record route reads it", async () => {
    const f = join(tmp(), "rollout.jsonl");
    writeFileSync(f, "\n" + codexRollout(4, { id: "thread-b" }).join("\n") + "\n");
    expect(await new TranscriptTurnCache().read(f, "codex", { expectedId: "thread-b" })).toEqual({ ok: false, mismatch: true });
  });

  it("a record with calls that names no conversation is refused, never guessed", async () => {
    const f = join(tmp(), "anon.jsonl");
    writeFileSync(f, claudeTranscript(10, { turns: 2 }).map((l) => JSON.stringify({ ...JSON.parse(l), sessionId: undefined })).join("\n") + "\n");
    expect(await new TranscriptTurnCache().read(f, "claude-code", { expectedId: "x" })).toEqual({ ok: false, mismatch: true });
  });
});

describe("one inclusion rule for the team's totals and its buckets", () => {
  it("a seat whose counted calls carry no cost is in the team's call total and its buckets alike, said as no cost recorded", async () => {
    const db = createAllMigrationsTestDb();
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-1", "demo", "2026-12-24 09:59:00");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run("n-a", "rig-1", "dev.a", "claude-code");
    const f = join(tmp(), "nousage.jsonl");
    // Assistant records without usage: counted as calls, weighing nothing.
    writeFileSync(f, claudeTranscript(11, { turns: 3, start: "2026-12-24T10:00:00Z" }).map((l) => { const e = JSON.parse(l);
      if (e.type === "assistant") delete e.message.usage; return JSON.stringify(e); }).join("\n") + "\n");
    const out = (await readRigOverhead(db, "demo", new TranscriptTurnCache(), { since: "2026-12-24T10:00:00Z", until: "2026-12-24T11:00:00Z", buckets: 4,
      transcriptsOf: () => ({ sources: [{ path: f, runtime: "claude-code" }], unreadable: 0 }) }))!;
    const seat = out.seats[0]!;
    const teamCalls = Object.values(out.team.tally.calls).reduce((a, b) => a + b, 0);
    expect(teamCalls).toBeGreaterThan(0);
    expect(teamCalls).toBe(out.series!.reduce((a, b) => a + b.calls, 0));
    expect([seat.status, seat.reason, seat.shares]).toEqual(["measured", "no_cost_recorded", null]);
    expect(out.team.seatsMeasured).toBe(1);
  });
});
