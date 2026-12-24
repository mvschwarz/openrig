// The data layer: the Studio store's one-writer lease and atomic records, Core rows → items, references, and briefing
// editions.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeWriterLease, createStore, readRecord, processStartedAt, holderAlive, START_SLACK_MS, machineId } from "../server/places/lib/store.mjs";
import { toItem, classify, referenceOf, allocate, reserve, cut, tagValues } from "../server/places/lib/items.mjs";
import { parseEdition, readEditions, editionsDir, markers } from "../server/places/lib/briefing.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "places-"));

test("the writer lease: one writer per folder; a live holder makes others read-only; a dead one's lock is taken over, kept aside", () => {
  const dir = tmp();
  const a = takeWriterLease(dir, { pid: 1001, host: "h", alive: () => true });
  assert.equal(a.writer, true);
  const b = takeWriterLease(dir, { pid: 1002, host: "h", alive: () => true });
  assert.equal(b.writer, false); assert.match(b.why, /Another Studio on this machine is saving these/);
  const other = takeWriterLease(dir, { pid: 1003, host: "elsewhere", alive: () => false });
  assert.equal(other.writer, false, "another machine's lock is never taken"); assert.match(other.why, /on h/);
  const c = takeWriterLease(dir, { pid: 1004, host: "h", alive: (pid) => pid !== 1001 });
  assert.equal(c.writer, true, "the dead holder's lock is taken");
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith("writer.lock.stale-")), "and the old lock is kept for diagnosis");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "writer.lock"), "utf8")).pid, 1004);
  a.release(); assert.ok(fs.existsSync(path.join(dir, "writer.lock")), "releasing an old lease never removes the new holder's lock");
  c.release(); assert.equal(fs.existsSync(path.join(dir, "writer.lock")), false);
});

test("a lock nobody has touched for 10 minutes is taken on any machine (a box renamed since, or one that stopped); a fresh one never", () => {
  const dir = tmp(), lock = path.join(dir, "writer.lock"), t0 = Date.parse("2026-12-13T15:00:00Z");
  fs.writeFileSync(lock, JSON.stringify({ pid: 2366566, host: "old-name", startedAt: "2026-11-21T17:42:34Z" }));
  const old = new Date(t0 - 11 * 60_000); fs.utimesSync(lock, old, old);
  const fresh = takeWriterLease(dir, { pid: 4001, host: "new-name", alive: () => false, now: () => t0 - 5 * 60_000, beatMs: 0 });
  assert.equal(fresh.writer, false, "6 minutes quiet: still the other machine's");
  const r = takeWriterLease(dir, { pid: 4002, host: "new-name", alive: () => false, now: () => t0, beatMs: 0 });
  assert.equal(r.writer, true, "11 minutes quiet: taken");
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith("writer.lock.stale-")), "the old lock is kept for diagnosis");
  assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).host, "new-name");
  r.release();
});

test("this machine's own holder under a hostname it has since lost keeps its lock, however quiet: alive here and started before the lock", () => {
  const dir = tmp(), lock = path.join(dir, "writer.lock"), t0 = Date.now(), started = t0 - 2 * 86400_000;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: "old-name", startedAt: new Date(started + 5000).toISOString() }));
  const old = new Date(t0 - 60 * 60_000); fs.utimesSync(lock, old, old);
  const r = takeWriterLease(dir, { pid: 8001, host: "new-name", startedOf: () => started, now: () => t0, beatMs: 0 });
  assert.equal(r.writer, false, "an older Studio still running under the old name: never two writers");
  // The same lock with its pid now another program (started after the lock): taken.
  const r2 = takeWriterLease(dir, { pid: 8002, host: "new-name", startedOf: () => t0, now: () => t0, beatMs: 0 });
  assert.equal(r2.writer, true); r2.release();
});

test("an older Studio elsewhere that never touches its lock but still writes records keeps it; a live holder on this machine always keeps it", () => {
  const dir = tmp(), lock = path.join(dir, "writer.lock"), t0 = Date.now();
  fs.writeFileSync(lock, JSON.stringify({ pid: 5000, host: "other", startedAt: "2026-11-21T00:00:00Z" }));
  const old = new Date(t0 - 60 * 60_000); fs.utimesSync(lock, old, old);
  fs.writeFileSync(path.join(dir, "attention.json"), "{}");   // written just now
  assert.equal(takeWriterLease(dir, { pid: 5001, host: "here", alive: () => false, now: () => t0, beatMs: 0 }).writer, false);
  const dir2 = tmp(), lock2 = path.join(dir2, "writer.lock");
  fs.writeFileSync(lock2, JSON.stringify({ pid: 6000, host: "here", startedAt: "x" })); fs.utimesSync(lock2, old, old);
  assert.equal(takeWriterLease(dir2, { pid: 6001, host: "here", alive: () => true, now: () => t0, beatMs: 0 }).writer, false, "alive here: kept, however quiet");
});

test("a pid reused SOON after the holder died isn't the holder: the lock records its holder's own start, and only that process matches", () => {
  // A killed Studio's pid can go to another process seconds later. A one-minute rule would keep the lock held
  // (every save refused) for as long as that process lived.
  const P = Date.parse("2026-12-14T02:00:00.000Z");
  const lock = { pid: 154, startedAt: new Date(P + 800).toISOString(), procStart: P };
  assert.equal(holderAlive(lock, { isAlive: () => true, startedOf: () => P + 5100 }), false, "started 5.1 s later: another program");
  assert.equal(holderAlive(lock, { isAlive: () => true, startedOf: () => P + 400 }), true, "the same process, read again (within the slack)");
  assert.equal(holderAlive(lock, { isAlive: () => true, startedOf: () => P - 2 * 60_000 }), false, "started before it, too: not the same process");
  assert.equal(holderAlive(lock, { isAlive: () => true, startedOf: () => null }), true, "no start time at all: alive is enough, as before");
  assert.equal(holderAlive(lock, { isAlive: () => false, startedOf: () => P }), false);
  // Through the lease: a reused pid's lock is taken; the real holder's is kept; a new lock records its holder's start.
  const dir = tmp(); fs.writeFileSync(path.join(dir, "writer.lock"), JSON.stringify({ pid: process.pid, host: "box", startedAt: lock.startedAt, procStart: P }));
  const r = takeWriterLease(dir, { pid: 7001, host: "box", startedOf: (pid) => (pid === process.pid ? P + 5100 : P + 9000), beatMs: 0 });
  assert.equal(r.writer, true, "the reused pid's lock is taken");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "writer.lock"), "utf8")).procStart, P + 9000, "the new lock records its holder's own start");
  r.release();
  const dir2 = tmp(); fs.writeFileSync(path.join(dir2, "writer.lock"), JSON.stringify({ pid: process.pid, host: "box", startedAt: lock.startedAt, procStart: P }));
  assert.equal(takeWriterLease(dir2, { pid: 7002, host: "box", startedOf: (pid) => (pid === process.pid ? P + 300 : P + 9000), beatMs: 0 }).writer, false, "the real holder keeps it");
});

test("an older Studio's lock (no procStart), met on upgrade: a pid that started after the lock was written isn't its holder", () => {
  const L = Date.parse("2026-12-14T03:00:00.000Z"), lock = { pid: 154, startedAt: new Date(L).toISOString() };   // the old format: no procStart
  assert.equal(holderAlive(lock, { isAlive: () => true, startedOf: () => L + 6200 }), false, "reused 6.2 s after the lock: not the holder (the old one-minute rule kept it stuck)");
  assert.equal(holderAlive(lock, { isAlive: () => true, startedOf: () => L - 4000 }), true, "the old Studio itself: it started before writing its lock");
  assert.equal(holderAlive(lock, { isAlive: () => true, startedOf: () => L + 900 }), true, "a start read up to the slack after (a second's rounding): still the holder");
  // Through the lease: the upgrade case, an old lock whose pid went to another program after the old Studio died, is taken.
  const dir = tmp(); fs.writeFileSync(path.join(dir, "writer.lock"), JSON.stringify({ pid: process.pid, host: "box", startedAt: lock.startedAt }));
  const r = takeWriterLease(dir, { pid: 7101, host: "box", startedOf: (pid) => (pid === process.pid ? L + 6200 : L + 9000), beatMs: 0 });
  assert.equal(r.writer, true, "the stuck old lock is taken");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "writer.lock"), "utf8")).procStart, L + 9000, "and rewritten in the new form");
  r.release();
});

test("the start time is read the same way for the lock and the check: /proc where there is one, else ps; this machine's own processes", async () => {
  assert.equal(processStartedAt(42, { read: () => { throw new Error("no /proc"); }, ps: (pid) => (pid === 42 ? 1765700000000 : null) }), 1765700000000, "no /proc: ps");
  // For real, on whatever this machine is: this process has a start time, it reads the same twice, and its own lock is its own.
  const mine = processStartedAt(process.pid);
  if (mine === null) return;   // neither /proc nor ps here: alive alone, as before (covered above)
  assert.ok(Math.abs(processStartedAt(process.pid) - mine) <= START_SLACK_MS);
  assert.equal(holderAlive({ pid: process.pid, startedAt: new Date().toISOString(), procStart: mine }), true, "this process holds its own lock");
  assert.equal(holderAlive({ pid: process.pid, startedAt: new Date().toISOString(), procStart: mine - 5100 }), false, "a lock from a process that started 5.1 s earlier isn't this one's");
  // A child started now is another process: its start differs from this one's.
  const { spawn } = await import("node:child_process");
  const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 1200));
    const theirs = processStartedAt(c.pid);
    if (theirs !== null) assert.equal(holderAlive({ pid: c.pid, startedAt: new Date(mine).toISOString(), procStart: mine }), Math.abs(theirs - mine) <= START_SLACK_MS);
  } finally { c.kill(); }
});

test("a pid reused after a container restart isn't the holder: its process started after the lock was written", () => {
  const files = { "/proc/stat": "cpu 1 2 3\nbtime 1765000000\nprocesses 9\n", "/proc/92/stat": "92 (herdr server) S 1 92 92 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 5000000 1000 10" };
  const at = processStartedAt(92, { read: (f) => files[f] });
  assert.equal(at, (1765000000 + 50000) * 1000, "boot time + starttime ticks / 100");
  const lock = { pid: 92, startedAt: new Date(at - 3 * 86400_000).toISOString() };
  assert.equal(holderAlive(lock, { isAlive: () => true, startedOf: () => at }), false, "started 3 days after the lock: another program");
  assert.equal(holderAlive({ pid: 92, startedAt: new Date(at + 1000).toISOString() }, { isAlive: () => true, startedOf: () => at }), true, "started just before the lock: the holder");
  assert.equal(holderAlive(lock, { isAlive: () => true, startedOf: () => null }), true, "no /proc: alive is enough, as before");
  assert.equal(holderAlive(lock, { isAlive: () => false, startedOf: () => at }), false);
  // Through the lease, with a pid that IS running (this test's own) whose start time comes after the lock's: taken.
  const dir = tmp(); fs.writeFileSync(path.join(dir, "writer.lock"), JSON.stringify({ pid: process.pid, host: "cloudbox-01", startedAt: lock.startedAt }));
  const r = takeWriterLease(dir, { pid: 6371, host: "cloudbox-01", startedOf: () => at, beatMs: 0 });
  assert.equal(r.writer, true, "the reused pid's lock is taken"); r.release();
  const dir2 = tmp(); fs.writeFileSync(path.join(dir2, "writer.lock"), JSON.stringify({ pid: process.pid, host: "cloudbox-01", startedAt: new Date(at + 1000).toISOString() }));
  assert.equal(takeWriterLease(dir2, { pid: 6372, host: "cloudbox-01", startedOf: () => at, beatMs: 0 }).writer, false, "the real holder keeps it");
});

test("the holder touches its lock (the heartbeat) and can tell when it's no longer its own", async () => {
  const dir = tmp(), lock = path.join(dir, "writer.lock");
  const l = takeWriterLease(dir, { pid: 7001, host: "h", alive: () => true, beatMs: 20 });
  const old = new Date(Date.now() - 60 * 60_000); fs.utimesSync(lock, old, old);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(Date.now() - fs.statSync(lock).mtimeMs < 10_000, "touched again");
  assert.equal(l.owns(), true);
  fs.writeFileSync(lock, JSON.stringify({ pid: 9, host: "elsewhere", startedAt: "y" }));
  assert.equal(l.owns(), false);
  l.release(); assert.ok(fs.existsSync(lock), "never removes another holder's lock");
});

test("a read-only store says so once in the log, tries again after a minute, and a writer that lost its lock stops writing", async () => {
  let t = 0, held = true; const logs = [], dir = tmp();
  const s = createStore(dir, { now: () => t, log: (m) => logs.push(m), lease: () => (held ? { writer: false, why: "Another Studio is saving here." } : { writer: true, owns: () => !held, release() {} }) });
  assert.equal(logs.length, 1); assert.match(logs[0], /can't save its records \(Another Studio is saving here\.\) Later, Withdrawn, references and owner emails wait/);
  assert.equal(s.writable, false); t = 30_000; held = false;
  assert.equal(s.writable, false, "not before a minute"); assert.equal(logs.length, 1, "said once");
  t = 61_000; assert.equal(s.writable, true, "after a minute it takes the lease");
  assert.equal((await s.update("attention", () => ({ data: { byPerson: {} } }))).ok, true);
  held = true; t = 70_000;
  const r = await s.update("attention", () => ({ data: { byPerson: {} } }));
  assert.equal(r.ok, false); assert.match(r.why, /taken over/); assert.equal(logs.length, 2);
});

test("the machine's id: Linux's machine-id, else macOS's IOPlatformUUID, hashed so the raw id never reaches a lock; neither readable is null", () => {
  const linux = "0123456789abcdef0123456789abcdef", mac = "12345678-ABCD-4EF0-9123-456789ABCDEF";
  const a = machineId({ read: (f) => (f === "/etc/machine-id" ? `${linux}\n` : ""), ioreg: () => mac });
  assert.match(a, /^[0-9a-f]{32}$/); assert.ok(!a.includes(linux.slice(0, 8)), "never the raw id");
  assert.equal(machineId({ read: (f) => (f === "/etc/machine-id" ? linux.toUpperCase() : ""), ioreg: () => null }), a, "case doesn't change it");
  assert.equal(machineId({ read: (f) => { if (f === "/etc/machine-id") throw Object.assign(new Error("no"), { code: "ENOENT" }); return linux; }, ioreg: () => null }), a, "dbus's copy");
  const m = machineId({ read: () => { throw new Error("no"); }, ioreg: () => mac });
  assert.match(m, /^[0-9a-f]{32}$/); assert.notEqual(m, a);
  assert.equal(machineId({ read: () => "not an id", ioreg: () => null }), null);
});

test("this machine under a hostname it has since changed: a dead holder's lock is taken at once by its machine id; a live one is kept", () => {
  // A lock can name an old hostname and a pid that is gone; by hostname alone, a save waits until the lock has been
  // quiet for 10 minutes. With the machine id the lock is known as this machine's own, whatever its hostname.
  const t0 = Date.now(), recent = new Date(t0 - 9 * 60_000 - 30_000), M = "a".repeat(32);
  const dir = tmp(), lock = path.join(dir, "writer.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: 45994, host: "box-old.local", machine: M, startedAt: "2026-12-15T13:00:00Z" })); fs.utimesSync(lock, recent, recent);
  const r = takeWriterLease(dir, { pid: 9001, host: "box-new.local", machine: M, alive: () => false, now: () => t0, beatMs: 0 });
  assert.equal(r.writer, true, "the same machine, its holder gone: taken now, not in 10 minutes");
  assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).machine, M, "the new lock carries the machine id");
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith("writer.lock.stale-")), "the old lock is kept for diagnosis"); r.release();
  const dir2 = tmp(), lock2 = path.join(dir2, "writer.lock");
  fs.writeFileSync(lock2, JSON.stringify({ pid: 45995, host: "box-old.local", machine: M, startedAt: "2026-12-15T13:00:00Z" })); fs.utimesSync(lock2, recent, recent);
  const live = takeWriterLease(dir2, { pid: 9002, host: "box-new.local", machine: M, alive: () => true, now: () => t0, beatMs: 0 });
  assert.equal(live.writer, false, "its holder still running: never two writers"); assert.match(live.why, /on this machine is saving these/);
});

test("two machines cloned with one machine id sharing a folder: a lock touched within two heartbeats is never taken by id alone", () => {
  const t0 = Date.now(), M = "c".repeat(32);
  const dir = tmp(), lock = path.join(dir, "writer.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: 777, host: "clone-a", machine: M, startedAt: "2026-12-15T13:00:00Z" }));
  const fresh = new Date(t0 - 30_000); fs.utimesSync(lock, fresh, fresh);
  const r = takeWriterLease(dir, { pid: 9101, host: "clone-b", machine: M, alive: () => false, now: () => t0, beatMs: 0 });
  assert.equal(r.writer, false, "its heartbeat is live (30 s): another machine's, whatever its id says");
  assert.match(r.why, /saved here in the last 10 minutes/);
  const missed = new Date(t0 - 3 * 60_000); fs.utimesSync(lock, missed, missed);
  const r2 = takeWriterLease(dir, { pid: 9102, host: "clone-b", machine: M, alive: () => false, now: () => t0, beatMs: 0 });
  assert.equal(r2.writer, true, "two heartbeats missed and its holder gone: this machine's own, taken"); r2.release();
});

test("another machine's lock, or an older Studio's with no machine id, still waits for 10 quiet minutes, and says why without claiming it's saving", () => {
  const t0 = Date.now(), recent = new Date(t0 - 9 * 60_000 - 30_000);
  for (const held of [{ machine: "b".repeat(32) }, {}]) {
    const dir = tmp(), lock = path.join(dir, "writer.lock");
    fs.writeFileSync(lock, JSON.stringify({ pid: 45994, host: "box-old.local", startedAt: "2026-12-15T13:00:00Z", ...held })); fs.utimesSync(lock, recent, recent);
    const r = takeWriterLease(dir, { pid: 9003, host: "box-new.local", machine: "a".repeat(32), alive: () => false, now: () => t0, beatMs: 0 });
    assert.equal(r.writer, false, JSON.stringify(held));
    assert.equal(r.why, "Another Studio (on box-old.local) saved here in the last 10 minutes, so this one can't change Later, Withdrawn or references yet. If that Studio has stopped, this one takes over once it's been quiet for 10 minutes.");
    const later = takeWriterLease(dir, { pid: 9004, host: "box-new.local", machine: "a".repeat(32), alive: () => false, now: () => t0 + 60_000, beatMs: 0 });
    assert.equal(later.writer, true, "quiet for 10 minutes: taken"); later.release();
  }
});

test("a save on a read-only store tries the lock again at once: a holder that just stopped doesn't cost the person a minute", async () => {
  let t = 0, held = true, tries = 0; const dir = tmp();
  const s = createStore(dir, { now: () => t, log: () => {}, lease: () => { tries++; return held ? { writer: false, why: "Another Studio is saving here." } : { writer: true, owns: () => !held, release() {} }; } });
  assert.equal(s.writable, false); t = 5_000; held = false;
  assert.equal(s.writable, false, "a read doesn't retry before a minute");
  const r = await s.update("attention", () => ({ data: { byPerson: {} } }));
  assert.equal(r.ok, true, "the save took the lock and saved"); assert.equal(tries, 2);
});

test("a takeover in progress (or left by a crash) stops automatic takeover: read-only, and the reason names the file", () => {
  const dir = tmp();
  takeWriterLease(dir, { pid: 2001, host: "h", alive: () => true });
  fs.writeFileSync(path.join(dir, "writer.lock.takeover"), "");
  const r = takeWriterLease(dir, { pid: 2002, host: "h", alive: () => false });
  assert.equal(r.writer, false); assert.match(r.why, /writer\.lock\.takeover/);
});

test("an unreadable lock is never taken", () => {
  const dir = tmp(); fs.writeFileSync(path.join(dir, "writer.lock"), "{not json");
  assert.equal(takeWriterLease(dir, { pid: 3001, host: "h", alive: () => false }).writer, false);
});

test("records: missing = empty; writes are atomic, in order, keep unknown keys; an unreadable record is never overwritten", async () => {
  const dir = tmp();
  const s = createStore(dir, { lease: () => ({ writer: true, release() {} }) });
  assert.deepEqual(s.read("attention"), { ok: true, data: { byPerson: {} } });
  fs.writeFileSync(path.join(dir, "workstreams.json"), JSON.stringify({ schema: "openrig.studio-workstreams.v1", streams: [], keepMe: 7 }));
  const results = await Promise.all([1, 2, 3].map((n) => s.update("workstreams", (d) => ({ data: { ...d, streams: [...d.streams, { id: `s${n}` }] }, result: n }))));
  assert.deepEqual(results.map((r) => r.result), [1, 2, 3]);
  const w = s.read("workstreams").data;
  assert.deepEqual(w.streams.map((x) => x.id), ["s1", "s2", "s3"], "no lost update"); assert.equal(w.keepMe, 7, "unknown keys kept");
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")).length, 0, "no temp files left");
  fs.writeFileSync(path.join(dir, "references.json"), "{oops");
  const r = await s.update("references", () => ({ data: { counters: {}, byItem: {} } }));
  assert.equal(r.ok, false); assert.match(r.why, /nothing was changed/);
  assert.equal(fs.readFileSync(path.join(dir, "references.json"), "utf8"), "{oops");
  assert.equal(readRecord(dir, "references").ok, false);
});

test("a read-only store refuses every write with its reason; no folder means nothing is writable", async () => {
  const ro = createStore(tmp(), { lease: () => ({ writer: false, why: "Another Studio is saving here." }) });
  assert.equal(ro.writable, false);
  assert.deepEqual(await ro.update("attention", () => ({ data: {} })), { ok: false, why: "Another Studio is saving here." });
  const none = createStore(null);
  assert.equal(none.writable, false); assert.equal(none.read("attention").ok, false);
});

const PERSON = { entityId: "maya" }, AGENTS = new Set(["dev-impl@team", "lead@team"]);
const row = (o = {}) => ({ qitemId: "qitem-20261115000000-aaaaaaaa", summary: "Approve the checkout flow", state: "pending", destinationSession: "maya@external", sourceSession: "dev-qa@team",
  tags: ["workstream:launch", "mission:billing", "slice:checkout-stripe", "project:northwind"], tsUpdated: "2026-11-15T00:00:00Z", decisionRevision: "dr1-x", humanIntent: "decision",
  humanQuestions: [{ id: "q1", question: "Approve?", options: [{ id: "yes", label: "Approve for staging", recommended: true }, { id: "no", label: "Ask for changes" }] }], ...o });

test("Core rows → items: Core's fields as they are, missing values stay missing, nothing invented", () => {
  const i = toItem(row(), { who: { person: PERSON, agents: AGENTS } });
  assert.equal(i.assignee.kind, "you"); assert.equal(i.from.kind, "unknown", "dev-qa isn't a listed agent here, so it's unknown, not an agent");
  assert.equal(i.workstream, "launch"); assert.equal(i.slice, "checkout-stripe"); assert.equal(i.mission, "billing"); assert.equal(i.project, "northwind");
  assert.equal(i.stateWords, "Waiting on you", "a pending row addressed to a person waits on them"); assert.equal(i.open, true); assert.equal(i.revision, "dr1-x");
  assert.equal(toItem(row({ destinationSession: "dev-qa@team" }), { who: { person: PERSON, agents: AGENTS } }).stateWords, "Waiting to start", "an agent's pending row hasn't started");
  assert.equal(i.ask.questions[0].options[0].recommended, true);
  const odd = toItem(row({ state: "frozen", summary: "", body: "\n# First line\nmore", humanQuestions: [{ id: "q1" }], tags: ["workstream:BAD CASE"] }), { who: { person: PERSON } });
  assert.equal(odd.stateWords, null, "an unknown state isn't mapped to a near word"); assert.equal(odd.title, "First line");
  assert.equal(odd.ask.questions, null, "malformed options can't be read"); assert.equal(odd.workstream, null);
  assert.equal(toItem({ summary: "no id" }), null);
  assert.equal(toItem(row({ destinationSession: "sam@external" }), { who: { person: PERSON } }).assignee.kind, "person");
  assert.equal(toItem(row({ destinationSession: "dev-impl@team" }), { who: { person: PERSON, agents: AGENTS } }).assignee.kind, "agent");
  assert.equal(toItem(row(), { who: { person: null } }).assignee.kind, "person", "an unknown viewer is never 'you'");
  assert.equal(classify("dev-impl@team", { agents: null }).kind, "unknown", "agents that can't be read make an assignee unknown");
  assert.equal(cut("ab😀cd", 4), "ab😀…"); assert.deepEqual(tagValues(["ref:A", "x", "ref:B"], "ref"), ["A", "B"]);
});

test("references: the item's own ref: tag wins; then the interim map, scoped to its daemon; a second tag is flagged", () => {
  const map = { byItem: { "d1/qitem-1": { ref: "NWX-0007" } } };
  assert.deepEqual(referenceOf("qitem-1", ["ref:NWX-0142"], { daemonId: "d1", map }), { ref: "NWX-0142", source: "tag" });
  assert.deepEqual(referenceOf("qitem-1", [], { daemonId: "d1", map }), { ref: "NWX-0007", source: "map" });
  assert.equal(referenceOf("qitem-1", [], { daemonId: "d2", map }), null, "another daemon's item of the same id isn't this one");
  assert.deepEqual(referenceOf("qitem-1", ["ref:NWX-0142", "ref:NWX-0150"], {}).conflict, ["NWX-0150"]);
  assert.equal(referenceOf("qitem-1", ["ref:nope"], {}), null);
});

test("allocation: once per item, counters only go up, never reused; reservations are idempotent per request key", () => {
  let m = { counters: {}, byItem: {} };
  const a = allocate(m, { daemonId: "d1", id: "qitem-1", code: "NWX" }); m = a.data;
  assert.equal(a.result, "NWX-0001");
  assert.deepEqual(allocate(m, { daemonId: "d1", id: "qitem-1", code: "NWX" }), { data: null, result: "NWX-0001" });
  const b = allocate(m, { daemonId: "d1", id: "qitem-2", code: "NWX" }); m = b.data; assert.equal(b.result, "NWX-0002");
  const g = allocate(m, { daemonId: "d1", id: "qitem-3", code: "GEN" }); m = g.data; assert.equal(g.result, "GEN-0001");
  const r1 = reserve(m, { code: "NWX", requestKey: "req-aaaaaaaa" }); m = r1.data; assert.equal(r1.result, "NWX-0003");
  assert.deepEqual(reserve(m, { code: "NWX", requestKey: "req-aaaaaaaa" }), { data: null, result: "NWX-0003" });
  assert.equal(allocate(m, { daemonId: "d1", id: "qitem-4", code: "NWX" }).result, "NWX-0004", "a reserved number is never reissued");
  assert.match(allocate(m, { daemonId: null, id: "q", code: "NWX" }).error, /daemon id/);
  assert.match(reserve(m, { code: "NWX", requestKey: "x" }).error, /request key/);
});

const ED = (o = {}) => JSON.stringify({ schema: "openrig.studio-briefing.v1", id: "2026-11-14-r1", date: "2026-11-14", revision: 1, kind: "daily", title: "Your briefing",
  author: "lead@northwind", writtenAt: "2026-11-14T07:00Z", sections: [{ id: "nwx", workstream: "launch", author: "lead@northwind", headline: "Checkout works",
    done: "Built; see [NWX-0142](mention:1).", next: "Staging tonight.", mentions: [{ kind: "item", target: "qitem-20261115000000-aaaaaaaa", text: "NWX-0142" }] }], ...o });

test("an edition is read only when it follows every rule; otherwise it's unreadable with every reason", () => {
  const ok = parseEdition(ED(), "2026-11-14-r1.json");
  assert.equal(ok.edition.sections[0].key, "2026-11-14-r1/nwx", "stable section ids"); assert.equal(ok.edition.fixture, false);
  const bad = parseEdition(ED({ date: "2026-02-30", writtenAt: "2026-11-14T25:00Z", sections: [{ id: "A", author: "x", headline: "", done: "[x](mention:3)", mentions: [] }] }), "2026-11-14-r1.json");
  assert.ok(bad.invalid.length >= 5, bad.invalid.join("; "));
  assert.ok(bad.invalid.some((w) => /mention:3/.test(w)));
  assert.match(parseEdition(ED(), "2026-11-14-r2.json").invalid.join(";"), /revision must be 2/);
  assert.match(parseEdition("{", "2026-11-14-r1.json").invalid[0], /isn't JSON/);
  assert.deepEqual(markers("a [b](mention:1) c [d](mention:2)"), [1, 2]);
});

test("the editions folder: the newest revision per day, newest day first; a missing folder is no editions; config paths are plain", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "2026-11-14-r1.json"), ED());
  fs.writeFileSync(path.join(dir, "2026-11-14-r2.json"), ED({ id: "2026-11-14-r2", revision: 2, title: "Corrected" }));
  fs.writeFileSync(path.join(dir, "2026-11-13-r1.json"), "{broken");
  fs.writeFileSync(path.join(dir, "notes.txt"), "ignored");
  const r = readEditions(dir);
  assert.deepEqual(r.editions.map((e) => e.id), ["2026-11-14-r2", "2026-11-13-r1"]);
  assert.equal(r.editions[0].title, "Corrected"); assert.ok(r.editions[1].invalid);
  assert.deepEqual(readEditions(path.join(dir, "nope")), { editions: [] });
  assert.equal(editionsDir({ roots: { work: "/w" } }).dir, path.join("/w", "project", "briefings"));
  assert.ok(editionsDir({ roots: { work: "/w" }, home: { editions: { root: "work", path: "../etc" } } }).why);
  assert.ok(editionsDir({ roots: {} }).why);
});
