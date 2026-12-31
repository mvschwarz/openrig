import { claimRestorePacket } from "../src/domain/compaction-packet-retention.js";
// #4249: opt-in, per-session count limit for the restore packets the PreCompact hook made, built on claims.
//
// Every case proves what a reader can still do after a prune (the packet it holds is still there, the other session's latest
// packet is still there), never only a count of deletions. The module under test is the one the bridge, the finisher and the
// daemon route all load, so these cases run the real code over a real folder under a temporary OPENRIG_HOME.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import nodeFs from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE = resolve(HERE, "..", "assets", "plugins", "openrig-core", "hooks", "scripts", "packet-retention.cjs");
const retention = createRequire(import.meta.url)(MODULE) as {
  claimPacket(input: ClaimInput): ClaimResult;
  releaseClaim(input: ReleaseInput): { ok: boolean; reason?: string };
  recordKeep(input: { home: string; session: string; jobId: string; now?: string; untilByte?: number | null }): { ok: boolean; reason?: string };
  preview(input: { home: string; limit?: number | null }): Preview;
  apply(input: { home: string; limit?: number | null }): Applied;
  claimForMarker(input: { home: string; marker: { jobId?: string; outputDir?: string }; attemptId: string | null; occupant: string; reader: string }): (ClaimResult & { session?: string; jobId?: string }) | null;
  claimLatest(input: { home: string; session: string; attemptId: string | null; occupant: string; reader: string }): (ClaimResult & { session?: string; jobId?: string }) | { ok: false; reason: string };
  releaseCommand(claim: { session: string; jobId: string; claimId: string; attemptId: string | null; occupant: string }): string;
  lookupPacket(input: { home: string; session: string; jobId: string; attemptId?: string | null; occupant: string; reader?: string }):
    | { ok: true; claimId: string; outputDir: string; release: string } | { ok: false; reason: string; rebuild: { available: boolean; reason?: string; transcriptPath?: string } };
  _removeForTests: {
    scan(home: string, session?: string | null): Record<string, Array<{ session: string; jobId: string; outputDir: string | null }>>;
    realRootsOf(packets: unknown): Set<string>;
    removeOne(home: string, packet: { session: string; jobId: string; outputDir: string | null }, roots: Set<string>, n?: number): { removed?: boolean; skipped?: string };
  };
};

interface ClaimInput { home: string; session: string; jobId: string; attemptId: string | null; occupant: string; reader: string; now?: string }
type ClaimResult = { ok: true; claimId: string; reused: boolean; outputDir: string } | { ok: false; reason: string };
interface ReleaseInput { home: string; session: string; jobId: string; claimId: string; attemptId: string | null; occupant: string }
interface Kept { jobId: string; reason: string }
interface Preview {
  enabled: boolean;
  limit: number | null;
  roots: string[];
  eligibleCount: number;
  eligibleBytes: number;
  bytesPartial: boolean;
  bytesKind: string;
  sessions: Record<string, { eligible: Array<{ jobId: string; bytes: number; partial?: boolean }>; kept: Kept[]; overLimit: boolean }>;
  notCovered: Array<{ path: string; reason: string }>;
}
interface Applied { removed: Array<{ session: string; jobId: string }>; skipped: Array<{ session: string; jobId: string; reason: string }>; overLimit: string[] }

let home: string;
let stamp = 0;

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "retention-")); stamp = 0; });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const jobsDir = () => join(home, "compaction", "packet-jobs");
const rootDir = () => join(home, "run", "compaction-restore");

// A lock-test child that waits for a go file is ended with its test, however the test ended: a failed assertion must not leave it running.
const lockChildren: Array<{ kill(signal?: NodeJS.Signals): boolean; exitCode: number | null }> = [];
afterEach(() => { for (const child of lockChildren.splice(0)) if (child.exitCode === null) child.kill("SIGKILL"); });

/** One finished, published packet build for a session, as the finisher leaves it: a result file and a packet folder of five files. */
function publishPacket(session: string, opts: { ok?: boolean; published?: boolean; keep?: boolean; summary?: boolean; summarySession?: string; transcriptPath?: string; transcript?: { sessionId?: string; plain?: boolean; padTo?: number; snakeCase?: boolean }; noSessionId?: boolean; coverage?: { fromByte: number; bytes: number }; without?: string[]; jobId?: string; markerLacksSessionId?: boolean } = {}, packetRoot = rootDir()): { jobId: string; dir: string } {
  stamp += 1;
  const jobId = opts.jobId ?? `job-${session}-${stamp}`;
  const dir = join(packetRoot, `${session}-${String(stamp).padStart(4, "0")}`);
  mkdirSync(dir, { recursive: true });
  // The files the writer publishes before its completion file (restore-from-jsonl.mjs, writeOutputs).
  for (const f of ["transcript.txt", "transcript-narrative.txt", "touched-files.md", "restore-instructions.md"]) if (!opts.without?.includes(f)) writeFileSync(join(dir, f), `${f} of ${jobId}\n`.repeat(20));
  // The writer's completion file, written last: without it, or with another session's id in it, a folder is not a packet (#4349).
  if (opts.summary !== false) writeFileSync(join(dir, "restore-summary.json"), `${JSON.stringify({ sessionId: opts.noSessionId ? null : opts.summarySession ?? `sid-${jobId}`, records: 3, ...(opts.coverage ? { coverage: opts.coverage } : {}) })}\n`);
  mkdirSync(jobsDir(), { recursive: true });
  // A transcript the way Claude writes one: a JSON object per line, each naming its session.
  let transcriptPath = opts.transcriptPath ?? null;
  // The byte limit the writer is given (--until-byte): the coverage's end for a tail build, the transcript's size otherwise.
  let untilByte: number | null = opts.coverage ? opts.coverage.fromByte + opts.coverage.bytes : null;
  if (opts.transcript) {
    transcriptPath = join(home, `${jobId}.jsonl`);
    const sid = opts.transcript.sessionId ?? `sid-${jobId}`;
    const line = (i: number) => JSON.stringify(opts.transcript?.plain ? { type: "user", n: i } : { [opts.transcript?.snakeCase ? "session_id" : "sessionId"]: sid, type: "user", message: { role: "user", content: `turn ${i}` } });
    let text = Array.from({ length: 20 }, (_, i) => line(i)).join("\n") + "\n";
    if (opts.transcript.padTo) text += `${JSON.stringify({ sessionId: sid, pad: "x".repeat(Math.max(0, opts.transcript.padTo - text.length - 40)) })}\n`;
    writeFileSync(transcriptPath, text);
    if (untilByte === null) untilByte = Buffer.byteLength(text);
  }
  const result = opts.ok === false
    ? { jobId, ok: false, reason: "build failed", endedAt: `2026-12-02T10:00:0${stamp}Z` }
    : { jobId, ok: true, outputDir: dir, published: opts.published !== false, endedAt: `2026-12-02T10:00:0${stamp}Z`, marker: { sessionId: opts.noSessionId || opts.markerLacksSessionId ? null : `sid-${jobId}`, transcriptPath } };
  writeFileSync(join(jobsDir(), `${session}.${jobId}.result.json`), `${JSON.stringify(result)}\n`);
  if (opts.ok !== false && opts.published !== false && opts.keep !== false && opts.summary !== false && opts.summarySession === undefined && !opts.without?.length) expect(retention.recordKeep({ home, session, jobId, now: `2026-12-02T10:00:0${stamp}Z`, untilByte }).ok).toBe(true);
  return { jobId, dir };
}

const claim = (session: string, jobId: string, extra: Partial<ClaimInput> = {}): ClaimResult =>
  retention.claimPacket({ home, session, jobId, attemptId: "attempt-1", occupant: `${session}#gen1`, reader: "bridge", ...extra });
const keptReasons = (p: Preview, session: string, jobId: string) => p.sessions[session]?.kept.filter((k) => k.jobId === jobId).map((k) => k.reason) ?? [];

describe("retention is opt-in and shows its work before it changes anything", () => {
  it("claims, releases and limits project-local packets for two seats without removing another seat's held or latest packet", () => {
    const local = join(home, "launch", ".openrig", "compaction", "packets");
    const a = publishPacket("s1", {}, local);
    const b = publishPacket("s2", {}, local);
    publishPacket("s1", {}, local);
    const latest = publishPacket("s2", {}, local);
    const hold = claim("s1", a.jobId);
    if (!hold.ok) throw new Error(hold.reason);
    expect(hold.outputDir).toBe(a.dir);
    expect(retention.preview({ home, limit: 1 }).roots).toEqual([local]);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([{ session: "s2", jobId: b.jobId }]);
    expect(readFileSync(join(a.dir, "restore-instructions.md"), "utf8")).toContain(a.jobId);
    expect(readFileSync(join(latest.dir, "restore-instructions.md"), "utf8")).toContain(latest.jobId);
    expect(retention.releaseClaim({ home, session: "s1", jobId: a.jobId, claimId: hold.claimId, attemptId: "attempt-1", occupant: "s1#gen1" }).ok).toBe(true);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([{ session: "s1", jobId: a.jobId }]);
    expect(existsSync(a.dir)).toBe(false);
    expect(existsSync(latest.dir)).toBe(true);
  });
  it("with no limit set, preview says it is off and apply removes nothing", () => {
    const a = publishPacket("s1"); publishPacket("s1"); publishPacket("s1");
    expect(retention.preview({ home }).enabled).toBe(false);
    expect(retention.apply({ home }).removed).toEqual([]);
    expect(existsSync(a.dir)).toBe(true);
  });

  it("preview groups by session, names the roots it covered and says why each kept packet is kept, and removes nothing", () => {
    const a1 = publishPacket("s1"); const a2 = publishPacket("s1"); const a3 = publishPacket("s1");
    const preview = retention.preview({ home, limit: 1 });
    expect(preview.enabled).toBe(true);
    expect(preview.roots).toEqual([rootDir()]);
    expect(preview.bytesKind).toBe("file-size");
    expect(preview.sessions.s1.eligible.map((e) => e.jobId).sort()).toEqual([a1.jobId, a2.jobId].sort());
    expect(preview.eligibleCount).toBe(2);
    expect(preview.eligibleBytes).toBeGreaterThan(0);
    expect(keptReasons(preview, "s1", a3.jobId)).toContain("latest-usable");
    expect(readdirSync(rootDir())).toHaveLength(3);
  });

  it("lists packet jobs a bounded number of times when previewing many packets", () => {
    const oldest = publishPacket("s1");
    publishPacket("s1");
    publishPacket("team.agent", { jobId: "job-team-one" });
    publishPacket("team.agent", { jobId: "job-team-two" });
    claim("s1", oldest.jobId);
    const readdir = nodeFs.readdirSync;
    let jobsReads = 0;
    const spy = vi.spyOn(nodeFs, "readdirSync").mockImplementation((...args) => {
      if (args[0] === jobsDir()) jobsReads += 1;
      return readdir(...args);
    });
    try {
      const preview = retention.preview({ home, limit: 1 });
      expect(keptReasons(preview, "s1", oldest.jobId)).toContain("open-claim");
      expect(preview.sessions["team.agent"].eligible).toHaveLength(1);
      expect(jobsReads).toBeLessThanOrEqual(2);
    } finally { spy.mockRestore(); }
  });

  it("keeps packets when the shared claim listing cannot be read", () => {
    const oldest = publishPacket("s1");
    publishPacket("s1");
    const readdir = nodeFs.readdirSync;
    let jobsReads = 0;
    const spy = vi.spyOn(nodeFs, "readdirSync").mockImplementation((...args) => {
      if (args[0] === jobsDir() && ++jobsReads === 2) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
      return readdir(...args);
    });
    try {
      const preview = retention.preview({ home, limit: 1 });
      expect(preview.sessions.s1.eligible).toEqual([]);
      expect(keptReasons(preview, "s1", oldest.jobId)).toContain("claims-unreadable");
    } finally { spy.mockRestore(); }
  });

  it.each(["", ".bad_id", ".x.claim.y"])("keeps a packet with malformed claim filename suffix %j", (suffix) => {
    const oldest = publishPacket("s1", { jobId: "job-1" });
    publishPacket("s1");
    writeFileSync(join(jobsDir(), `s1.${oldest.jobId}.claim${suffix}.json`), "{}\n");
    const preview = retention.preview({ home, limit: 1 });
    expect(preview.sessions.s1.eligible).toEqual([]);
    expect(keptReasons(preview, "s1", oldest.jobId)).toContain("claim-unrecognized");
  });

  it("ignores claim-like filenames for another packet or without a JSON suffix", () => {
    const oldest = publishPacket("s1");
    publishPacket("s1");
    writeFileSync(join(jobsDir(), `s1.${oldest.jobId}-other.claim.json`), "{}\n");
    writeFileSync(join(jobsDir(), `s1.${oldest.jobId}.claim.note.txt`), "{}\n");
    const preview = retention.preview({ home, limit: 1 });
    expect(preview.sessions.s1.eligible.map((packet) => packet.jobId)).toEqual([oldest.jobId]);
    expect(keptReasons(preview, "s1", oldest.jobId)).toEqual([]);
  });
});

describe("packets that are never the hook's to remove are protected", () => {
  it("keeps a manual export, a build still running, a failed build and a packet with no keep reason", () => {
    const manual = join(rootDir(), "manual-export-0001"); mkdirSync(manual, { recursive: true }); writeFileSync(join(manual, "restore-instructions.md"), "mine\n");
    const failed = publishPacket("s1", { ok: false });
    mkdirSync(jobsDir(), { recursive: true });
    writeFileSync(join(jobsDir(), "s1.job-running.job.json"), `${JSON.stringify({ jobId: "job-running" })}\n`);
    const old = publishPacket("s1", { keep: false });
    const latest = publishPacket("s1");
    const preview = retention.preview({ home, limit: 1 });
    expect(preview.notCovered.some((n) => n.path === manual)).toBe(true);
    expect(preview.sessions.s1.eligible.map((e) => e.jobId)).not.toContain(failed.jobId);
    expect(preview.sessions.s1.eligible.map((e) => e.jobId)).not.toContain("job-running");
    expect(keptReasons(preview, "s1", old.jobId)).toContain("no-keep-reason-recorded");
    expect(keptReasons(preview, "s1", latest.jobId)).toContain("latest-usable");
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    expect(existsSync(manual)).toBe(true);
  });

  it("never groups sessions whose identity is unclear into one session", () => {
    mkdirSync(jobsDir(), { recursive: true });
    const dir = join(rootDir(), "orphan-0001"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "restore-instructions.md"), "x\n");
    writeFileSync(join(jobsDir(), "unknown-session.job-x.result.json"), `${JSON.stringify({ jobId: "job-x", ok: true, outputDir: dir, published: true })}\n`);
    const preview = retention.preview({ home, limit: 1 });
    expect(preview.sessions["unknown-session"]?.eligible ?? []).toEqual([]);
    expect(keptReasons(preview, "unknown-session", "job-x").length).toBeGreaterThan(0);
  });
});

describe("a reader's claim keeps its packet while a newer packet finishes", () => {
  it("independent lookups without an attempt each hold their own claim; explicit retries reuse theirs", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    const input = { home, session: "s1", jobId: a.jobId, occupant: "s1#gen1" };
    const first = retention.lookupPacket(input);
    const second = retention.lookupPacket(input);
    if (!first.ok || !second.ok) throw new Error("lookup refused");
    expect(second.claimId).not.toBe(first.claimId);
    expect(retention.releaseClaim({ ...input, claimId: first.claimId, attemptId: null }).ok).toBe(true);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    expect(existsSync(second.outputDir)).toBe(true);
    expect(retention.releaseClaim({ ...input, claimId: second.claimId, attemptId: null }).ok).toBe(true);
    const retry = retention.lookupPacket({ ...input, attemptId: "explicit-retry" });
    if (!retry.ok) throw new Error("retry refused");
    expect(retention.lookupPacket({ ...input, attemptId: "explicit-retry" })).toMatchObject({ ok: true, claimId: retry.claimId });
    expect(retention.releaseClaim({ ...input, claimId: retry.claimId, attemptId: "explicit-retry" }).ok).toBe(true);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([{ session: "s1", jobId: a.jobId }]);
  });

  it("a recorded first build refuses restore fallback while an unrecorded session remains absent", () => {
    const input = { openrigHome: home, sessionName: "s1", attemptId: "restore-1", occupantGeneration: "gen1" };
    expect(claimRestorePacket(input)).toBeNull();
    mkdirSync(jobsDir(), { recursive: true });
    writeFileSync(join(jobsDir(), "s1.running.job.json"), JSON.stringify({ jobId: "running" }));
    expect(claimRestorePacket(input)).toEqual({ refused: "no-claimable-packet" });
  });

  it("keeps a canonical folder referenced by an older record and a held newer record", () => {
    const a = publishPacket("s1"); const b = publishPacket("s1");
    const file = join(jobsDir(), `s1.${b.jobId}.result.json`);
    const newer = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...newer, outputDir: a.dir, marker: { ...newer.marker, sessionId: null } }));
    const held = claim("s1", b.jobId);
    expect(held.ok).toBe(true);
    expect(retention.preview({ home, limit: 1 }).sessions.s1.eligible).toEqual([]);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    expect(existsSync(a.dir)).toBe(true);
  });

  it("counts two newer records for one folder as one survivor", () => {
    const a = publishPacket("s1"); const b = publishPacket("s1"); const c = publishPacket("s1");
    const file = join(jobsDir(), `s1.${c.jobId}.result.json`);
    const newer = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...newer, outputDir: b.dir, marker: { ...newer.marker, sessionId: null } }));
    expect(retention.apply({ home, limit: 2 }).removed).toEqual([]);
    expect(existsSync(a.dir)).toBe(true);
  });

  it("a different session's record also protects the shared canonical folder", () => {
    const a = publishPacket("s1"); publishPacket("s1"); const b = publishPacket("s2");
    const file = join(jobsDir(), `s2.${b.jobId}.result.json`);
    const other = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...other, outputDir: `${a.dir}/../${basename(a.dir)}`, marker: { sessionId: null } }));
    expect(claim("s2", b.jobId).ok).toBe(true);
    expect(retention.preview({ home, limit: 1 }).sessions.s1.eligible).toEqual([]);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    expect(existsSync(a.dir)).toBe(true);
  });
  it("packet A, held by a restore, survives apply when B has finished; after release A can go and B is untouched", () => {
    const a = publishPacket("s1"); const b = publishPacket("s1");
    const held = claim("s1", a.jobId);
    expect(held.ok).toBe(true);
    const first = retention.apply({ home, limit: 1 });
    expect(first.removed).toEqual([]);
    expect(first.skipped.some((s) => s.jobId === a.jobId && s.reason === "open-claim")).toBe(true);
    expect(existsSync(a.dir)).toBe(true);
    expect(retention.releaseClaim({ home, session: "s1", jobId: a.jobId, claimId: (held as { claimId: string }).claimId, attemptId: "attempt-1", occupant: "s1#gen1" }).ok).toBe(true);
    const second = retention.apply({ home, limit: 1 });
    expect(second.removed).toEqual([{ session: "s1", jobId: a.jobId }]);
    expect(existsSync(a.dir)).toBe(false);
    expect(existsSync(b.dir)).toBe(true);
  });

  it("several readers each hold the packet; it stays until the last one releases", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    const r1 = claim("s1", a.jobId, { attemptId: "attempt-1", occupant: "s1#gen1", reader: "bridge" }) as { ok: true; claimId: string };
    const r2 = claim("s1", a.jobId, { attemptId: "attempt-2", occupant: "s1#gen1", reader: "enforcer" }) as { ok: true; claimId: string };
    expect(r1.claimId).not.toBe(r2.claimId);
    retention.releaseClaim({ home, session: "s1", jobId: a.jobId, claimId: r1.claimId, attemptId: "attempt-1", occupant: "s1#gen1" });
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    retention.releaseClaim({ home, session: "s1", jobId: a.jobId, claimId: r2.claimId, attemptId: "attempt-2", occupant: "s1#gen1" });
    expect(retention.apply({ home, limit: 1 }).removed.map((r) => r.jobId)).toEqual([a.jobId]);
  });

  it("a retry of the same attempt and occupant reuses its claim; another attempt or reader gets its own", () => {
    const a = publishPacket("s1");
    const first = claim("s1", a.jobId) as { ok: true; claimId: string; reused: boolean };
    const retry = claim("s1", a.jobId) as { ok: true; claimId: string; reused: boolean };
    const other = claim("s1", a.jobId, { attemptId: "attempt-2" }) as { ok: true; claimId: string };
    expect(retry.claimId).toBe(first.claimId);
    expect(retry.reused).toBe(true);
    expect(other.claimId).not.toBe(first.claimId);
  });
});

describe("an interrupted reader never loses its packet to a cleanup", () => {
  it("a claim with no release (crash, restart, lost acknowledgement) stays open and keeps the packet", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    claim("s1", a.jobId);
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed).toEqual([]);
    expect(existsSync(a.dir)).toBe(true);
    expect(keptReasons(retention.preview({ home, limit: 1 }), "s1", a.jobId)).toContain("open-claim");
  });

  it("a release by another attempt or occupant is refused and the claim stays open", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    const held = claim("s1", a.jobId) as { ok: true; claimId: string };
    expect(retention.releaseClaim({ home, session: "s1", jobId: a.jobId, claimId: held.claimId, attemptId: "attempt-9", occupant: "s1#gen1" }).ok).toBe(false);
    expect(retention.releaseClaim({ home, session: "s1", jobId: a.jobId, claimId: held.claimId, attemptId: "attempt-1", occupant: "s1#gen2" }).ok).toBe(false);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
  });

  it("a delivered marker, a finished job or a restore note alone never releases a claim", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    claim("s1", a.jobId);
    writeFileSync(join(a.dir, "RESTORED.md"), "restored\n");
    mkdirSync(join(home, "compaction", "restore-pending"), { recursive: true });
    writeFileSync(join(home, "compaction", "restore-pending", "s1.json"), `${JSON.stringify({ jobId: a.jobId, deliveredAt: "2026-12-02T10:00:00Z", deliveryCount: 1 })}\n`);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
  });

  it("a replacement generation takes a new claim while the old one stays open and still keeps the packet", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    claim("s1", a.jobId, { occupant: "s1#gen1" });
    const next = claim("s1", a.jobId, { occupant: "s1#gen2", attemptId: "attempt-2" }) as { ok: true; claimId: string };
    retention.releaseClaim({ home, session: "s1", jobId: a.jobId, claimId: next.claimId, attemptId: "attempt-2", occupant: "s1#gen2" });
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
  });
});

describe("a new reader between preview and apply can't make the cleanup break a live restore", () => {
  it("preview lists A as eligible; a claim lands; apply rechecks and skips A", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    expect(retention.preview({ home, limit: 1 }).sessions.s1.eligible.map((e) => e.jobId)).toEqual([a.jobId]);
    const late = claim("s1", a.jobId);
    expect(late.ok).toBe(true);
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed).toEqual([]);
    expect(existsSync(a.dir)).toBe(true);
  });

  it("when apply wins, the packet is marked unavailable before it is removed, so a later reader is turned away and rebuilds from the transcript", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    expect(retention.apply({ home, limit: 1 }).removed.map((r) => r.jobId)).toEqual([a.jobId]);
    const late = claim("s1", a.jobId);
    expect(late.ok).toBe(false);
    expect((late as { reason: string }).reason).toBe("unavailable");
  });

  it("a packet whose job record changed or is still publishing is skipped, never removed", () => {
    const a = publishPacket("s1", { published: false }); publishPacket("s1");
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed).toEqual([]);
    expect(existsSync(a.dir)).toBe(true);
  });
});

describe("the latest usable packet always has a durable keep reason", () => {
  it("a newer packet's keep reason is written before the older one stops being kept, so no instant leaves a session without one", () => {
    const a = publishPacket("s1");
    const keepA = () => JSON.parse(readFileSync(join(jobsDir(), `s1.${a.jobId}.keep.json`), "utf8")) as { reason: string; supersededBy: string | null };
    expect(keepA().reason).toBe("latest-usable");
    expect(keepA().supersededBy).toBeNull();
    const b = publishPacket("s1");
    expect(existsSync(join(jobsDir(), `s1.${b.jobId}.keep.json`))).toBe(true);
    expect(keepA().supersededBy).toBe(b.jobId);
  });

  it("an offline session's only packet is never selected, however many other sessions are pruned", () => {
    const only = publishPacket("offline");
    publishPacket("s1"); publishPacket("s1"); publishPacket("s1");
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed.every((r) => r.session === "s1")).toBe(true);
    expect(existsSync(only.dir)).toBe(true);
  });
});

describe("two sessions share one root: prune, then both recover", () => {
  it("each session's latest packet is still readable after the prune, and each can take a fresh claim", () => {
    const s1 = [publishPacket("s1"), publishPacket("s1"), publishPacket("s1")];
    const s2 = [publishPacket("s2"), publishPacket("s2")];
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed.map((r) => r.jobId).sort()).toEqual([s1[0].jobId, s1[1].jobId, s2[0].jobId].sort());
    for (const latest of [s1[2], s2[1]]) {
      expect(readFileSync(join(latest.dir, "restore-instructions.md"), "utf8")).toContain(latest.jobId);
    }
    expect(claim("s1", s1[2].jobId).ok).toBe(true);
    expect(claim("s2", s2[1].jobId, { occupant: "s2#gen1" }).ok).toBe(true);
  });
});

describe("protected packets above the limit are said so, never deleted", () => {
  it("three packets, two held by readers and one latest, limit 1: nothing removed and the session is reported over the limit", () => {
    const a = publishPacket("s1"); const b = publishPacket("s1"); publishPacket("s1");
    claim("s1", a.jobId, { occupant: "s1#gen1" }); claim("s1", b.jobId, { occupant: "s1#gen2", attemptId: "attempt-2" });
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed).toEqual([]);
    expect(applied.overLimit).toEqual(["s1"]);
    expect(retention.preview({ home, limit: 1 }).sessions.s1.overLimit).toBe(true);
  });
});

describe("the daemon's restore request takes the same claims", () => {
  const as = { attemptId: "attempt-7", occupant: "s1#gen1", reader: "enforcer" };

  it("claimForMarker finds the build a marker names, whatever session key its job record carries, and claims it", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    const got = retention.claimForMarker({ home, marker: { jobId: a.jobId, outputDir: a.dir }, ...as }) as { ok: true; session: string; jobId: string; claimId: string; outputDir: string };
    expect(got.ok).toBe(true);
    expect(got.session).toBe("s1");
    expect(got.outputDir).toBe(a.dir);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
  });

  it("claimForMarker leaves a marker with no build (manual or older) alone: no claim, nothing recorded", () => {
    expect(retention.claimForMarker({ home, marker: { outputDir: "/tmp/manual" }, ...as })).toBeNull();
    expect(existsSync(jobsDir())).toBe(false);
  });

  it("claimLatest with no marker claims the session's newest kept packet, never an older one or another session's", () => {
    publishPacket("s1"); const newest = publishPacket("s1"); publishPacket("s2");
    const got = retention.claimLatest({ home, session: "s1", ...as }) as { ok: true; jobId: string; outputDir: string };
    expect(got.ok).toBe(true);
    expect(got.jobId).toBe(newest.jobId);
    expect(got.outputDir).toBe(newest.dir);
  });

  it("claimLatest on a session with nothing usable says so and records nothing", () => {
    publishPacket("s1", { ok: false });
    const got = retention.claimLatest({ home, session: "s1", ...as });
    expect(got).toMatchObject({ ok: false, reason: "no-packet" });
    expect(readdirSync(jobsDir()).filter((n) => n.includes(".claim."))).toEqual([]);
  });

  it("a retried restore stage (same attempt, same occupant) reuses its claim, so retries never pile up claims", () => {
    const a = publishPacket("s1");
    const first = retention.claimForMarker({ home, marker: { jobId: a.jobId }, ...as }) as { claimId: string };
    const retry = retention.claimForMarker({ home, marker: { jobId: a.jobId }, ...as }) as { claimId: string };
    expect(retry.claimId).toBe(first.claimId);
    expect(readdirSync(jobsDir()).filter((n) => n.includes(".claim."))).toHaveLength(1);
  });

  it("releaseCommand quotes every part, so a value with a quote or a space reaches the release verb whole", () => {
    const text = retention.releaseCommand({ session: "s 1", jobId: "j", claimId: "c", attemptId: "a'b", occupant: "o#g" });
    expect(text).toBe("rig compaction-packets release --session 's 1' --job 'j' --claim 'c' --attempt 'a'\\''b' --occupant 'o#g'");
  });
});

describe("the restore skill tells the agent when to release", () => {
  const skill = readFileSync(resolve(HERE, "..", "assets", "plugins", "openrig-core", "skills", "claude-compaction-restore", "SKILL.md"), "utf8");

  it("releases after the audit and the last lookup, with the command it was given, and says what a failed release means", () => {
    const step = skill.slice(skill.indexOf("4. **Release the packet you were holding.**"));
    expect(step).toContain("rig compaction-packets release");
    expect(step).toContain("after the audit");
    expect(step).toContain("after your last lookup in the packet, never earlier");
    expect(step).toContain("bound to your attempt and occupant");
    expect(step).toContain("an unreleased");
    expect(skill).toContain("**Early release:**");
  });

  it("keeps the audit section's name, which the default audit instruction cites", () => {
    expect(skill).toContain("## Required Read-Depth Audit");
  });
});

describe("retention never stands between a seat and its restore", () => {
  it("a reader that can't create its claim (an unwritable job folder) gets a distinct unknown outcome, not an error", () => {
    const a = publishPacket("s1");
    const result = retention.claimPacket({ home: join(home, "does", "not", "exist"), session: "s1", jobId: a.jobId, attemptId: "attempt-1", occupant: "s1#gen1", reader: "bridge" });
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toBe("unknown");
  });

  it("a build that finished before the sentinel named it (published: false) can still be claimed by the reader that is handed it, and stays out of the removable set", () => {
    const a = publishPacket("s1", { published: false }); publishPacket("s1");
    expect(claim("s1", a.jobId).ok).toBe(true);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    expect(existsSync(a.dir)).toBe(true);
  });

  it("claiming a packet that does not exist says so and does not create a claim file", () => {
    const result = claim("s1", "job-never-built");
    expect(result.ok).toBe(false);
    expect(existsSync(jobsDir())).toBe(false);
  });
});

// Rounds 2 and 3 (review of d37a88afb and c26373ad): a lock is only ever moved by its own owner (no take-over, so no window in
// which a stale observation is acted on), and a failed inspection is never the same answer as "nothing to claim".

/** Runs the real module in a child that stops inside the claim, holding the packet's lock, by pausing or by dying there. */
function holdLockInChild(input: { session: string; jobId: string; mode: "pause" | "die" }): { paused: Promise<void>; resume: () => void; exited: Promise<{ code: number | null; out: string }> } {
  // The child stays paused until the test says so (a file appears), not for a fixed time: a slow machine cannot outlast it.
  const go = join(home, `go-${input.session}-${input.jobId}`);
  const source = `
    const fs = require("node:fs");
    const retention = require(${JSON.stringify(MODULE)});
    // A new claim is written whole to a temporary name and renamed into place (#4349 round 3): the pause is at that rename, with the
    // claim's content already on disk under its temporary name and no claim file yet.
    const real = fs.renameSync;
    fs.renameSync = function (from, to, ...args) {
      if (String(to).includes(".claim.") && String(to).endsWith(".json")) {
        process.stdout.write("PAUSED\\n");
        if (${JSON.stringify(input.mode)} === "die") process.kill(process.pid, "SIGKILL");
        while (!fs.existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      return real.call(fs, from, to, ...args);
    };
    const got = retention.claimPacket({ home: ${JSON.stringify(home)}, session: ${JSON.stringify(input.session)}, jobId: ${JSON.stringify(input.jobId)}, attemptId: "restore-1", occupant: "child#g1", reader: "bridge" });
    process.stdout.write(JSON.stringify(got) + "\\n");
  `;
  const child = spawn(process.execPath, ["-e", source], { stdio: ["ignore", "pipe", "inherit"] });
  lockChildren.push(child);
  let out = "";
  let markPaused: () => void = () => {};
  const paused = new Promise<void>((resolveFn) => { markPaused = resolveFn; });
  child.stdout.on("data", (d) => { out += d; if (out.includes("PAUSED")) markPaused(); });
  const exited = new Promise<{ code: number | null; out: string }>((resolveFn) => child.on("close", (code) => resolveFn({ code, out })));   // "close": stdout is fully read before the result is parsed
  return { paused, resume: () => writeFileSync(go, "go"), exited };
}

describe("a lock is never taken from an owner that may still be running", () => {
  it("a live writer paused inside its claim keeps the lock however old the lock looks: apply skips that packet and the packet is there when the writer resumes", async () => {
    const a = publishPacket("s1"); publishPacket("s1");
    const writer = holdLockInChild({ session: "s1", jobId: a.jobId, mode: "pause" });
    await writer.paused;
    const lock = join(jobsDir(), `s1.${a.jobId}.lock`);
    const longAgo = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, longAgo, longAgo);
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed).toEqual([]);
    expect(applied.skipped).toContainEqual({ session: "s1", jobId: a.jobId, reason: "lock-busy" });
    expect(existsSync(a.dir)).toBe(true);
    writer.resume();   // the writer waits for apply to finish, however long that takes
    const done = await writer.exited;
    const got = JSON.parse(done.out.trim().split("\n").at(-1)!) as { ok: boolean; outputDir: string };
    expect(got.ok).toBe(true);
    expect(existsSync(got.outputDir)).toBe(true);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
  }, 20_000);

  it("a lock whose owner died is left exactly where it is: nobody moves it, apply skips that packet, a reader gets unknown, and a person clearing the folder frees it", async () => {
    const a = publishPacket("s1"); publishPacket("s1");
    const writer = holdLockInChild({ session: "s1", jobId: a.jobId, mode: "die" });
    await writer.paused;
    const done = await writer.exited;
    expect(done.code).not.toBe(0);
    // The writer died before the rename: its claim exists only under a temporary name (never a claim file, whole or cut short), and a
    // write cut short at that name must not poison later claims (#4349 round 3, CodeRabbit on the claim write).
    const leftovers = readdirSync(jobsDir()).filter((name) => name.includes(".claim."));
    expect(leftovers.length).toBeGreaterThan(0);
    expect(leftovers.filter((name) => name.endsWith(".json"))).toEqual([]);
    for (const name of leftovers) writeFileSync(join(jobsDir(), name), '{"version": 1, "claimId": "cut sh');
    const lock = join(jobsDir(), `s1.${a.jobId}.lock`);
    const ownerBefore = readFileSync(join(lock, "owner.json"), "utf8");
    // Every move of the lock folder is recorded: a take-over (read the owner, then act on it) is the window in which a new
    // owner can hold the path, so no caller may move a lock it does not own, whatever its owner looks like.
    const moved: string[] = [];
    const realRename = nodeFs.renameSync;
    (nodeFs as { renameSync: typeof nodeFs.renameSync }).renameSync = ((from: nodeFs.PathLike, to: nodeFs.PathLike) => {
      if (String(from) === lock) moved.push(String(to));
      return realRename(from, to);
    }) as typeof nodeFs.renameSync;
    try {
      expect(claim("s1", a.jobId)).toMatchObject({ ok: false, reason: "unknown" });
      const applied = retention.apply({ home, limit: 1 });
      expect(applied.removed).toEqual([]);
      expect(applied.skipped).toContainEqual({ session: "s1", jobId: a.jobId, reason: "lock-busy" });
    } finally { (nodeFs as { renameSync: typeof nodeFs.renameSync }).renameSync = realRename; }
    expect(moved).toEqual([]);
    expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe(ownerBefore);
    expect(existsSync(a.dir)).toBe(true);
    rmSync(lock, { recursive: true });
    expect(claim("s1", a.jobId).ok).toBe(true);
  }, 20_000);

  it("an owner that lost its lock never removes the lock of the owner that replaced it", () => {
    const { withLock } = (retention as unknown as { _lockForTests: { withLock<T>(lockPath: string, fn: () => T): T } })._lockForTests;
    mkdirSync(jobsDir(), { recursive: true });
    const lock = join(jobsDir(), "s1.job-x.lock");
    withLock(lock, () => {
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      writeFileSync(join(lock, "owner.json"), JSON.stringify({ version: 1, token: "someone-else", pid: process.pid, startedAt: null }));
    });
    expect(existsSync(lock)).toBe(true);
    expect(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).token).toBe("someone-else");
  });
});

const canBlockReads = typeof process.getuid === "function" && process.getuid() !== 0;

describe.skipIf(!canBlockReads)("a failed inspection is its own answer, never 'no claim needed'", () => {
  const as = { attemptId: "attempt-7", occupant: "s1#gen1", reader: "enforcer" };
  const blocked = (dir: string, fn: () => void) => { chmodSync(dir, 0o000); try { fn(); } finally { chmodSync(dir, 0o755); } };

  it("claimForMarker with an unreadable job folder says unknown, not 'manual marker'", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    blocked(jobsDir(), () => {
      expect(retention.claimForMarker({ home, marker: { jobId: a.jobId, outputDir: a.dir }, ...as })).toMatchObject({ ok: false, reason: "unknown" });
    });
  });

  it("claimLatest with an unreadable job folder says unknown, not 'no packet'", () => {
    publishPacket("s1"); publishPacket("s1");
    blocked(jobsDir(), () => {
      expect(retention.claimLatest({ home, session: "s1", ...as })).toMatchObject({ ok: false, reason: "unknown" });
    });
  });

  it("a marker that names a build with no record at all is refused, not treated as a manual marker", () => {
    publishPacket("s1");
    expect(retention.claimForMarker({ home, marker: { jobId: "job-never-recorded", outputDir: "/somewhere" }, ...as })).toMatchObject({ ok: false });
  });

  it("a claim file that cannot be read keeps its packet: apply skips it as unknown and removes nothing", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    const got = claim("s1", a.jobId) as { ok: true; claimId: string };
    const claimFile = join(jobsDir(), `s1.${a.jobId}.claim.${got.claimId}.json`);
    chmodSync(claimFile, 0o000);
    try {
      const applied = retention.apply({ home, limit: 1 });
      expect(applied.removed).toEqual([]);
      expect(existsSync(a.dir)).toBe(true);
    } finally { chmodSync(claimFile, 0o644); }
  });

  it("preview and apply of a folder that cannot be listed fail, change nothing, and never report an empty folder", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    blocked(jobsDir(), () => {
      expect(() => retention.apply({ home, limit: 1 })).toThrow();
      expect(() => retention.preview({ home, limit: 1 })).toThrow();
    });
    expect(existsSync(a.dir)).toBe(true);
  });
});

// #4349 review: how a reader finds and holds the exact packet it reads, and how apply decides again at deletion.

describe("symlinked roots (macOS keeps /tmp and /var/folders behind symlinks)", () => {
  it("a packet under a root reached through a symlink is eligible in preview and removed by apply, and the two agree", () => {
    const realRoot = join(home, "real-packets");
    mkdirSync(realRoot, { recursive: true });
    mkdirSync(join(home, "run"), { recursive: true });
    nodeFs.symlinkSync(realRoot, rootDir());
    const a = publishPacket("s1"); const b = publishPacket("s1");
    expect(nodeFs.realpathSync(a.dir)).not.toBe(a.dir);   // the recorded path really runs through a symlink
    const previewed = retention.preview({ home, limit: 1 });
    expect(previewed.sessions.s1?.eligible.map((e) => e.jobId)).toEqual([a.jobId]);
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed).toEqual([{ session: "s1", jobId: a.jobId }]);
    expect(existsSync(a.dir)).toBe(false);
    expect(existsSync(b.dir)).toBe(true);
  });

  it("a packet whose own folder resolves outside the root is neither eligible nor removed: preview says why and apply leaves it", () => {
    const a = publishPacket("s1"); const b = publishPacket("s1");
    // The packet's folder is replaced by a link to a folder elsewhere after it was published.
    const elsewhere = join(home, "elsewhere", "precious");
    mkdirSync(elsewhere, { recursive: true });
    for (const f of nodeFs.readdirSync(a.dir)) nodeFs.copyFileSync(join(a.dir, f), join(elsewhere, f));
    rmSync(a.dir, { recursive: true, force: true });
    nodeFs.symlinkSync(elsewhere, a.dir);
    const previewed = retention.preview({ home, limit: 1 });
    expect(previewed.sessions.s1?.eligible).toEqual([]);
    expect(keptReasons(previewed, "s1", a.jobId).length).toBeGreaterThan(0);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    expect(existsSync(join(elsewhere, "restore-instructions.md"))).toBe(true);
    expect(existsSync(b.dir)).toBe(true);
  });
});

describe("a claim file that cannot be recognized keeps the packet", () => {
  it.each([
    ["valid JSON of another shape", `{"hello": 1}`],
    ["a list", `[]`],
    ["null", `null`],
    ["no disposition", `{"claimId":"x1","session":"s1","jobId":"JOB"}`],
    ["an unknown disposition", `{"claimId":"x1","session":"s1","jobId":"JOB","disposition":"paused"}`],
    ["a released record of another packet", `{"claimId":"x1","session":"s1","jobId":"other-job","disposition":"released"}`],
    ["a released record whose id is not its file's", `{"claimId":"not-x1","session":"s1","jobId":"JOB","disposition":"released"}`],
  ])("%s: apply skips the packet with its reason, preview says why, and nothing is removed", (_name, body) => {
    const a = publishPacket("s1"); publishPacket("s1");
    writeFileSync(join(jobsDir(), `s1.${a.jobId}.claim.x1.json`), body.replace("JOB", a.jobId));
    expect(keptReasons(retention.preview({ home, limit: 1 }), "s1", a.jobId)).toContain("claim-unrecognized");
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed).toEqual([]);
    expect(applied.skipped).toContainEqual({ session: "s1", jobId: a.jobId, reason: "claim-unrecognized" });
    expect(existsSync(a.dir)).toBe(true);
  });

  it("only a recognized released record ends protection: the same packet is removed after its reader releases", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    const got = claim("s1", a.jobId) as { ok: true; claimId: string };
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    expect(retention.releaseClaim({ home, session: "s1", jobId: a.jobId, claimId: got.claimId, attemptId: "attempt-1", occupant: "s1#gen1" }).ok).toBe(true);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([{ session: "s1", jobId: a.jobId }]);
  });
});

describe("completeness and 'newest usable' are checked again where the decision is made", () => {
  it.each([
    ["no completion file", { summary: false }],
    ["a completion file from another session", { summarySession: "another-session" }],
  ])("a newer folder with %s is not a packet: the older complete one stays the newest usable and is kept", (_name, opts) => {
    const a = publishPacket("s1"); const b = publishPacket("s1", opts);
    const previewed = retention.preview({ home, limit: 1 });
    expect(previewed.sessions.s1?.eligible).toEqual([]);
    expect(keptReasons(previewed, "s1", b.jobId)).toContain("incomplete-or-failed");
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    expect(existsSync(a.dir)).toBe(true);
    expect(claim("s1", b.jobId)).toMatchObject({ ok: false });
  });

  it("a half-written completion file is incomplete, not unreadable", () => {
    const a = publishPacket("s1"); const b = publishPacket("s1");
    writeFileSync(join(b.dir, "restore-summary.json"), `{"sessionId": "sid-`);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    expect(existsSync(a.dir)).toBe(true);
  });

  it("when the newer packet disappears between the scan and the delete, the older one is kept", () => {
    const a = publishPacket("s1"); const b = publishPacket("s1");
    const packets = retention._removeForTests.scan(home);
    const older = packets.s1!.find((p) => p.jobId === a.jobId)!;
    const roots = retention._removeForTests.realRootsOf(packets);
    rmSync(b.dir, { recursive: true, force: true });   // the newer packet goes after the scan, before the delete
    expect(retention._removeForTests.removeOne(home, older, roots)).toEqual({ skipped: "no-newer-usable-packet" });
    expect(existsSync(a.dir)).toBe(true);
  });

  it("a newer packet whose completion file vanished between the scan and the delete does not count either", () => {
    const a = publishPacket("s1"); const b = publishPacket("s1");
    const packets = retention._removeForTests.scan(home);
    const older = packets.s1!.find((p) => p.jobId === a.jobId)!;
    const roots = retention._removeForTests.realRootsOf(packets);
    rmSync(join(b.dir, "restore-summary.json"));
    expect(retention._removeForTests.removeOne(home, older, roots)).toEqual({ skipped: "no-newer-usable-packet" });
    expect(existsSync(a.dir)).toBe(true);
  });
});

describe.skipIf(!canBlockReads)("only 'not there' means absent", () => {
  it("a packet folder that cannot be inspected (a permission error) is unknown to a reader and kept by apply, never 'no packet'", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    chmodSync(rootDir(), 0o000);
    try {
      expect(claim("s1", a.jobId)).toMatchObject({ ok: false, reason: "unknown" });
      expect(keptReasons(retention.preview({ home, limit: 1 }), "s1", a.jobId)).toContain("record-unreadable");
      expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
    } finally { chmodSync(rootDir(), 0o755); }
    expect(existsSync(a.dir)).toBe(true);
  });

  it("a folder inside an eligible packet that cannot be read marks the byte total partial", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    const sub = join(a.dir, "private");
    mkdirSync(sub);
    writeFileSync(join(sub, "x.txt"), "x".repeat(100));
    chmodSync(sub, 0o000);
    try {
      const previewed = retention.preview({ home, limit: 1 });
      expect(previewed.bytesPartial).toBe(true);
      expect(previewed.sessions.s1?.eligible[0]).toMatchObject({ jobId: a.jobId, partial: true });
    } finally { chmodSync(sub, 0o755); }
    expect(retention.preview({ home, limit: 1 }).bytesPartial).toBe(false);
  });
});

describe("a later lookup by exact job and session takes a fresh claim or says what the rebuild has", () => {
  const reader = { attemptId: "lookup-1", occupant: "s1#gen2" };
  const removedOld = (opts: Parameters<typeof publishPacket>[1]) => {
    const a = publishPacket("s1", opts); publishPacket("s1");
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([{ session: "s1", jobId: a.jobId }]);
    return a;
  };

  it("a reader that released and comes back through an older reference holds the packet again: apply keeps it, and the release command ends that hold", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    const first = claim("s1", a.jobId) as { ok: true; claimId: string };
    expect(retention.releaseClaim({ home, session: "s1", jobId: a.jobId, claimId: first.claimId, attemptId: "attempt-1", occupant: "s1#gen1" }).ok).toBe(true);
    const again = retention.lookupPacket({ home, session: "s1", jobId: a.jobId, ...reader });
    expect(again).toMatchObject({ ok: true, outputDir: a.dir });
    expect((again as { release: string }).release).toContain(`--claim '${(again as { claimId: string }).claimId}'`);
    expect(retention.apply({ home, limit: 1 }).skipped).toContainEqual({ session: "s1", jobId: a.jobId, reason: "open-claim" });
    expect(existsSync(a.dir)).toBe(true);
  });

  it("an unavailable exact packet comes back unavailable with a rebuild source that was opened, names the same session and is as long as what the packet read", () => {
    const a = removedOld({ transcript: {} });
    const got = retention.lookupPacket({ home, session: "s1", jobId: a.jobId, ...reader });
    expect(got).toEqual({ ok: false, reason: "unavailable", rebuild: { available: true, transcriptPath: join(home, `${a.jobId}.jsonl`) } });
    expect(readdirSync(jobsDir()).filter((n) => n.startsWith(`s1.${a.jobId}.claim.`) && n.endsWith(".json")).length).toBe(0);
  });

  it.each([
    ["no transcript was recorded", {}, () => {}, "transcript-unknown"],
    ["the recorded transcript is gone", { transcript: {} }, (a: { jobId: string }) => rmSync(join(home, `${a.jobId}.jsonl`)), "transcript-missing"],
    ["the file is not a native transcript (no session id in any line)", { transcript: { plain: true } }, () => {}, "identity-unconfirmed"],
    ["the file names another session", { transcript: { sessionId: "another-session" } }, () => {}, "transcript-other-session"],
    ["neither the hook nor the writer's summary recorded a session id", { transcript: {}, noSessionId: true }, () => {}, "identity-unknown"],
    ["the transcript is shorter than what the packet read", { transcript: { padTo: 4000 } }, (a: { jobId: string }) => writeFileSync(join(home, `${a.jobId}.jsonl`), `${JSON.stringify({ sessionId: `sid-${a.jobId}` })}\n`), "transcript-shorter-than-packet"],
    ["the packet covered a tail range the transcript no longer reaches", { transcript: {}, coverage: { fromByte: 1000, bytes: 5000 } }, () => {}, "transcript-shorter-than-packet"],
    ["the record has no size or range to check the transcript against", { transcript: {} }, (a: { jobId: string }) => {
      const keepFile = join(jobsDir(), `s1.${a.jobId}.keep.json`);
      const keep = JSON.parse(readFileSync(keepFile, "utf8")) as Record<string, unknown>;
      delete keep["untilByte"];
      writeFileSync(keepFile, JSON.stringify(keep));
    }, "coverage-unknown"],
  ])("recovery when %s is reported as partial, with the reason, and no packet is held", (_name, opts, damage, reason) => {
    const a = removedOld(opts as Parameters<typeof publishPacket>[1]);
    (damage as (a: { jobId: string }) => void)(a);
    expect(retention.lookupPacket({ home, session: "s1", jobId: a.jobId, ...reader })).toMatchObject({ ok: false, reason: "unavailable", rebuild: { available: false, reason } });
  });

  it("a transcript the writer reads with session_id lines, and one that kept growing after the packet was built, are still the rebuild source", () => {
    const a = removedOld({ transcript: { snakeCase: true } });
    appendFileSync(join(home, `${a.jobId}.jsonl`), `${JSON.stringify({ session_id: `sid-${a.jobId}`, type: "user", message: { role: "user", content: "after the packet" } })}\n`);
    expect(retention.lookupPacket({ home, session: "s1", jobId: a.jobId, ...reader })).toMatchObject({ ok: false, rebuild: { available: true } });
  });

  it("the coverage a rebuild must reach is the byte limit the writer was given, not the file's size once the packet is published", () => {
    const a = removedOld({ transcript: { padTo: 4000 } });
    const keep = JSON.parse(readFileSync(join(jobsDir(), `s1.${a.jobId}.keep.json`), "utf8")) as Record<string, unknown>;
    expect(keep["untilByte"]).toBe(statSync(join(home, `${a.jobId}.jsonl`)).size);
    expect(keep).not.toHaveProperty("transcriptBytes");
    // The transcript was trimmed back below the limit the writer read to: that is a different file, not a source.
    writeFileSync(join(home, `${a.jobId}.jsonl`), `${JSON.stringify({ sessionId: `sid-${a.jobId}` })}\n`);
    expect(retention.lookupPacket({ home, session: "s1", jobId: a.jobId, ...reader })).toMatchObject({ ok: false, rebuild: { available: false, reason: "transcript-shorter-than-packet" } });
  });

  it("a tail-built packet is covered when the transcript still reaches the end of the range it read", () => {
    const a = removedOld({ transcript: { padTo: 7000 }, coverage: { fromByte: 1000, bytes: 5000 } });
    expect(retention.lookupPacket({ home, session: "s1", jobId: a.jobId, ...reader })).toMatchObject({ ok: false, rebuild: { available: true } });
  });

  it.skipIf(!canBlockReads)("a transcript that cannot be read is unreadable, not a source", () => {
    const a = removedOld({ transcript: {} });
    const file = join(home, `${a.jobId}.jsonl`);
    chmodSync(file, 0o000);
    try {
      expect(retention.lookupPacket({ home, session: "s1", jobId: a.jobId, ...reader })).toMatchObject({ ok: false, rebuild: { available: false, reason: "transcript-unreadable" } });
    } finally { chmodSync(file, 0o644); }
  });

  it("a packet that was never there is 'no-packet' with the same rebuild answer, not an error", () => {
    publishPacket("s1");
    expect(retention.lookupPacket({ home, session: "s1", jobId: "never-built", ...reader })).toMatchObject({ ok: false, reason: "no-packet", rebuild: { available: false, reason: "transcript-unknown" } });
  });

  it.each([
    ["a session with a path separator", "../escape", "job-1"],
    ["a job id with a path separator", "s1", "../job"],
    ["a job id with a dot", "s1", "job.1"],
    ["an empty job id", "s1", ""],
  ])("%s is not an identity: claim, lookup and release refuse it and touch nothing outside the jobs folder", (_name, session, jobId) => {
    publishPacket("s1");
    const before = readdirSync(home).sort();
    expect(retention.claimPacket({ home, session, jobId, attemptId: "a", occupant: "o", reader: "lookup" })).toEqual({ ok: false, reason: "invalid-identity" });
    expect(retention.lookupPacket({ home, session, jobId, ...reader })).toMatchObject({ ok: false, reason: "invalid-identity" });
    expect(retention.releaseClaim({ home, session, jobId, claimId: "c", attemptId: "a", occupant: "o" })).toEqual({ ok: false, reason: "invalid-identity" });
    expect(readdirSync(home).sort()).toEqual(before);
  });
});

describe("a released record has to look like a release the module wrote", () => {
  const written = (a: { jobId: string }, claimId: string) => JSON.parse(readFileSync(join(jobsDir(), `s1.${a.jobId}.claim.${claimId}.json`), "utf8")) as Record<string, unknown>;

  it.each([
    ["no release time", (r: Record<string, unknown>) => { r["releasedAt"] = null; }],
    ["a release time that is not a time", (r: Record<string, unknown>) => { r["releasedAt"] = "yesterday-ish"; }],
    ["no reader identity", (r: Record<string, unknown>) => { delete r["occupant"]; }],
    ["no reader kind", (r: Record<string, unknown>) => { delete r["reader"]; }],
    ["another record version", (r: Record<string, unknown>) => { r["version"] = 2; }],
    ["no creation time", (r: Record<string, unknown>) => { delete r["createdAt"]; }],
  ])("a claim marked released with %s keeps the packet", (_name, damage) => {
    const a = publishPacket("s1"); publishPacket("s1");
    const got = claim("s1", a.jobId) as { ok: true; claimId: string };
    expect(retention.releaseClaim({ home, session: "s1", jobId: a.jobId, claimId: got.claimId, attemptId: "attempt-1", occupant: "s1#gen1" }).ok).toBe(true);
    const record = written(a, got.claimId);
    damage(record);
    writeFileSync(join(jobsDir(), `s1.${a.jobId}.claim.${got.claimId}.json`), JSON.stringify(record));
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed).toEqual([]);
    expect(applied.skipped).toContainEqual({ session: "s1", jobId: a.jobId, reason: "claim-unrecognized" });
    expect(existsSync(a.dir)).toBe(true);
  });
});


describe("a newer packet survives only when it is complete (#4349 round 2)", () => {
  it.each([{}, { records: -1, sessionId: null }, { records: 1.5, sessionId: null }, { records: 1 }, { records: 1, sessionId: 42 }])(
    "does not count a malformed summary without a marker session id (%j)", summary => {
      const a = publishPacket("s1"); const b = publishPacket("s1", { markerLacksSessionId: true });
      writeFileSync(join(b.dir, "restore-summary.json"), JSON.stringify(summary));
      expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
      expect(existsSync(a.dir)).toBe(true);
    });
  it.each(["transcript.txt", "transcript-narrative.txt", "touched-files.md", "restore-instructions.md"])(
    "a newer packet that lost %s no longer counts as the survivor: the older complete one stays, in preview and in apply", (lost) => {
      const a = publishPacket("s1"); const b = publishPacket("s1"); const c = publishPacket("s1");
      rmSync(join(c.dir, lost));
      // c is not a packet any more: a and b are the two usable ones, so nothing is beyond a limit of 2. (Counting c as the survivor
      // would have put a beyond the limit and removed it.)
      expect(retention.apply({ home, limit: 2 }).removed).toEqual([]);
      expect(existsSync(a.dir) && existsSync(b.dir)).toBe(true);
      const shown = retention.preview({ home, limit: 2 }).sessions["s1"]!;
      expect(shown.eligible).toEqual([]);
      expect(shown.kept).toContainEqual({ jobId: c.jobId, reason: "incomplete-or-failed" });
    });

  it("a packet missing a file the writer publishes before its summary is never recorded as a keep reason", () => {
    const b = publishPacket("s1", { without: ["touched-files.md"] });
    expect(retention.recordKeep({ home, session: "s1", jobId: b.jobId })).toEqual({ ok: false, reason: "incomplete-packet" });
  });

  it("a file the writer publishes that exists but cannot be read is a failed inspection: nothing in the session is removed", () => {
    const a = publishPacket("s1"); const b = publishPacket("s1");
    const file = join(b.dir, "touched-files.md");
    chmodSync(file, 0o000);
    try {
      if (process.getuid && process.getuid() === 0) return;   // root reads anything: nothing to show
      expect(retention.apply({ home, limit: 1 }).removed).toEqual([]);
      expect(existsSync(a.dir)).toBe(true);
    } finally { chmodSync(file, 0o644); }
  });
});

describe("the count is checked again at deletion (#4349 round 2)", () => {
  it("with a limit of 3, a packet that falls back inside the limit after a newer one disappears is kept", () => {
    const a = publishPacket("s1"); publishPacket("s1"); publishPacket("s1"); const d = publishPacket("s1");
    const packets = retention._removeForTests.scan(home);
    const oldest = packets.s1!.find((p) => p.jobId === a.jobId)!;
    const roots = retention._removeForTests.realRootsOf(packets);
    rmSync(d.dir, { recursive: true, force: true });   // one of the three newer packets goes after the plan
    expect(retention._removeForTests.removeOne(home, oldest, roots, 3)).toEqual({ skipped: "no-newer-usable-packet" });
    expect(existsSync(a.dir)).toBe(true);
  });

  it("with all three newer packets still usable, the same packet is removed", () => {
    const a = publishPacket("s1"); publishPacket("s1"); publishPacket("s1"); publishPacket("s1");
    const packets = retention._removeForTests.scan(home);
    const oldest = packets.s1!.find((p) => p.jobId === a.jobId)!;
    const roots = retention._removeForTests.realRootsOf(packets);
    expect(retention._removeForTests.removeOne(home, oldest, roots, 3)).toEqual({ removed: true });
    expect(existsSync(a.dir)).toBe(false);
  });

  it.each([false, true])("apply passes its limit through the locked recheck when a newer packet disappears (%s)", disappears => {
    const a = publishPacket("s1"); publishPacket("s1"); const c = publishPacket("s1");
    const rename = nodeFs.renameSync;
    const spy = vi.spyOn(nodeFs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (disappears && to === join(jobsDir(), `s1.${a.jobId}.lock`)) rmSync(c.dir, { recursive: true, force: true });
    });
    try {
      expect(retention.apply({ home, limit: 2 }).removed).toEqual(disappears ? [] : [{ session: "s1", jobId: a.jobId }]);
      expect(existsSync(a.dir)).toBe(disappears);
    } finally { spy.mockRestore(); }
  });
});

describe("preview and apply make the same call when a record in the session cannot be read (#4349 round 2)", () => {
  it("preview offers nothing there and says why each packet is kept; apply removes nothing", () => {
    const a = publishPacket("s1"); publishPacket("s1"); publishPacket("s1");
    writeFileSync(join(jobsDir(), "s1.job-broken.result.json"), "{not json");
    const shown = retention.preview({ home, limit: 1 });
    expect(shown.sessions["s1"]!.eligible).toEqual([]);
    expect(shown.eligibleCount).toBe(0);
    expect(shown.sessions["s1"]!.kept).toContainEqual({ jobId: "job-broken", reason: "record-unreadable" });
    expect(shown.sessions["s1"]!.kept).toContainEqual({ jobId: a.jobId, reason: "another-record-unreadable" });
    const applied = retention.apply({ home, limit: 1 });
    expect(applied.removed).toEqual([]);
    expect(applied.skipped).toContainEqual({ session: "s1", jobId: a.jobId, reason: "unknown" });
    expect(existsSync(a.dir)).toBe(true);
  });

  it("another session's unreadable record does not hold this session's packets", () => {
    const a = publishPacket("s1"); publishPacket("s1");
    writeFileSync(join(jobsDir(), "s2.job-broken.result.json"), "{not json");
    expect(retention.preview({ home, limit: 1 }).sessions["s1"]!.eligible.map((e) => e.jobId)).toEqual([a.jobId]);
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([{ session: "s1", jobId: a.jobId }]);
  });
});

describe("apply rescans only the session it just pruned (#4349 round 3, CodeRabbit on the over-limit check)", () => {
  /** How often the module reads one session's records while `run` works: a rescan of that session shows up here, the pruning of another does not. */
  function readsOfSession(session: string, run: () => void): number {
    const real = nodeFs.readFileSync;
    let reads = 0;
    nodeFs.readFileSync = ((file: nodeFs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof file === "string" && file.startsWith(jobsDir()) && file.slice(jobsDir().length + 1).startsWith(`${session}.`)) reads += 1;
      return (real as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof nodeFs.readFileSync;
    try { run(); } finally { nodeFs.readFileSync = real; }
    return reads;
  }

  it("a second session's records are read the same number of times with or without a first session that is pruned", () => {
    publishPacket("s2");
    const alone = readsOfSession("s2", () => { retention.apply({ home, limit: 1 }); });
    expect(alone).toBeGreaterThan(0);
    const a = publishPacket("s1"); publishPacket("s1");   // s1 has a packet over the limit; s2 is untouched
    let applied: Applied | undefined;
    const together = readsOfSession("s2", () => { applied = retention.apply({ home, limit: 1 }); });
    expect(applied?.removed).toEqual([{ session: "s1", jobId: a.jobId }]);
    expect(together).toBe(alone);   // with the old whole-folder rescan after each session, s2 was read once more for s1's rescan
  });

  it("the over-limit answer for a session still comes from a fresh look at that session", () => {
    const a = publishPacket("s1"); const b = publishPacket("s1"); const c = publishPacket("s1");
    publishPacket("s2");
    const remove = nodeFs.rmSync;
    const spy = vi.spyOn(nodeFs, "rmSync").mockImplementation((target, options) => {
      remove(target, options);
      if (target === b.dir) publishPacket("s1"); // visible only after the last planned removal
    });
    try {
      const applied = retention.apply({ home, limit: 1 });
      expect(applied.removed).toEqual([{ session: "s1", jobId: a.jobId }, { session: "s1", jobId: b.jobId }]);
      expect(applied.overLimit).toEqual(["s1"]);
      expect(existsSync(c.dir)).toBe(true);
    } finally { spy.mockRestore(); }
  });
});

describe("what the writer's own record can say (#4349 round 2)", () => {
  const reader = { attemptId: "lookup-1", occupant: "s1#gen2" };
  it("the session id comes from the writer's summary when the hook's marker did not carry it", () => {
    const a = publishPacket("s1", { transcript: {}, markerLacksSessionId: true }); publishPacket("s1");
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([{ session: "s1", jobId: a.jobId }]);
    expect(retention.lookupPacket({ home, session: "s1", jobId: a.jobId, ...reader })).toEqual({ ok: false, reason: "unavailable", rebuild: { available: true, transcriptPath: join(home, `${a.jobId}.jsonl`) } });
  });

  it("a transcript path that is a named pipe is not opened: the lookup answers at once", () => {
    const a = publishPacket("s1", { transcript: {} }); publishPacket("s1");
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([{ session: "s1", jobId: a.jobId }]);
    const transcript = join(home, `${a.jobId}.jsonl`);
    rmSync(transcript);
    execFileSync("mkfifo", [transcript]);
    // In a child with a deadline: a lookup that opened the pipe would block for good, and must fail this test, not hang the run.
    const out = execFileSync(process.execPath, ["-e", `process.stdout.write(JSON.stringify(require(${JSON.stringify(MODULE)}).lookupPacket({ home: ${JSON.stringify(home)}, session: "s1", jobId: ${JSON.stringify(a.jobId)}, ...${JSON.stringify(reader)} })))`], { timeout: 5000, encoding: "utf8" });
    expect(JSON.parse(out)).toMatchObject({ ok: false, reason: "unavailable", rebuild: { available: false, reason: "transcript-missing" } });
  }, 10_000);

  it("a session key of dots is an identity the writer can produce: its packet can be claimed and released", () => {
    const a = publishPacket("..", { jobId: "job-dots-1" }); publishPacket("..", { jobId: "job-dots-2" });
    const got = retention.claimPacket({ home, session: "..", jobId: a.jobId, attemptId: "a", occupant: "o", reader: "lookup" });
    expect(got).toMatchObject({ ok: true, outputDir: a.dir });
    expect(retention.releaseClaim({ home, session: "..", jobId: a.jobId, claimId: (got as { claimId: string }).claimId, attemptId: "a", occupant: "o" }).ok).toBe(true);
    expect(retention.claimPacket({ home, session: ".", jobId: "job-dots-1", attemptId: "a", occupant: "o", reader: "lookup" })).toEqual({ ok: false, reason: "no-packet" });
  });
});

describe("review: whole-session holds on damaged packets", () => {
  it("preview agrees with apply when an already unavailable packet's result is unreadable", () => {
    const removed = publishPacket("s1");
    const survivor = publishPacket("s1");
    expect(retention.apply({ home, limit: 1 }).removed).toEqual([{ session: "s1", jobId: removed.jobId }]);
    writeFileSync(join(jobsDir(), `s1.${removed.jobId}.result.json`), "{not json");
    publishPacket("s1");
    const preview = retention.preview({ home, limit: 1 });
    const result = retention.apply({ home, limit: 1 });
    expect({
      offered: preview.sessions.s1!.eligible.map(entry => entry.jobId),
      removed: result.removed,
      preserved: existsSync(survivor.dir),
    }).toEqual({ offered: [], removed: [], preserved: true });
  });

  it("an absent first writer file does not hide a later unreadable writer file", () => {
    const older = publishPacket("s1");
    publishPacket("s1");
    const damaged = publishPacket("s1", { keep: false, without: ["transcript.txt"] });
    const blocked = join(damaged.dir, "restore-instructions.md");
    const realAccess = nodeFs.accessSync;
    nodeFs.accessSync = (file, mode) => {
      if (file === blocked) throw Object.assign(new Error("fixture file unreadable"), { code: "EACCES" });
      return realAccess(file, mode);
    };
    try {
      const inspected = claim("s1", damaged.jobId);
      const preview = retention.preview({ home, limit: 1 });
      const result = retention.apply({ home, limit: 1 });
      expect({
        reader: inspected,
        offered: preview.sessions.s1!.eligible.map(entry => entry.jobId),
        removed: result.removed,
        preserved: existsSync(older.dir),
      }).toEqual({ reader: { ok: false, reason: "unknown" }, offered: [], removed: [], preserved: true });
    } finally {
      nodeFs.accessSync = realAccess;
    }
  });
});

it("implicit latest refuses when a recorded packet is incomplete and there is no marker", () => {
  const request = { openrigHome: home, sessionName: "s1", attemptId: "attempt-1", occupantGeneration: "g1" };
  expect(claimRestorePacket(request)).toBeNull(); // no records is established absence
  publishPacket("s1", { keep: false, without: ["transcript.txt"] });
  expect(claimRestorePacket(request)).toMatchObject({ refused: expect.any(String) });
});

describe("review: recoverability with missing publication artifacts", () => {
  it.each(["missing", "unfinished"] as const)("an unreadable writer file still holds the session with a %s completion file", summaryState => {
    const older = publishPacket("s1");
    publishPacket("s1");
    const damaged = publishPacket("s1", { keep: false, summary: summaryState !== "missing" });
    if (summaryState === "unfinished") writeFileSync(join(damaged.dir, "restore-summary.json"), "{");
    const blocked = join(damaged.dir, "restore-instructions.md");
    const realAccess = nodeFs.accessSync;
    nodeFs.accessSync = (file, mode) => {
      if (file === blocked) throw Object.assign(new Error("fixture file unreadable"), { code: "EACCES" });
      return realAccess(file, mode);
    };
    try {
      const reader = claim("s1", damaged.jobId);
      const shown = retention.preview({ home, limit: 1 });
      const applied = retention.apply({ home, limit: 1 });
      expect({
        reader, offered: shown.eligibleCount, removed: applied.removed, olderKept: existsSync(older.dir),
      }).toEqual({ reader: { ok: false, reason: "unknown" }, offered: 0, removed: [], olderKept: true });
    } finally {
      nodeFs.accessSync = realAccess;
    }
  });

  it("implicit lookup still refuses when a successfully recorded folder has gone away", () => {
    const request = { openrigHome: home, sessionName: "s1", attemptId: "attempt-1", occupantGeneration: "g1" };
    expect(claimRestorePacket(request)).toBeNull();
    const recorded = publishPacket("s1");
    nodeFs.renameSync(recorded.dir, join(home, "moved-packet"));
    expect(claimRestorePacket(request)).toMatchObject({ refused: expect.any(String) });
  });
});

it.each([2, 3])("implicit lookup refuses if the recorded packet moves during inspection %i", moveAt => {
  const recorded = publishPacket("s1");
  const request = { openrigHome: home, sessionName: "s1", attemptId: "attempt-1", occupantGeneration: "g1" };
  const realLstat = nodeFs.lstatSync;
  let inspections = 0;
  nodeFs.lstatSync = ((file, options) => {
    if (file === recorded.dir && ++inspections === moveAt) nodeFs.renameSync(recorded.dir, join(home, "moved-during-lookup"));
    return realLstat(file, options);
  }) as typeof nodeFs.lstatSync;
  try {
    expect(claimRestorePacket(request)).toMatchObject({ refused: expect.any(String) });
  } finally {
    nodeFs.lstatSync = realLstat;
  }
});
