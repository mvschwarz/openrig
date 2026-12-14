// Generated from packages/daemon/asset-sources. Do not edit.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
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
    if (typeof explicit === "string" && explicit)
        return explicit;
    const injected = process.env.OPENRIG_TEST_CLOCK_NOW;
    return typeof injected === "string" && injected.trim() ? injected : new Date().toISOString();
}
// The writer's grammar: a build's jobId is a UUID (letters, digits, dashes); a session key is the seat's name with every other
// character replaced. Anything else is not an identity this module will build a path from.
const JOB_ID = /^[0-9A-Za-z-]+$/;
const SESSION_KEY = /^[A-Za-z0-9_.@-]+$/;
function validIdentity(session, jobId) {
    return typeof session === "string" && typeof jobId === "string" && SESSION_KEY.test(session) && JOB_ID.test(jobId);
}
function jobsDir(home) { return path.join(home, "compaction", "packet-jobs"); }
function base(home, session, jobId) {
    const target = path.join(jobsDir(home), `${session}.${jobId}`);
    // Defence in depth: whatever the names were, the record paths derived from them are files directly in the jobs folder.
    if (path.dirname(target) !== path.join(jobsDir(home)))
        throw new Error("identity outside the jobs folder");
    return target;
}
// A file that is not there is null. One that is there and cannot be read or parsed throws: callers decide what that means
// (a claim or a removal treats it as unknown), and none may mistake it for "no record".
function readJson(file) {
    let text;
    try {
        text = fs.readFileSync(file, "utf8");
    }
    catch (error) {
        if (error && error.code === "ENOENT")
            return null;
        throw error;
    }
    return JSON.parse(text);
}
function listDir(dir) {
    try {
        return fs.readdirSync(dir);
    }
    catch (error) {
        if (error && (error.code === "ENOENT" || error.code === "ENOTDIR"))
            return [];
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
    }
    catch {
        return null;
    }
}
function readOwner(lockPath) {
    try {
        const owner = JSON.parse(fs.readFileSync(path.join(lockPath, "owner.json"), "utf8"));
        return owner && typeof owner.token === "string" && Number.isInteger(owner.pid) ? owner : null;
    }
    catch {
        return null;
    }
}
function ownerIsGone(owner) {
    if (!owner)
        return false;
    try {
        process.kill(owner.pid, 0);
    }
    catch (error) {
        return !!error && error.code === "ESRCH";
    }
    if (owner.startedAt) {
        const now = processStart(owner.pid);
        if (now && now !== owner.startedAt)
            return true;
    }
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
    }
    catch (error) {
        try {
            fs.rmSync(staging, { recursive: true, force: true });
        }
        catch { /* left for the tmp sweep */ }
        if (error && (error.code === "EEXIST" || error.code === "ENOTEMPTY"))
            return null;
        throw error;
    }
}
function releaseLock(lockPath, token) {
    const owner = readOwner(lockPath);
    if (!owner || owner.token !== token)
        return;
    const away = `${lockPath}.done.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
    try {
        fs.renameSync(lockPath, away);
        fs.rmSync(away, { recursive: true, force: true });
    }
    catch { /* already gone */ }
}
function withLock(lockPath, fn) {
    const deadline = Date.now() + LOCK_WAIT_MS;
    let token = null;
    for (;;) {
        token = acquireLock(lockPath);
        if (token)
            break;
        // Nothing to wait for when the owner is gone: only a person clears that lock, and waiting would not change it.
        if (Date.now() >= deadline || ownerIsGone(readOwner(lockPath))) {
            const busy = new Error("lock busy");
            busy.code = "LOCK_BUSY";
            throw busy;
        }
        sleep(10);
    }
    try {
        return fn();
    }
    finally {
        releaseLock(lockPath, token);
    }
}
function lockPathOf(home, session, jobId) { return `${base(home, session, jobId)}.lock`; }
// A claim that cannot be read throws: the packet it may hold is never treated as unheld.
function listClaims(home, session, jobId) {
    const prefix = `${session}.${jobId}.claim.`;
    const names = listDir(jobsDir(home)).filter((n) => n.startsWith(prefix) && n.endsWith(".json"));
    return names.map((n) => ({ file: path.join(jobsDir(home), n), data: readJson(path.join(jobsDir(home), n)) }))
        .filter((c) => c.data && typeof c.data === "object");
}
// The files the writer publishes before its completion file (writeOutputs in the PreCompact writer script): a packet is complete
// only when every one of them is there.
const PACKET_FILES = ["transcript.txt", "transcript-narrative.txt", "touched-files.md", "restore-instructions.md"];
// The writer's completion file, written last: a folder without it, or with one that belongs to another session, is not a packet,
// and neither is one that lacks a file the writer publishes before it. Returns { summary } for a complete packet, { reason } for
// one that is not. A file that cannot be read (not "not there", not half-written JSON) throws: that is "unknown", never "incomplete".
function inspectPacket(result) {
    // Every file is looked at before any answer: a file that is missing (or a summary that is missing or unfinished) makes the
    // folder "not a packet", but one that is there and cannot be read is a failed inspection (it throws), and nothing earlier in
    // the folder may hide it.
    let missing = false;
    for (const name of PACKET_FILES) {
        const file = path.join(result.outputDir, name);
        let stat;
        try {
            stat = fs.statSync(file);
        }
        catch (error) {
            if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
                missing = true;
                continue;
            }
            throw error;
        }
        if (!stat.isFile()) {
            missing = true;
            continue;
        }
        fs.accessSync(file, fs.constants.R_OK); // present but unreadable: a failed inspection (throws), never "complete"
    }
    let summary;
    try {
        summary = readJson(path.join(result.outputDir, "restore-summary.json"));
    }
    catch (error) {
        if (!(error instanceof SyntaxError))
            throw error;
        return { reason: "incomplete-packet" };
    }
    if (!summary || typeof summary !== "object" || Array.isArray(summary))
        return { reason: "incomplete-packet" };
    if (!Number.isInteger(summary.records) || summary.records < 0
        || !(summary.sessionId === null || typeof summary.sessionId === "string"))
        return { reason: "incomplete-packet" };
    const expected = result.marker && typeof result.marker === "object" ? result.marker.sessionId : null;
    if (typeof expected === "string" && expected && summary.sessionId !== expected)
        return { reason: "wrong-session-summary" };
    if (missing)
        return { reason: "incomplete-packet" };
    return { summary };
}
// What the finisher recorded: a build's result is the packet's identity. Usable = built ok, published, and its folder is there
// and complete.
// A reader can be handed a build that finished before the sentinel named it (published false: the bridge still delivers the
// current build's own result), so claiming accepts it; only the removable set insists on a published build.
function readUsable(home, session, jobId, { requirePublished = true } = {}) {
    const result = readJson(`${base(home, session, jobId)}.result.json`);
    if (!result || result.jobId !== jobId)
        return { usable: false, reason: "no-packet" };
    const recorded = typeof result.outputDir === "string" && result.outputDir ? { recorded: true, outputDir: result.outputDir } : {};
    if (result.ok !== true)
        return { usable: false, reason: "build-failed" };
    if (requirePublished && result.published !== true)
        return { usable: false, reason: "not-published", ...recorded };
    if (typeof result.outputDir !== "string" || !result.outputDir)
        return { usable: false, reason: "no-packet" };
    // From here the build recorded a folder (`recorded`), whatever has happened to it since: a moved or removed folder is "no packet"
    // to a reader, but the session still has a packet on record, which is not the same as a session that never had one.
    let stat;
    try {
        stat = fs.lstatSync(result.outputDir);
    }
    catch (error) {
        // Only "not there" means absent; any other error is a failed inspection (EACCES and the like): unknown, never "no packet".
        if (error && (error.code === "ENOENT" || error.code === "ENOTDIR"))
            return { usable: false, reason: "no-packet", ...recorded };
        throw error;
    }
    if (!stat.isDirectory())
        return { usable: false, reason: "no-packet", ...recorded };
    const inspected = inspectPacket(result);
    if (inspected.reason)
        return { usable: false, reason: inspected.reason, ...recorded };
    return { usable: true, result, outputDir: result.outputDir, summary: inspected.summary };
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
    if (!validIdentity(session, jobId))
        return { ok: false, reason: "invalid-identity" };
    try {
        if (!home || !fs.existsSync(home))
            return { ok: false, reason: "unknown" };
        if (isUnavailable(home, session, jobId))
            return { ok: false, reason: "unavailable" };
        const first = readUsable(home, session, jobId, { requirePublished: false });
        if (!first.usable)
            return { ok: false, reason: first.reason };
        return withLock(lockPathOf(home, session, jobId), () => {
            if (isUnavailable(home, session, jobId))
                return { ok: false, reason: "unavailable" };
            const again = readUsable(home, session, jobId, { requirePublished: false });
            if (!again.usable)
                return { ok: false, reason: again.reason };
            for (const existing of listClaims(home, session, jobId)) {
                const c = existing.data;
                if (typeof attemptId === "string" && attemptId && c.disposition === "open" && c.attemptId === attemptId && c.occupant === occupant && c.reader === reader) {
                    return { ok: true, claimId: c.claimId, reused: true, outputDir: again.outputDir, session, jobId };
                }
            }
            const claimId = crypto.randomUUID();
            const record = {
                version: 1, claimId, session, jobId, attemptId: attemptId ?? null, occupant, reader,
                outputDir: again.outputDir, createdAt: nowIso(now), disposition: "open", releasedAt: null,
            };
            // Written whole and renamed into place: a write cut short leaves only a .tmp file, which listClaims never reads (it takes names ending
            // in .json), not a malformed claim that would make every later claim of this packet read "unknown". The claim id is a fresh UUID under
            // the job lock, so the exclusive flag was not what protected the name.
            writeJsonAtomic(`${base(home, session, jobId)}.claim.${claimId}.json`, record);
            return { ok: true, claimId, reused: false, outputDir: again.outputDir, session, jobId };
        });
    }
    catch {
        return { ok: false, reason: "unknown" };
    }
}
// A marker the PreCompact hook wrote names its build (jobId); the build's own result file carries the session key it was filed
// under, whatever key the reading event would compute. A marker with no build (manual, older) returns null: never claimed.
function claimForMarker({ home, marker, attemptId = null, occupant, reader, now }) {
    const jobId = marker && typeof marker.jobId === "string" && /^[0-9A-Za-z-]+$/.test(marker.jobId) ? marker.jobId : null;
    if (!jobId)
        return null;
    // The marker names a build: from here on, anything but a claim is an answer that keeps the packet path out of the request.
    let names;
    try {
        names = listDir(jobsDir(home));
    }
    catch {
        return { ok: false, reason: "unknown" };
    }
    const tail = `.${jobId}.result.json`;
    const name = names.find((n) => n.endsWith(tail));
    if (!name)
        return { ok: false, reason: names.some((n) => n.endsWith(`.${jobId}.job.json`)) ? "unknown" : "no-packet" };
    return claimPacket({ home, session: name.slice(0, -tail.length), jobId, attemptId, occupant, reader, now });
}
// With no marker, the newest published packet of the session is the one an agent would be sent looking for.
function claimLatest({ home, session, attemptId = null, occupant, reader, now }) {
    let all;
    try {
        all = scan(home, session)[session] || [];
    }
    catch {
        return { ok: false, reason: "unknown" };
    }
    // A record that cannot be read could be the newest one: then nothing can be said about which packet to hand out.
    if (all.some((p) => p.unreadable))
        return { ok: false, reason: "unknown" };
    const newest = all.filter((p) => p.usable && !p.unavailable).sort((a, b) => (orderKey(b) > orderKey(a) ? 1 : -1))[0];
    // Established absence is a session with no packet folder on record (none, or only builds that failed). A recorded folder that
    // cannot be claimed (an incomplete one, one from another session, an unpublished one, one a cleanup removed) is not absence:
    // the reader is told to rebuild, not left to go looking for it.
    if (!newest) {
        const recordedFolder = all.some((p) => p.unavailable || p.recorded || p.why === "not-published" || (p.hasJob && !p.hasResult));
        return { ok: false, reason: recordedFolder ? "no-claimable-packet" : "no-packet" };
    }
    const got = claimPacket({ home, session, jobId: newest.jobId, attemptId, occupant, reader, now });
    // The scan selected a recorded packet: if its exact claim now finds no packet (the folder moved between the scan and the claim),
    // that is a recorded packet that cannot be claimed, not a session that never had one.
    return !got.ok && got.reason === "no-packet" ? { ok: false, reason: "no-claimable-packet" } : got;
}
// A later lookup by exact job and session (a restore map, a note or a quoted path pointing at a packet): it takes a fresh claim
// before anything is read, or says the packet is not available and what the same-session rebuild has. The agent that gets a
// refusal reports a partial recovery when the rebuild has no source either.
function lookupPacket({ home, session, jobId, attemptId = null, occupant, reader = "lookup", now }) {
    if (!validIdentity(session, jobId))
        return { ok: false, reason: "invalid-identity", rebuild: { available: false, reason: "invalid-identity" } };
    const got = claimPacket({ home, session, jobId, attemptId, occupant, reader, now });
    if (got.ok) {
        return { ...got, release: releaseCommand({ session, jobId, claimId: got.claimId, attemptId, occupant }) };
    }
    return { ok: false, reason: got.reason, rebuild: rebuildSource(home, session, jobId) };
}
// The transcript the packet was built from, as the build recorded it at publish time (path, session id, size or covered range).
// "Available" means it was opened and read, it names the same session, and it is at least as long as what the packet read. A
// record that cannot say one of those things is a partial recovery with its reason, never a rebuild source by name and size alone.
function rebuildSource(home, session, jobId) {
    let keep = null;
    try {
        keep = readJson(`${base(home, session, jobId)}.keep.json`);
    }
    catch {
        keep = null;
    }
    const transcriptPath = keep && typeof keep.transcriptPath === "string" && keep.transcriptPath ? keep.transcriptPath : null;
    if (!transcriptPath)
        return { available: false, reason: "transcript-unknown" };
    const sessionId = typeof keep.sessionId === "string" && keep.sessionId ? keep.sessionId : null;
    if (!sessionId)
        return { available: false, reason: "identity-unknown", transcriptPath };
    const cov = keep.coverage;
    const covered = Number.isInteger(keep.untilByte) ? keep.untilByte
        : cov && Number.isFinite(cov.fromByte) && Number.isFinite(cov.bytes) ? cov.fromByte + cov.bytes : null;
    if (covered === null)
        return { available: false, reason: "coverage-unknown", transcriptPath };
    let fd;
    try {
        // A path that is not a regular file (a FIFO would block the open) is looked at before it is opened.
        const before = fs.statSync(transcriptPath);
        if (!before.isFile())
            return { available: false, reason: "transcript-missing", transcriptPath };
        fd = fs.openSync(transcriptPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size === 0)
            return { available: false, reason: "transcript-missing", transcriptPath };
        if (stat.size < covered)
            return { available: false, reason: "transcript-shorter-than-packet", transcriptPath };
        const buffer = Buffer.alloc(Math.min(stat.size, 65536));
        const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
        const lines = buffer.toString("utf8", 0, read).split("\n");
        if (read === buffer.length && stat.size > read)
            lines.pop(); // the last line of a partial read may be cut
        for (const line of lines) {
            let record;
            try {
                record = JSON.parse(line);
            }
            catch {
                continue;
            }
            const named = record && typeof record === "object" ? (record.sessionId || record.session_id) : null;
            if (typeof named === "string" && named) {
                return named === sessionId
                    ? { available: true, transcriptPath }
                    : { available: false, reason: "transcript-other-session", transcriptPath };
            }
        }
        return { available: false, reason: "identity-unconfirmed", transcriptPath };
    }
    catch (error) {
        return { available: false, reason: error && error.code === "ENOENT" ? "transcript-missing" : "transcript-unreadable", transcriptPath };
    }
    finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            }
            catch { /* closed */ }
        }
    }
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
    if (!validIdentity(session, jobId))
        return { ok: false, reason: "invalid-identity" };
    try {
        return withLock(lockPathOf(home, session, jobId), () => {
            const found = listClaims(home, session, jobId).find((c) => c.data.claimId === claimId);
            if (!found)
                return { ok: false, reason: "not-found" };
            if ((found.data.attemptId ?? null) !== (attemptId ?? null) || found.data.occupant !== occupant)
                return { ok: false, reason: "mismatch" };
            if (found.data.disposition === "released")
                return { ok: true, already: true };
            writeJsonAtomic(found.file, { ...found.data, disposition: "released", releasedAt: nowIso(now) });
            return { ok: true };
        });
    }
    catch {
        return { ok: false, reason: "unknown" };
    }
}
// --- keep reasons --------------------------------------------------------------------------------------------------------
// Written by the finisher when it publishes a packet. A packet is "latest-usable" until a NEWER packet of the same session has
// its own keep reason on disk; the newer record is written first and the older one is marked superseded afterwards, so there is
// no instant at which a session has no packet with a durable reason to be kept. Being the newest at one instant is never enough.
function recordKeep({ home, session, jobId, now, untilByte = null, transcriptPath = null }) {
    try {
        const usable = readUsable(home, session, jobId);
        if (!usable.usable)
            return { ok: false, reason: usable.reason };
        const marker = usable.result.marker && typeof usable.result.marker === "object" ? usable.result.marker : {};
        const mine = {
            version: 1, session, jobId, reason: "latest-usable", at: nowIso(now), endedAt: usable.result.endedAt || null, supersededBy: null,
            transcriptPath: typeof transcriptPath === "string" && transcriptPath ? transcriptPath
                : typeof marker.transcriptPath === "string" && marker.transcriptPath ? marker.transcriptPath : null,
            // The hook's marker names the session when the payload had it; otherwise the writer's own summary does.
            sessionId: typeof marker.sessionId === "string" && marker.sessionId ? marker.sessionId
                : usable.summary && typeof usable.summary.sessionId === "string" && usable.summary.sessionId ? usable.summary.sessionId : null,
            // The byte limit the writer was given: the packet read the transcript up to here, so a packet built from the whole
            // transcript and one built from its tail both cover it to this offset. (A later size of the file is another observation.)
            untilByte: Number.isInteger(untilByte) && untilByte >= 0 ? untilByte : null,
            coverage: usable.summary && usable.summary.coverage && typeof usable.summary.coverage === "object" ? usable.summary.coverage : null,
        };
        const myFile = `${base(home, session, jobId)}.keep.json`;
        const others = listKeeps(home, session).filter((k) => k.jobId !== jobId);
        const newer = others.find((k) => isNewer(k, mine));
        if (newer)
            mine.supersededBy = newer.jobId;
        writeJsonAtomic(myFile, mine);
        for (const k of others) {
            if (k.supersededBy || !isNewer(mine, k))
                continue;
            writeJsonAtomic(`${base(home, session, k.jobId)}.keep.json`, { ...k, supersededBy: jobId });
        }
        return { ok: true };
    }
    catch {
        return { ok: false, reason: "unknown" };
    }
}
function listKeeps(home, session) {
    const names = listDir(jobsDir(home));
    const out = [];
    for (const n of names) {
        const m = KEEP.exec(n);
        if (!m || m[1] !== session)
            continue;
        const data = readJson(path.join(jobsDir(home), n));
        if (data && typeof data === "object" && data.jobId === m[2])
            out.push(data);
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
function scan(home, onlySession = null) {
    const sessions = new Map();
    const names = listDir(jobsDir(home));
    const ensure = (s) => { if (!sessions.has(s))
        sessions.set(s, new Map()); return sessions.get(s); };
    for (const n of names) {
        let m = RESULT.exec(n);
        if (m && onlySession && m[1] !== onlySession)
            continue;
        if (m) {
            ensure(m[1]).set(m[2], { ...(ensure(m[1]).get(m[2]) || {}), session: m[1], jobId: m[2], hasResult: true });
            continue;
        }
        m = JOBFILE.exec(n);
        if (m && onlySession && m[1] !== onlySession)
            continue;
        if (m) {
            ensure(m[1]).set(m[2], { ...(ensure(m[1]).get(m[2]) || {}), session: m[1], jobId: m[2], hasJob: true });
        }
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
            }
            catch {
                // A record that cannot be read: never selectable, never ignored.
                list.push({ session, jobId: job.jobId, hasResult: !!job.hasResult, hasJob: !!job.hasJob, usable: false, why: "unreadable", unreadable: true,
                    outputDir: null, endedAt: "", keep: null, unavailable: isUnavailable(home, session, job.jobId) });
                continue;
            }
            list.push({
                session, jobId: job.jobId, hasResult: !!job.hasResult, hasJob: !!job.hasJob, usable: u.usable, why: u.usable ? null : u.reason, recorded: !!u.recorded,
                outputDir: u.outputDir || null, endedAt: u.usable ? (u.result.endedAt || "") : "",
                keep: keep && typeof keep === "object" ? keep : null, unavailable: isUnavailable(home, session, job.jobId),
            });
        }
        packets[session] = list;
    }
    // A legacy folder may be referenced by several jobs, even across sessions. Never delete it through one of them.
    const folders = new Map();
    for (const list of Object.values(packets))
        for (const p of list) {
            p.folder = canonicalFolder(p.outputDir);
            if (!p.folder)
                continue;
            const refs = folders.get(p.folder) || [];
            refs.push(p);
            folders.set(p.folder, refs);
        }
    for (const refs of folders.values())
        if (refs.length > 1)
            for (const p of refs)
                p.sharedFolder = true;
    return packets;
}
function canonicalFolder(dir) {
    if (!dir)
        return null;
    try {
        return fs.realpathSync(dir);
    }
    catch {
        return null;
    }
}
function uniqueFolders(packets) {
    const seen = new Set();
    return packets.filter(p => {
        const folder = p.folder || canonicalFolder(p.outputDir);
        if (!folder || seen.has(folder))
            return false;
        seen.add(folder);
        return true;
    });
}
// The file-size total of a folder, and whether it is partial: a folder or file that could not be read is left out of the total
// (a file that vanished meanwhile is simply gone, not partial).
function dirBytes(dir) {
    let total = 0;
    let partial = false;
    const walk = (d) => {
        let entries = [];
        try {
            entries = fs.readdirSync(d, { withFileTypes: true });
        }
        catch {
            partial = true;
            return;
        }
        for (const e of entries) {
            const p = path.join(d, e.name);
            if (e.isSymbolicLink())
                continue;
            if (e.isDirectory())
                walk(p);
            else {
                try {
                    total += fs.lstatSync(p).size;
                }
                catch (error) {
                    if (!error || error.code !== "ENOENT")
                        partial = true;
                }
            }
        }
    };
    walk(dir);
    return { bytes: total, partial };
}
// A claim record as claimPacket writes it (and releaseClaim extends): this packet, this file's id, the reader's identity and a
// creation time. A released disposition also needs its release time to count; anything less is not evidence of a release.
function isClaimRecord(data, claimId, session, jobId) {
    const text = (v) => typeof v === "string" && v.length > 0;
    return !!data && typeof data === "object" && !Array.isArray(data) && data.version === 1
        && data.claimId === claimId && data.session === session && data.jobId === jobId
        && text(data.occupant) && text(data.reader) && (data.attemptId === null || text(data.attemptId)) && text(data.createdAt);
}
// For the decision to remove. Only a recognized released record of this packet ends protection: an open claim holds it, a claim
// file that cannot be read holds it, and so does one that can be read but is not recognized (valid JSON of another shape, a
// missing or unknown disposition, another packet's identity).
function heldBy(home, session, jobId) {
    try {
        const prefix = `${session}.${jobId}.claim.`;
        let open = false;
        let unrecognized = false;
        for (const name of listDir(jobsDir(home))) {
            if (!name.startsWith(prefix) || !name.endsWith(".json"))
                continue;
            const data = readJson(path.join(jobsDir(home), name));
            const shaped = isClaimRecord(data, name.slice(prefix.length, -".json".length), session, jobId);
            if (shaped && data.disposition === "released" && typeof data.releasedAt === "string" && !Number.isNaN(Date.parse(data.releasedAt)))
                continue;
            if (shaped && data.disposition === "open" && data.releasedAt === null)
                open = true;
            else
                unrecognized = true;
        }
        return open ? "open-claim" : unrecognized ? "claim-unrecognized" : null;
    }
    catch {
        return "claims-unreadable";
    }
}
// The packets of one session sorted newest first, each with the reasons it is kept (empty = removable if the count says so).
function judge(home, session, list) {
    const allUsable = list.filter((p) => p.usable && !p.unavailable).sort((a, b) => (orderKey(b) > orderKey(a) ? 1 : -1));
    const usable = uniqueFolders(allUsable);
    const kept = [];
    const candidates = [];
    for (const p of list) {
        if (p.usable && !p.unavailable)
            continue;
        if (p.unavailable)
            kept.push({ jobId: p.jobId, reason: "marked-unavailable" });
        else if (p.unreadable)
            kept.push({ jobId: p.jobId, reason: "record-unreadable" });
        else if (!p.hasResult && p.hasJob)
            kept.push({ jobId: p.jobId, reason: "build-in-progress" });
        else
            kept.push({ jobId: p.jobId, reason: p.why === "not-published" ? "build-in-progress" : "incomplete-or-failed" });
    }
    allUsable.forEach((p, index) => {
        const reasons = [];
        if (p.sharedFolder)
            reasons.push("shared-packet-folder");
        if (session === UNCLEAR_SESSION)
            reasons.push("session-unclear");
        if (!p.keep)
            reasons.push("no-keep-reason-recorded");
        else if (!p.keep.supersededBy)
            reasons.push("latest-usable");
        if (index === 0 && !reasons.includes("latest-usable"))
            reasons.push("newest-in-session");
        const held = heldBy(home, session, p.jobId);
        if (held)
            reasons.push(held);
        if (reasons.length)
            kept.push(...reasons.map((reason) => ({ jobId: p.jobId, reason })));
        else
            candidates.push(p);
    });
    return { usable, kept, candidates };
}
// Covered roots are compared by real path, so a root reached through a symlink (macOS /tmp and /var/folders) still counts, while a
// packet whose own folder resolves anywhere else does not. Preview and removal use this one check, so they agree.
function realRootsOf(packets) {
    const roots = new Set();
    for (const list of Object.values(packets)) {
        for (const p of list)
            if (p.outputDir) {
                try {
                    roots.add(fs.realpathSync(path.dirname(p.outputDir)));
                }
                catch { /* not covered */ }
            }
    }
    return roots;
}
function insideCovered(outputDir, realRoots) {
    try {
        const parent = fs.realpathSync(path.dirname(outputDir));
        return realRoots.has(parent) && fs.realpathSync(outputDir) === path.join(parent, path.basename(outputDir));
    }
    catch {
        return false;
    }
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
    let bytesPartial = false;
    const realRoots = realRootsOf(packets);
    for (const [session, list] of Object.entries(packets)) {
        for (const p of list)
            if (p.outputDir) {
                roots.add(path.dirname(p.outputDir));
                known.add(p.outputDir);
            }
        const j = judge(home, session, list);
        const beyond = n ? new Set(bounded(j, n)) : new Set();
        // The same call apply makes: with a record in this session that cannot be read, nothing here can be shown to have n newer
        // usable packets, so no packet of the session is offered and each says why it is kept.
        const sessionUnknown = list.some((p) => p.unreadable); // the raw record, not its display reason: a packet marked unavailable can be unreadable too
        const chosen = n ? j.candidates.filter((p) => beyond.has(p.jobId)) : [];
        const heldForUnknown = sessionUnknown ? chosen : [];
        const outside = sessionUnknown ? [] : chosen.filter((p) => !insideCovered(p.outputDir, realRoots));
        const eligible = chosen.filter((p) => !outside.includes(p) && !heldForUnknown.includes(p)).map((p) => {
            const size = dirBytes(p.outputDir);
            if (size.partial)
                bytesPartial = true;
            return { jobId: p.jobId, bytes: size.bytes, ...(size.partial ? { partial: true } : {}) };
        });
        const remaining = j.usable.length - eligible.length;
        sessions[session] = { eligible, kept: [...j.kept, ...heldForUnknown.map((p) => ({ jobId: p.jobId, reason: "another-record-unreadable" })),
                ...outside.map((p) => ({ jobId: p.jobId, reason: "outside-covered-root" }))], overLimit: !!n && remaining > n };
        eligibleCount += eligible.length;
        eligibleBytes += eligible.reduce((sum, e) => sum + e.bytes, 0);
    }
    const notCovered = [];
    for (const root of roots) {
        let entries = [];
        try {
            entries = fs.readdirSync(root, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const e of entries) {
            const p = path.join(root, e.name);
            if (!known.has(p))
                notCovered.push({ path: p, reason: "not made by the automatic PreCompact hook (a manual export or an older packet): left to its owner" });
        }
    }
    return { enabled: !!n, limit: n, roots: [...roots].sort(), eligibleCount, eligibleBytes, bytesPartial, bytesKind: "file-size", sessions, notCovered };
}
// The removal itself: under the packet's lock, everything is read again, the packet is marked unavailable, and only then is its
// folder removed. A claim that landed after the preview wins (the packet is skipped); a pass that wins turns later readers away.
function removeOne(home, p, rootsCovered, n = 1) {
    try {
        return withLock(lockPathOf(home, p.session, p.jobId), () => {
            const now = readUsable(home, p.session, p.jobId);
            if (!now.usable)
                return { skipped: "changed" };
            if (p.sharedFolder)
                return { skipped: "shared-packet-folder" };
            if (now.outputDir !== p.outputDir)
                return { skipped: "changed" };
            if (isUnavailable(home, p.session, p.jobId))
                return { skipped: "changed" };
            const keep = readJson(`${base(home, p.session, p.jobId)}.keep.json`);
            if (!keep || !keep.supersededBy)
                return { skipped: "no-keep-reason-recorded" };
            const held = heldBy(home, p.session, p.jobId);
            if (held)
                return { skipped: held };
            if (!insideCovered(p.outputDir, rootsCovered))
                return { skipped: "outside-covered-root" };
            // The packet that is kept instead must still be there, complete, right now: any doubt keeps this one.
            let list;
            try {
                list = scan(home, p.session)[p.session] || [];
            }
            catch {
                return { skipped: "unknown" };
            }
            if (list.some((q) => q.unreadable))
                return { skipped: "unknown" };
            const folder = canonicalFolder(now.outputDir);
            if (list.some(q => q.jobId !== p.jobId && q.folder === folder))
                return { skipped: "shared-packet-folder" };
            const mine = { endedAt: now.result.endedAt || "", jobId: p.jobId };
            // The count's own promise: at least n newer packets that are still usable right now (not only one), whatever happened since the plan.
            if (uniqueFolders(list.filter((q) => q.jobId !== p.jobId && q.usable && !q.unavailable && isNewer(q, mine))).length < n)
                return { skipped: "no-newer-usable-packet" };
            writeJsonAtomic(`${base(home, p.session, p.jobId)}.unavailable.json`, { version: 1, session: p.session, jobId: p.jobId, outputDir: p.outputDir, at: nowIso() });
            try {
                fs.rmSync(p.outputDir, { recursive: true, force: true });
            }
            catch {
                return { skipped: "remove-failed" };
            }
            return { removed: true };
        });
    }
    catch (error) {
        return { skipped: error && error.code === "LOCK_BUSY" ? "lock-busy" : "unknown" };
    }
}
function apply({ home, limit } = {}) {
    const n = limitOf({ limit });
    const result = { removed: [], skipped: [], overLimit: [] };
    if (!n)
        return result;
    const packets = scan(home);
    const rootsCovered = realRootsOf(packets);
    for (const [session, list] of Object.entries(packets)) {
        if (session === UNCLEAR_SESSION)
            continue;
        const j = judge(home, session, list);
        const beyond = new Set(bounded(j, n));
        // The statically removable ones, plus the ones a reader holds right now: the recheck under the lock decides, and says why.
        const wanted = j.usable.filter((p) => beyond.has(p.jobId) && p.keep && p.keep.supersededBy).reverse();
        for (const p of wanted) {
            const outcome = removeOne(home, p, rootsCovered, n);
            if (outcome.removed)
                result.removed.push({ session, jobId: p.jobId });
            else
                result.skipped.push({ session, jobId: p.jobId, reason: outcome.skipped });
        }
        let left = [];
        // Only this session is looked at again: the others were judged in their own turn, and a rescan of every session made apply S x P.
        try {
            left = scan(home, session)[session] || [];
        }
        catch {
            result.overLimit.push(session);
            continue;
        }
        if (uniqueFolders(left.filter((p) => p.usable && !p.unavailable)).length > n)
            result.overLimit.push(session);
    }
    return result;
}
// `_lockForTests` is for the owner-aware lock's own tests only.
module.exports = {
    claimPacket, claimForMarker, claimLatest, lookupPacket, validIdentity, releaseCommand, releaseClaim, recordKeep, preview, apply, UNCLEAR_SESSION,
    _lockForTests: { withLock }, _removeForTests: { removeOne, scan, realRootsOf },
};
