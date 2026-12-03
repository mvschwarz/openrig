"use strict";
// Restore-packet claims and the opt-in per-session count limit (#4249).
//
// One module, loaded by the compaction bridge hook, the PreCompact finisher and the daemon (through its route and the
// restore request), so the rules live once. It works on the files the PreCompact hook already keeps, next to each build's job
// record in `$OPENRIG_HOME/compaction/packet-jobs/` (named `<session>.<jobId>.<kind>.json`), and adds three small kinds:
//
//   <session>.<jobId>.claim.<claimId>.json   a reader's claim on the exact packet it was handed; `disposition` is open or released
//   <session>.<jobId>.keep.json              why the packet is kept: "latest-usable", until a newer packet's own keep reason is written
//   <session>.<jobId>.unavailable.json       written before a packet is removed, so no later reader is handed it
//
// A per-job lock folder (`<session>.<jobId>.lock`) serializes claim admission, release and the removal decision for that
// packet. It names its owner (process id and start time) and is only ever moved by that owner, when it is done: nothing takes a
// lock from another process, however old it is or whatever the owner looks like, because any take-over has a moment between
// reading the owner and acting on it in which a new owner can hold the path. Nothing here waits on a person or
// blocks a compaction: a reader that cannot take a claim gets an "unknown" answer and restores as before (JSONL rebuild), and a
// pass that cannot take a lock skips that packet.
//
// A failed inspection is never "nothing to claim": an unreadable job folder, record or claim is "unknown" (the reader rebuilds
// from the transcript; the packet is not removed). Only a job folder that does not exist, or a marker the hook never gave a
// build, is established absence.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const LOCK_WAIT_MS = 1000;
// The key the PreCompact hook falls back to when it can't name the session: nothing can say whose packets these are.
const UNCLEAR_SESSION = "unknown-session";

const RESULT = /^(.+)\.([0-9A-Za-z-]+)\.result\.json$/;
const JOBFILE = /^(.+)\.([0-9A-Za-z-]+)\.job\.json$/;
const KEEP = /^(.+)\.([0-9A-Za-z-]+)\.keep\.json$/;
const CLAIM = /^(.+)\.([0-9A-Za-z-]+)\.claim\.([0-9A-Za-z-]+)\.json$/;

function nowIso(explicit) {
  if (typeof explicit === "string" && explicit) return explicit;
  const injected = process.env.OPENRIG_TEST_CLOCK_NOW;
  return typeof injected === "string" && injected.trim() ? injected : new Date().toISOString();
}

function jobsDir(home) { return path.join(home, "compaction", "packet-jobs"); }
function base(home, session, jobId) { return path.join(jobsDir(home), `${session}.${jobId}`); }

// A file that is not there is null. One that is there and cannot be read or parsed throws: callers decide what that means
// (a claim or a removal treats it as unknown), and none may mistake it for "no record".
function readJson(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse(text);
}

function listDir(dir) {
  try { return fs.readdirSync(dir); } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return [];
    throw error;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The lock folder is built beside its place with its owner's name already inside, then renamed into place: it either exists
// complete or does not exist, so no lock is ever without an owner. The owner is a process id plus its start time (so a reused
// id is not mistaken for the owner). The caller waits a moment for a live owner to finish, then skips or answers "unknown".
// A lock left by a process that died inside it stays until a person removes its folder; that one packet is then kept.
function processStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || null;
  } catch { return null; }
}

function readOwner(lockPath) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lockPath, "owner.json"), "utf8"));
    return owner && typeof owner.token === "string" && Number.isInteger(owner.pid) ? owner : null;
  } catch { return null; }
}

function ownerIsGone(owner) {
  if (!owner) return false;
  try { process.kill(owner.pid, 0); } catch (error) { return !!error && error.code === "ESRCH"; }
  if (owner.startedAt) { const now = processStart(owner.pid); if (now && now !== owner.startedAt) return true; }
  return false;
}

function acquireLock(lockPath) {
  const token = crypto.randomUUID();
  const staging = `${lockPath}.new.${process.pid}.${token.slice(0, 8)}`;
  fs.mkdirSync(staging);
  try {
    fs.writeFileSync(path.join(staging, "owner.json"), JSON.stringify({ version: 1, token, pid: process.pid, startedAt: processStart(process.pid) }));
    fs.renameSync(staging, lockPath);
    return token;
  } catch (error) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* left for the tmp sweep */ }
    if (error && (error.code === "EEXIST" || error.code === "ENOTEMPTY")) return null;
    throw error;
  }
}

function releaseLock(lockPath, token) {
  const owner = readOwner(lockPath);
  if (!owner || owner.token !== token) return;
  const away = `${lockPath}.done.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
  try { fs.renameSync(lockPath, away); fs.rmSync(away, { recursive: true, force: true }); } catch { /* already gone */ }
}

function withLock(lockPath, fn) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  let token = null;
  for (;;) {
    token = acquireLock(lockPath);
    if (token) break;
    // Nothing to wait for when the owner is gone: only a person clears that lock, and waiting would not change it.
    if (Date.now() >= deadline || ownerIsGone(readOwner(lockPath))) { const busy = new Error("lock busy"); busy.code = "LOCK_BUSY"; throw busy; }
    sleep(10);
  }
  try { return fn(); } finally { releaseLock(lockPath, token); }
}

function lockPathOf(home, session, jobId) { return `${base(home, session, jobId)}.lock`; }

// A claim that cannot be read throws: the packet it may hold is never treated as unheld.
function listClaims(home, session, jobId) {
  const prefix = `${session}.${jobId}.claim.`;
  const names = listDir(jobsDir(home)).filter((n) => n.startsWith(prefix) && n.endsWith(".json"));
  return names.map((n) => ({ file: path.join(jobsDir(home), n), data: readJson(path.join(jobsDir(home), n)) }))
    .filter((c) => c.data && typeof c.data === "object");
}

// What the finisher recorded: a build's result is the packet's identity. Usable = built ok, published, and its folder is there.
// A reader can be handed a build that finished before the sentinel named it (published false: the bridge still delivers the
// current build's own result), so claiming accepts it; only the removable set insists on a published build.
function readUsable(home, session, jobId, { requirePublished = true } = {}) {
  const result = readJson(`${base(home, session, jobId)}.result.json`);
  if (!result || result.jobId !== jobId) return { usable: false, reason: "no-packet" };
  if (result.ok !== true) return { usable: false, reason: "build-failed" };
  if (requirePublished && result.published !== true) return { usable: false, reason: "not-published" };
  if (typeof result.outputDir !== "string" || !result.outputDir) return { usable: false, reason: "no-packet" };
  let stat;
  try { stat = fs.lstatSync(result.outputDir); } catch { return { usable: false, reason: "no-packet" }; }
  if (!stat.isDirectory()) return { usable: false, reason: "no-packet" };
  return { usable: true, result, outputDir: result.outputDir };
}

function isUnavailable(home, session, jobId) {
  return fs.existsSync(`${base(home, session, jobId)}.unavailable.json`);
}

// --- reader claims -------------------------------------------------------------------------------------------------------

// A reader asks for a claim on the exact packet before its path goes into a restore request. The same attempt, occupant and
// reader asking again (a retry) gets its claim back; any other gets its own. A refusal says why, and the reader goes on without
// the packet (the current one, or the transcript rebuild): `unavailable` (cleanup took it), `no-packet`, `not-published`,
// `build-failed`, or `unknown` (the claim could not be recorded: the answer is "can't tell", never "no").
function claimPacket({ home, session, jobId, attemptId = null, occupant, reader, now }) {
  try {
    if (!home || !fs.existsSync(home)) return { ok: false, reason: "unknown" };
    if (isUnavailable(home, session, jobId)) return { ok: false, reason: "unavailable" };
    const first = readUsable(home, session, jobId, { requirePublished: false });
    if (!first.usable) return { ok: false, reason: first.reason };
    return withLock(lockPathOf(home, session, jobId), () => {
      if (isUnavailable(home, session, jobId)) return { ok: false, reason: "unavailable" };
      const again = readUsable(home, session, jobId, { requirePublished: false });
      if (!again.usable) return { ok: false, reason: again.reason };
      for (const existing of listClaims(home, session, jobId)) {
        const c = existing.data;
        if (c.disposition === "open" && (c.attemptId ?? null) === (attemptId ?? null) && c.occupant === occupant && c.reader === reader) {
          return { ok: true, claimId: c.claimId, reused: true, outputDir: again.outputDir, session, jobId };
        }
      }
      const claimId = crypto.randomUUID();
      const record = {
        version: 1, claimId, session, jobId, attemptId: attemptId ?? null, occupant, reader,
        outputDir: again.outputDir, createdAt: nowIso(now), disposition: "open", releasedAt: null,
      };
      fs.writeFileSync(`${base(home, session, jobId)}.claim.${claimId}.json`, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
      return { ok: true, claimId, reused: false, outputDir: again.outputDir, session, jobId };
    });
  } catch {
    return { ok: false, reason: "unknown" };
  }
}

// A marker the PreCompact hook wrote names its build (jobId); the build's own result file carries the session key it was filed
// under, whatever key the reading event would compute. A marker with no build (manual, older) returns null: never claimed.
function claimForMarker({ home, marker, attemptId = null, occupant, reader, now }) {
  const jobId = marker && typeof marker.jobId === "string" && /^[0-9A-Za-z-]+$/.test(marker.jobId) ? marker.jobId : null;
  if (!jobId) return null;
  // The marker names a build: from here on, anything but a claim is an answer that keeps the packet path out of the request.
  let names;
  try { names = listDir(jobsDir(home)); } catch { return { ok: false, reason: "unknown" }; }
  const tail = `.${jobId}.result.json`;
  const name = names.find((n) => n.endsWith(tail));
  if (!name) return { ok: false, reason: names.some((n) => n.endsWith(`.${jobId}.job.json`)) ? "unknown" : "no-packet" };
  return claimPacket({ home, session: name.slice(0, -tail.length), jobId, attemptId, occupant, reader, now });
}

// With no marker, the newest published packet of the session is the one an agent would be sent looking for.
function claimLatest({ home, session, attemptId = null, occupant, reader, now }) {
  let all;
  try { all = scan(home)[session] || []; } catch { return { ok: false, reason: "unknown" }; }
  // A record that cannot be read could be the newest one: then nothing can be said about which packet to hand out.
  if (all.some((p) => p.unreadable)) return { ok: false, reason: "unknown" };
  const newest = all.filter((p) => p.usable && !p.unavailable).sort((a, b) => (orderKey(b) > orderKey(a) ? 1 : -1))[0];
  if (!newest) return { ok: false, reason: "no-packet" };
  return claimPacket({ home, session, jobId: newest.jobId, attemptId, occupant, reader, now });
}

function shellWord(value) { return `'${String(value).split("'").join("'\\''")}'`; }

// What a reader runs after its last read of the packet and its post-restore audit.
function releaseCommand(claim) {
  return ["rig compaction-packets release", "--session", shellWord(claim.session), "--job", shellWord(claim.jobId),
    "--claim", shellWord(claim.claimId), "--attempt", shellWord(claim.attemptId ?? ""), "--occupant", shellWord(claim.occupant)].join(" ");
}

// The reader ends its use after its final packet lookup and its post-restore audit. Only the attempt and occupant the claim was
// taken for can release it; anything else (a delivered marker, a finished job, a restore note) leaves it open.
function releaseClaim({ home, session, jobId, claimId, attemptId = null, occupant, now }) {
  try {
    return withLock(lockPathOf(home, session, jobId), () => {
      const found = listClaims(home, session, jobId).find((c) => c.data.claimId === claimId);
      if (!found) return { ok: false, reason: "not-found" };
      if ((found.data.attemptId ?? null) !== (attemptId ?? null) || found.data.occupant !== occupant) return { ok: false, reason: "mismatch" };
      if (found.data.disposition === "released") return { ok: true, already: true };
      writeJsonAtomic(found.file, { ...found.data, disposition: "released", releasedAt: nowIso(now) });
      return { ok: true };
    });
  } catch {
    return { ok: false, reason: "unknown" };
  }
}

// --- keep reasons --------------------------------------------------------------------------------------------------------

// Written by the finisher when it publishes a packet. A packet is "latest-usable" until a NEWER packet of the same session has
// its own keep reason on disk; the newer record is written first and the older one is marked superseded afterwards, so there is
// no instant at which a session has no packet with a durable reason to be kept. Being the newest at one instant is never enough.
function recordKeep({ home, session, jobId, now }) {
  try {
    const usable = readUsable(home, session, jobId);
    if (!usable.usable) return { ok: false, reason: usable.reason };
    const mine = { version: 1, session, jobId, reason: "latest-usable", at: nowIso(now), endedAt: usable.result.endedAt || null, supersededBy: null };
    const myFile = `${base(home, session, jobId)}.keep.json`;
    const others = listKeeps(home, session).filter((k) => k.jobId !== jobId);
    const newer = others.find((k) => isNewer(k, mine));
    if (newer) mine.supersededBy = newer.jobId;
    writeJsonAtomic(myFile, mine);
    for (const k of others) {
      if (k.supersededBy || !isNewer(mine, k)) continue;
      writeJsonAtomic(`${base(home, session, k.jobId)}.keep.json`, { ...k, supersededBy: jobId });
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "unknown" };
  }
}

function listKeeps(home, session) {
  const names = listDir(jobsDir(home));
  const out = [];
  for (const n of names) {
    const m = KEEP.exec(n);
    if (!m || m[1] !== session) continue;
    const data = readJson(path.join(jobsDir(home), n));
    if (data && typeof data === "object" && data.jobId === m[2]) out.push(data);
  }
  return out;
}

function orderKey(k) { return `${k.endedAt || k.at || ""}\u0000${k.jobId}`; }
function isNewer(a, b) { return orderKey(a) > orderKey(b); }

// --- the count limit: preview and apply ----------------------------------------------------------------------------------

function limitOf(input) {
  const limit = input && input.limit;
  return Number.isInteger(limit) && limit >= 1 ? limit : null;
}

// Everything the automatic hook recorded, grouped by session, newest first. A session whose key the hook could not name is not
// grouped with any other and none of its packets is ever eligible.
function scan(home) {
  const sessions = new Map();
  const names = listDir(jobsDir(home));
  const ensure = (s) => { if (!sessions.has(s)) sessions.set(s, new Map()); return sessions.get(s); };
  for (const n of names) {
    let m = RESULT.exec(n);
    if (m) { ensure(m[1]).set(m[2], { ...(ensure(m[1]).get(m[2]) || {}), session: m[1], jobId: m[2], hasResult: true }); continue; }
    m = JOBFILE.exec(n);
    if (m) { ensure(m[1]).set(m[2], { ...(ensure(m[1]).get(m[2]) || {}), session: m[1], jobId: m[2], hasJob: true }); }
  }
  const packets = {};
  for (const [session, jobs] of sessions) {
    const list = [];
    for (const job of jobs.values()) {
      let u;
      let keep;
      try {
        u = readUsable(home, session, job.jobId);
        keep = readJson(`${base(home, session, job.jobId)}.keep.json`);
      } catch {
        // A record that cannot be read: never selectable, never ignored.
        list.push({ session, jobId: job.jobId, hasResult: !!job.hasResult, hasJob: !!job.hasJob, usable: false, why: "unreadable", unreadable: true,
          outputDir: null, endedAt: "", keep: null, unavailable: isUnavailable(home, session, job.jobId) });
        continue;
      }
      list.push({
        session, jobId: job.jobId, hasResult: !!job.hasResult, hasJob: !!job.hasJob, usable: u.usable, why: u.usable ? null : u.reason,
        outputDir: u.usable ? u.outputDir : null, endedAt: u.usable ? (u.result.endedAt || "") : "",
        keep: keep && typeof keep === "object" ? keep : null, unavailable: isUnavailable(home, session, job.jobId),
      });
    }
    packets[session] = list;
  }
  return packets;
}

function dirBytes(dir) {
  let total = 0;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(p);
      else { try { total += fs.lstatSync(p).size; } catch { /* gone */ } }
    }
  };
  walk(dir);
  return total;
}

function openClaims(home, session, jobId) {
  return listClaims(home, session, jobId).filter((c) => c.data.disposition === "open");
}

// For the decision to remove: claims that cannot be read count as held.
function heldBy(home, session, jobId) {
  try { return openClaims(home, session, jobId).length ? "open-claim" : null; } catch { return "claims-unreadable"; }
}

// The packets of one session sorted newest first, each with the reasons it is kept (empty = removable if the count says so).
function judge(home, session, list) {
  const usable = list.filter((p) => p.usable && !p.unavailable).sort((a, b) => (orderKey(b) > orderKey(a) ? 1 : -1));
  const kept = [];
  const candidates = [];
  for (const p of list) {
    if (p.usable && !p.unavailable) continue;
    if (p.unavailable) kept.push({ jobId: p.jobId, reason: "marked-unavailable" });
    else if (p.unreadable) kept.push({ jobId: p.jobId, reason: "record-unreadable" });
    else if (!p.hasResult && p.hasJob) kept.push({ jobId: p.jobId, reason: "build-in-progress" });
    else kept.push({ jobId: p.jobId, reason: p.why === "not-published" ? "build-in-progress" : "incomplete-or-failed" });
  }
  usable.forEach((p, index) => {
    const reasons = [];
    if (session === UNCLEAR_SESSION) reasons.push("session-unclear");
    if (!p.keep) reasons.push("no-keep-reason-recorded");
    else if (!p.keep.supersededBy) reasons.push("latest-usable");
    if (index === 0 && !reasons.includes("latest-usable")) reasons.push("newest-in-session");
    const held = heldBy(home, session, p.jobId);
    if (held) reasons.push(held);
    if (reasons.length) kept.push(...reasons.map((reason) => ({ jobId: p.jobId, reason })));
    else candidates.push(p);
  });
  return { usable, kept, candidates };
}

function bounded(sessionPackets, limit) {
  // The oldest packets beyond the newest `limit` (usable ones only) are the ones the count asks to remove.
  return sessionPackets.usable.slice(limit).map((p) => p.jobId);
}

function preview({ home, limit } = {}) {
  const n = limitOf({ limit });
  const packets = scan(home);
  const roots = new Set();
  const known = new Set();
  const sessions = {};
  let eligibleCount = 0;
  let eligibleBytes = 0;
  for (const [session, list] of Object.entries(packets)) {
    for (const p of list) if (p.outputDir) { roots.add(path.dirname(p.outputDir)); known.add(p.outputDir); }
    const j = judge(home, session, list);
    const beyond = n ? new Set(bounded(j, n)) : new Set();
    const eligible = n ? j.candidates.filter((p) => beyond.has(p.jobId)).map((p) => ({ jobId: p.jobId, bytes: dirBytes(p.outputDir) })) : [];
    const remaining = j.usable.length - eligible.length;
    sessions[session] = { eligible, kept: j.kept, overLimit: !!n && remaining > n };
    eligibleCount += eligible.length;
    eligibleBytes += eligible.reduce((sum, e) => sum + e.bytes, 0);
  }
  const notCovered = [];
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(root, e.name);
      if (!known.has(p)) notCovered.push({ path: p, reason: "not made by the automatic PreCompact hook (a manual export or an older packet): left to its owner" });
    }
  }
  return { enabled: !!n, limit: n, roots: [...roots].sort(), eligibleCount, eligibleBytes, bytesKind: "file-size", sessions, notCovered };
}

// The removal itself: under the packet's lock, everything is read again, the packet is marked unavailable, and only then is its
// folder removed. A claim that landed after the preview wins (the packet is skipped); a pass that wins turns later readers away.
function removeOne(home, p, rootsCovered) {
  try {
    return withLock(lockPathOf(home, p.session, p.jobId), () => {
      const now = readUsable(home, p.session, p.jobId);
      if (!now.usable) return { skipped: "changed" };
      if (now.outputDir !== p.outputDir) return { skipped: "changed" };
      if (isUnavailable(home, p.session, p.jobId)) return { skipped: "changed" };
      const keep = readJson(`${base(home, p.session, p.jobId)}.keep.json`);
      if (!keep || !keep.supersededBy) return { skipped: "no-keep-reason-recorded" };
      const held = heldBy(home, p.session, p.jobId);
      if (held) return { skipped: held };
      let real;
      try { real = fs.realpathSync(p.outputDir); } catch { return { skipped: "changed" }; }
      if (real !== p.outputDir || !rootsCovered.has(path.dirname(real))) return { skipped: "outside-covered-root" };
      writeJsonAtomic(`${base(home, p.session, p.jobId)}.unavailable.json`, { version: 1, session: p.session, jobId: p.jobId, outputDir: p.outputDir, at: nowIso() });
      try { fs.rmSync(p.outputDir, { recursive: true, force: true }); } catch { return { skipped: "remove-failed" }; }
      return { removed: true };
    });
  } catch (error) {
    return { skipped: error && error.code === "LOCK_BUSY" ? "lock-busy" : "unknown" };
  }
}

function apply({ home, limit } = {}) {
  const n = limitOf({ limit });
  const result = { removed: [], skipped: [], overLimit: [] };
  if (!n) return result;
  const packets = scan(home);
  const rootsCovered = new Set();
  for (const list of Object.values(packets)) for (const p of list) if (p.outputDir) rootsCovered.add(path.dirname(p.outputDir));
  for (const [session, list] of Object.entries(packets)) {
    if (session === UNCLEAR_SESSION) continue;
    const j = judge(home, session, list);
    const beyond = new Set(bounded(j, n));
    // The statically removable ones, plus the ones a reader holds right now: the recheck under the lock decides, and says why.
    const wanted = j.usable.filter((p) => beyond.has(p.jobId) && p.keep && p.keep.supersededBy).reverse();
    for (const p of wanted) {
      const outcome = removeOne(home, p, rootsCovered);
      if (outcome.removed) result.removed.push({ session, jobId: p.jobId });
      else result.skipped.push({ session, jobId: p.jobId, reason: outcome.skipped });
    }
    let left = [];
    try { left = scan(home)[session] || []; } catch { result.overLimit.push(session); continue; }
    if (left.filter((p) => p.usable && !p.unavailable).length > n) result.overLimit.push(session);
  }
  return result;
}

// `_lockForTests` is for the owner-aware lock's own tests only.
module.exports = { claimPacket, claimForMarker, claimLatest, releaseCommand, releaseClaim, recordKeep, preview, apply, UNCLEAR_SESSION, _lockForTests: { withLock } };
