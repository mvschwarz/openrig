import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { claudeTranscript, codexRollout } from "./helpers/overhead-fixtures.js";
import { createClaudeTranscriptParser, tallyTurns } from "../src/domain/coordination-overhead.js";
import { TranscriptTurnCache, readRigOverhead, coreTimeToIso, OverheadInputError, type SeatTranscripts } from "../src/domain/coordination-overhead-reader.js";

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

describe("TranscriptTurnCache — incremental reads equal a full read", () => {
  it("appending in uneven pieces, a line cut mid-way included, gives the same tally as reading the whole file once", () => {
    const d = tmp(), f = join(d, "s.jsonl"), lines = claudeTranscript(3, { turns: 40 });
    const text = lines.join("\n") + "\n";
    const cache = new TranscriptTurnCache();
    writeFileSync(f, "");
    let at = 0;
    for (const size of [1, 17, 500, 4096, 3, 20_000, 77, 1 << 20]) {
      const piece = text.slice(at, at + size); at += piece.length;
      appendFileSync(f, piece);
      expect(cache.read(f, "claude-code").ok).toBe(true);
    }
    appendFileSync(f, text.slice(at));
    const r = cache.read(f, "claude-code");
    expect(r.ok).toBe(true);
    if (r.ok) expect(tallyTurns(r.turns)).toEqual(fullTally(lines));
  });

  it("a line still being written is not read until its newline arrives", () => {
    const d = tmp(), f = join(d, "s.jsonl"), lines = claudeTranscript(4, { turns: 3 });
    const last = lines.pop()!;
    writeFileSync(f, lines.join("\n") + "\n" + last.slice(0, 10));
    const cache = new TranscriptTurnCache();
    const before = cache.read(f, "claude-code");
    appendFileSync(f, last.slice(10) + "\n");
    const after = cache.read(f, "claude-code");
    expect(before.ok && after.ok).toBe(true);
    if (after.ok) expect(tallyTurns(after.turns)).toEqual(fullTally([...lines, last]));
  });

  it("a file that shrank (replaced or truncated) is read again from the start", () => {
    const d = tmp(), f = join(d, "s.jsonl");
    const cache = new TranscriptTurnCache();
    writeFileSync(f, claudeTranscript(5, { turns: 20 }).join("\n") + "\n");
    cache.read(f, "claude-code");
    truncateSync(f, 0);
    const small = claudeTranscript(6, { turns: 2 });
    writeFileSync(f, small.join("\n") + "\n");
    const r = cache.read(f, "claude-code");
    if (r.ok) expect(tallyTurns(r.turns)).toEqual(fullTally(small));
  });

  it("a missing file is a failed read, not an empty one", () => {
    expect(new TranscriptTurnCache().read(join(tmp(), "none.jsonl"), "claude-code")).toEqual({ ok: false });
  });
});

describe("readRigOverhead — per seat, team and honest unknowns", () => {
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

  it("measures Claude and Codex seats, flags Codex rough, and says why the others aren't measured", () => {
    const out = readRigOverhead(seed(), "demo", new TranscriptTurnCache(), { transcriptsOf: files(), now: () => "2026-12-24T12:00:00.000Z" })!;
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

  it("a team name reads the live team, not an archived run of the same name (rig down, then rig up again)", () => {
    const db = seed();
    db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run("2026-12-24 10:30:00", "rig-1");
    db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("rig-2", "demo", "2026-12-24 10:30:00");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run("n-lead2", "rig-2", "lead", "claude-code");
    const out = readRigOverhead(db, "demo", new TranscriptTurnCache(), { transcriptsOf: files() })!;
    expect(out.rig).toEqual({ id: "rig-2", name: "demo" });
    expect(out.window.since).toBe("2026-12-24T10:30:00.000Z");
    expect(out.seats.map((s) => s.nodeId)).toEqual(["n-lead2"]);
    // The archived run is still there by its id.
    expect(readRigOverhead(db, "rig-1", new TranscriptTurnCache(), { transcriptsOf: files() })!.rig.id).toBe("rig-1");
    // A name with only archived runs is no team.
    db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run("2026-12-24 11:00:00", "rig-2");
    expect(readRigOverhead(db, "demo", new TranscriptTurnCache(), { transcriptsOf: files() })).toBeNull();
  });

  it("the window defaults to when the rig started; Core's own times read as UTC", () => {
    const out = readRigOverhead(seed(), "rig-1", new TranscriptTurnCache(), { transcriptsOf: files() })!;
    expect(out.window).toEqual({ since: "2026-12-24T09:59:00.000Z", until: null });
    expect(coreTimeToIso("2026-12-24 09:59:00")).toBe("2026-12-24T09:59:00Z");
  });

  it("a window after every call measures nothing: no_calls, and a team that is not measurable yet", () => {
    const out = readRigOverhead(seed(), "demo", new TranscriptTurnCache(), { transcriptsOf: files(), since: "2026-12-25T00:00:00Z" })!;
    expect(out.seats.find((s) => s.logicalId === "lead")!.status).toBe("no_calls");
    expect(out.team.shares).toBeNull();
  });

  it("buckets split the window and add up to the whole", () => {
    const out = readRigOverhead(seed(), "demo", new TranscriptTurnCache(), {
      transcriptsOf: files(), since: "2026-12-24T10:00:00Z", until: "2026-12-24T11:00:00Z", buckets: 6 })!;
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

  it("rejects bad bounds plainly, and an unknown rig is null", () => {
    const db = seed(), cache = new TranscriptTurnCache();
    expect(() => readRigOverhead(db, "demo", cache, { since: "yesterday" })).toThrow(OverheadInputError);
    expect(() => readRigOverhead(db, "demo", cache, { since: "2026-12-24T11:00:00Z", until: "2026-12-24T10:00:00Z" })).toThrow(OverheadInputError);
    expect(() => readRigOverhead(db, "demo", cache, { buckets: 0 })).toThrow(OverheadInputError);
    expect(readRigOverhead(db, "nope", cache)).toBeNull();
  });

  it("finds the live Claude session's transcript from Core's context reading when no session row names it yet", () => {
    const db = seed(), d = tmp(), f = join(d, "live.jsonl");
    writeFileSync(f, claudeTranscript(7, { turns: 4 }).join("\n") + "\n");
    db.prepare("INSERT INTO context_usage (node_id, transcript_path) VALUES (?, ?)").run("n-fresh", f);
    const out = readRigOverhead(db, "demo", new TranscriptTurnCache(), { since: "2026-12-24T00:00:00Z" })!;
    expect(out.seats.find((s) => s.logicalId === "fresh")!.status).toBe("measured");
  });
});
