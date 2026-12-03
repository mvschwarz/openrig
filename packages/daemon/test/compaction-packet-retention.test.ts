// #4249: opt-in, per-session count limit for the restore packets the PreCompact hook made, built on claims.
//
// Every case proves what a reader can still do after a prune (the packet it holds is still there, the other session's latest
// packet is still there), never only a count of deletions. The module under test is the one the bridge, the finisher and the
// daemon route all load, so these cases run the real code over a real folder under a temporary OPENRIG_HOME.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import nodeFs from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE = resolve(HERE, "..", "assets", "plugins", "openrig-core", "hooks", "scripts", "packet-retention.cjs");
const retention = createRequire(import.meta.url)(MODULE) as {
  claimPacket(input: ClaimInput): ClaimResult;
  releaseClaim(input: ReleaseInput): { ok: boolean; reason?: string };
  recordKeep(input: { home: string; session: string; jobId: string; now?: string }): { ok: boolean; reason?: string };
  preview(input: { home: string; limit?: number | null }): Preview;
  apply(input: { home: string; limit?: number | null }): Applied;
  claimForMarker(input: { home: string; marker: { jobId?: string; outputDir?: string }; attemptId: string | null; occupant: string; reader: string }): (ClaimResult & { session?: string; jobId?: string }) | null;
  claimLatest(input: { home: string; session: string; attemptId: string | null; occupant: string; reader: string }): (ClaimResult & { session?: string; jobId?: string }) | { ok: false; reason: string };
  releaseCommand(claim: { session: string; jobId: string; claimId: string; attemptId: string | null; occupant: string }): string;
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
  bytesKind: string;
  sessions: Record<string, { eligible: Array<{ jobId: string; bytes: number }>; kept: Kept[]; overLimit: boolean }>;
  notCovered: Array<{ path: string; reason: string }>;
}
interface Applied { removed: Array<{ session: string; jobId: string }>; skipped: Array<{ session: string; jobId: string; reason: string }>; overLimit: string[] }

let home: string;
let stamp = 0;

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "retention-")); stamp = 0; });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const jobsDir = () => join(home, "compaction", "packet-jobs");
const rootDir = () => join(home, "run", "compaction-restore");

/** One finished, published packet build for a session, as the finisher leaves it: a result file and a packet folder of five files. */
function publishPacket(session: string, opts: { ok?: boolean; published?: boolean; keep?: boolean } = {}): { jobId: string; dir: string } {
  stamp += 1;
  const jobId = `job-${session}-${stamp}`;
  const dir = join(rootDir(), `${session}-${String(stamp).padStart(4, "0")}`);
  mkdirSync(dir, { recursive: true });
  for (const f of ["restore-instructions.md", "touched-files.md", "summary.json", "conversation.md", "manifest.json"]) writeFileSync(join(dir, f), `${f} of ${jobId}\n`.repeat(20));
  mkdirSync(jobsDir(), { recursive: true });
  const result = opts.ok === false
    ? { jobId, ok: false, reason: "build failed", endedAt: `2026-12-02T10:00:0${stamp}Z` }
    : { jobId, ok: true, outputDir: dir, published: opts.published !== false, endedAt: `2026-12-02T10:00:0${stamp}Z` };
  writeFileSync(join(jobsDir(), `${session}.${jobId}.result.json`), `${JSON.stringify(result)}\n`);
  if (opts.ok !== false && opts.published !== false && opts.keep !== false) expect(retention.recordKeep({ home, session, jobId, now: `2026-12-02T10:00:0${stamp}Z` }).ok).toBe(true);
  return { jobId, dir };
}

const claim = (session: string, jobId: string, extra: Partial<ClaimInput> = {}): ClaimResult =>
  retention.claimPacket({ home, session, jobId, attemptId: "attempt-1", occupant: `${session}#gen1`, reader: "bridge", ...extra });
const keptReasons = (p: Preview, session: string, jobId: string) => p.sessions[session]?.kept.filter((k) => k.jobId === jobId).map((k) => k.reason) ?? [];

describe("retention is opt-in and shows its work before it changes anything", () => {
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
function holdLockInChild(input: { session: string; jobId: string; mode: "pause" | "die"; pauseMs?: number }): { paused: Promise<void>; exited: Promise<{ code: number | null; out: string }> } {
  const source = `
    const fs = require("node:fs");
    const retention = require(${JSON.stringify(MODULE)});
    const real = fs.writeFileSync;
    fs.writeFileSync = function (file, ...args) {
      if (String(file).includes(".claim.") && args[1] && args[1].flag === "wx") {
        process.stdout.write("PAUSED\\n");
        if (${JSON.stringify(input.mode)} === "die") process.kill(process.pid, "SIGKILL");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${input.pauseMs ?? 2500});
      }
      return real.call(fs, file, ...args);
    };
    const got = retention.claimPacket({ home: ${JSON.stringify(home)}, session: ${JSON.stringify(input.session)}, jobId: ${JSON.stringify(input.jobId)}, attemptId: "restore-1", occupant: "child#g1", reader: "bridge" });
    process.stdout.write(JSON.stringify(got) + "\\n");
  `;
  const child = spawn(process.execPath, ["-e", source], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  let markPaused: () => void = () => {};
  const paused = new Promise<void>((resolveFn) => { markPaused = resolveFn; });
  child.stdout.on("data", (d) => { out += d; if (out.includes("PAUSED")) markPaused(); });
  const exited = new Promise<{ code: number | null; out: string }>((resolveFn) => child.on("exit", (code) => resolveFn({ code, out })));
  return { paused, exited };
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
