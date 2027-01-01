import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import {
  CLAUDE_ACTIVITY_RUNG_INVENTORY,
  CODEX_ACTIVITY_RUNG_INVENTORY,
  TMUX_GENERIC_RUNG_INVENTORY,
  PI_ACTIVITY_RUNG_INVENTORY,
  runtimeRungInventory,
} from "../src/domain/activity-taxonomy.js";
import { claudeDialogHeldByCurrentProcess, readClaudeSelfReportEvidence, verifiedSelfReportPid, type ClaudeSelfReportRead } from "../src/adapters/claude-code-adapter.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";

// OPR.0.5.5.19 A5 — per-harness rung inventories + the Claude self-report rung (r3) +
// the production wiring (sweep auto-declaration, self-report consultation, silent fall).
// The CONTRACT layer (ladder ranks, falls, admission) carried its watched REDs in A3;
// these pin the adapter declarations and the reader/wiring built on top.

describe("S19 A5 — per-harness rung inventories (one data source)", () => {
  it("claude staffs all four rungs, full-lifecycle, authoritative (the standing rungs r1-r4)", () => {
    const rungs = new Map(CLAUDE_ACTIVITY_RUNG_INVENTORY.rungs.map((r) => [r.rung, r]));
    for (const rung of ["self-report", "lifecycle-hooks", "needs-input-chrome", "window-sampling"] as const) {
      expect(rungs.get(rung), rung).toBeDefined();
      expect(rungs.get(rung)!.lifecycleCoverage).toBe("full");
      expect(rungs.get(rung)!.initialTrust).toBe("authoritative");
    }
  });

  it("codex: hooks enter at TRIAL (AM-2), sampling authoritative, and NO self-report rung (no pid.json analog — verified on-box)", () => {
    const rungs = new Map(CODEX_ACTIVITY_RUNG_INVENTORY.rungs.map((r) => [r.rung, r]));
    expect(rungs.get("lifecycle-hooks")!.initialTrust).toBe("trial");
    expect(rungs.get("window-sampling")!.initialTrust).toBe("authoritative");
    expect(rungs.has("self-report")).toBe(false); // absent rung — rendered honestly, never manufactured
  });

  it("runtime resolution: claude/codex map to their inventories; anything else gets the generic floor", () => {
    expect(runtimeRungInventory("claude-code")).toBe(CLAUDE_ACTIVITY_RUNG_INVENTORY);
    expect(runtimeRungInventory("codex")).toBe(CODEX_ACTIVITY_RUNG_INVENTORY);
    expect(runtimeRungInventory("pi")).toBe(PI_ACTIVITY_RUNG_INVENTORY);
    expect(runtimeRungInventory("terminal")).toBe(TMUX_GENERIC_RUNG_INVENTORY);
    expect(runtimeRungInventory(null)).toBe(TMUX_GENERIC_RUNG_INVENTORY);
  });
});

describe("S19 A5 — readClaudeSelfReportEvidence: the pid.json rung, undocumented-internal discipline", () => {
  const SEAT = "node-sr-1";
  const NAME = "dev50-qa@v-openrig-build";
  const record = (over: Record<string, unknown>) => JSON.stringify({
    pid: 123, name: NAME, status: "busy", statusUpdatedAt: 1_787_787_000_000, ...over,
  });
  const readOf = (files: Record<string, string>, throwOnList = false): ClaudeSelfReportRead => ({
    listFiles: () => { if (throwOnList) throw new Error("ENOENT"); return Object.keys(files); },
    readFile: (p) => { const f = p.split("/").pop()!; if (f in files) return files[f]!; throw new Error("ENOENT"); },
  });
  const input = (read: ClaudeSelfReportRead) => ({ sessionsDir: "/cfg/sessions", sessionName: NAME, seatNodeId: SEAT, read });

  it("busy → working, SELF-DATED from statusUpdatedAt (evidence carries its own clock)", () => {
    const ev = readClaudeSelfReportEvidence(input(readOf({ "123.json": record({}) })))!;
    expect(ev.rung).toBe("self-report");
    expect(ev.activity).toBe("working");
    expect(ev.observedAt).toBe(new Date(1_787_787_000_000).toISOString());
    expect(ev.seq).toBe(1_787_787_000_000);
  });

  it("idle and shell both → idle-at-prompt (turn over; a background shell is not a working turn)", () => {
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "idle" }) })))!.activity).toBe("idle-at-prompt");
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "shell" }) })))!.activity).toBe("idle-at-prompt");
  });

  it("shell keeps its own fact, backgroundWork, and idle carries none (#2661)", () => {
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "shell" }) })))!.backgroundWork).toBe(true);
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "idle" }) })))!.backgroundWork).toBeUndefined();
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "busy" }) })))!.backgroundWork).toBeUndefined();
  });

  // A dialog owns input (Claude's `waiting`) only by the current process's own report: the verified PID's file, written at
  // or after that process started. A name match, or a PID file older than its process, may be a leftover, and reads unknown.
  const started = "2026-12-29T01:30:00Z";
  const bound = (mtime: number) => ({ ...readOf({ "123.json": record({ status: "waiting" }) }), isAlive: () => true, mtimeMs: () => mtime });
  it("waiting from the current process's own file → needs-input count+reason (kept OUT of the activity enum)", () => {
    const ev = readClaudeSelfReportEvidence({ ...input(bound(Date.parse(started) + 5_000)), pid: 123, pidStartedAt: started })!;
    expect(ev.activity).toBeUndefined();
    expect(ev.needsInput!.count).toBe(1);
  });

  it("waiting matched only by name, or from a PID file written before its process started, reads unknown", () => {
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "waiting" }) })))).toBeNull();
    expect(readClaudeSelfReportEvidence({ ...input(bound(Date.parse(started) - 60_000)), pid: 123, pidStartedAt: started })).toBeNull();
    expect(readClaudeSelfReportEvidence({ ...input(bound(Date.parse(started) + 5_000)), pid: 123 })).toBeNull();
  });

  it("a PID file written before its process started, even within that second, isn't the process's", () => {
    expect(readClaudeSelfReportEvidence({ ...input(bound(Date.parse(started) - 500)), pid: 123, pidStartedAt: started })).toBeNull();
  });

  it("a dialog holds a send only while fresh process reads before and after find the verified PID with its own start", async () => {
    const owns = () => true;
    const at = (startedAt: string) => async () => [{ pid: 123, startedAt }];
    expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census: at(started), owns })).toBe(true);
    // The PID now belongs to a process that started later: its leftover file isn't this one's.
    expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census: at("2026-12-29T02:00:00Z"), owns })).toBe(false);
    // Replaced during the read.
    let reads = 0;
    const replaced = async () => [{ pid: 123, startedAt: reads++ === 0 ? started : "2026-12-29T02:00:00Z" }];
    expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census: replaced, owns })).toBe(false);
    // The seat's verified identity moves to another process while a census runs: the report `owns` reads is that process's,
    // while both censuses check the first, so the hold doesn't stand. The same identity throughout still holds.
    const other = { pid: 456, startedAt: "2026-12-29T02:00:00Z" };
    for (const moveAt of [1, 2]) {
      let censuses = 0;
      const census = async () => { censuses++; return [{ pid: 123, startedAt: started }, { pid: 456, startedAt: other.startedAt }]; };
      const identity = () => (censuses >= moveAt ? other : { pid: 123, startedAt: started });
      expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census, owns, identity })).toBe(false);
    }
    expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census: at(started), owns, identity: () => ({ pid: 123, startedAt: started }) })).toBe(true);
    // Same PID, a different start: a different process.
    expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census: at(started), owns, identity: () => ({ pid: 123, startedAt: other.startedAt }) })).toBe(false);
    // Unread, or no verified start: unknown delivers.
    expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census: async () => { throw new Error("EIO"); }, owns })).toBe(false);
    expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: undefined, census: at(started), owns })).toBe(false);
    expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census: at(started), owns: () => false })).toBe(false);
    // A newer report that clears the dialog while a census runs ends the hold, whichever census it arrives during.
    for (const clearAt of [1, 2]) {
      let censuses = 0;
      const census = async () => { censuses++; return [{ pid: 123, startedAt: started }]; };
      expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census, owns: () => censuses < clearAt })).toBe(false);
    }
  });

  // The bytes and their write time come from one descriptor: a report that replaces the file between two path reads can't
  // pair its new time with the old file's `waiting`.
  it("a report that replaces the file mid-read can't pair its new time with the old file's waiting", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-sessions-fd-"));
    try {
      const file = path.join(dir, "123.json");
      const start = new Date(Date.now() - 10_000).toISOString();
      fs.writeFileSync(file, record({ status: "waiting" }));
      const before = (Date.now() - 60_000) / 1000;
      fs.utimesSync(file, before, before); // the old report, written before this process started
      const replace = () => { const tmp = `${file}.tmp`; fs.writeFileSync(tmp, record({ status: "busy" })); fs.renameSync(tmp, file); };
      const read: ClaudeSelfReportRead = {
        listFiles: () => [], isAlive: () => true,
        // Two path reads: the old bytes, then the replacement's time.
        readFile: (p) => { const text = fs.readFileSync(p, "utf8"); replace(); return text; },
        mtimeMs: (p) => fs.statSync(p).mtimeMs,
        // One descriptor: the old file's bytes with the old file's time, whatever replaces the path meanwhile.
        readWithStat: (p) => {
          const fd = fs.openSync(p, "r");
          try { const stat = fs.fstatSync(fd); replace(); return { text: fs.readFileSync(fd, "utf8"), mtimeMs: stat.mtimeMs }; }
          finally { fs.closeSync(fd); }
        },
      };
      expect(readClaudeSelfReportEvidence({ sessionsDir: dir, sessionName: NAME, seatNodeId: SEAT, read, pid: 123, pidStartedAt: start })).toBeNull();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // An optional observation: a census that never answers lets the send go ahead within its deadline, and an ordinary send
  // (no dialog reported) runs no census at all.
  it("a census that never answers lets the send go ahead within its deadline", async () => {
    const held = await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census: () => new Promise(() => {}),
      owns: () => true, censusTimeoutMs: 30 });
    expect(held).toBe(false);
  }, 2_000);

  it("runs no process read when no dialog is reported", async () => {
    const census = vi.fn(async () => [{ pid: 123, startedAt: started }]);
    expect(await claudeDialogHeldByCurrentProcess({ pid: 123, startedAt: started, census, owns: () => false })).toBe(false);
    expect(census).not.toHaveBeenCalled();
  });

  it("a name-matched report still says what the seat does (busy), as before", () => {
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "busy" }) })))!.activity).toBe("working");
  });

  it("resolves by the seat's canonical NAME; other seats' files never match; the freshest record wins", () => {
    const ev = readClaudeSelfReportEvidence(input(readOf({
      "1.json": record({ name: "someone-else@rig", status: "busy" }),
      "2.json": record({ status: "idle", statusUpdatedAt: 1_787_787_000_000 }),
      "3.json": record({ status: "busy", statusUpdatedAt: 1_787_787_999_000 }),
    })))!;
    expect(ev.activity).toBe("working"); // 3.json is fresher than 2.json; 1.json is a different seat
  });

  it("#3604: the verified PID's own file is the seat's after /rename, whatever its title; not another process's, not a stopped one", () => {
    const renamed = readOf({ "123.json": record({ name: "Some Title", status: "idle" }) });
    const running = (read: ClaudeSelfReportRead, pids: number[]) => ({ ...read, isAlive: (pid: number) => pids.includes(pid) });
    expect(readClaudeSelfReportEvidence({ ...input(running(renamed, [123])), pid: 123 })!.activity).toBe("idle-at-prompt");
    expect(readClaudeSelfReportEvidence(input(running(renamed, [123])))).toBeNull(); // no PID: the title no longer names the seat
    expect(readClaudeSelfReportEvidence({ ...input(running(renamed, [])), pid: 123 })).toBeNull(); // not running
    const other = running(readOf({ "124.json": record({ pid: 999, name: "Some Title" }) }), [124]);
    expect(readClaudeSelfReportEvidence({ ...input(other), pid: 124 })).toBeNull(); // the file names another process
  });

  it("#3605: the PID comes only from a verified verdict for this same session", () => {
    const verdict = (over: Record<string, unknown> = {}, evidence: Record<string, unknown> = {}) => ({ nodeId: SEAT, verdict: "verified",
      evidenceSource: null, reason: null, sessionName: NAME, observedAt: "2026-11-20T07:00:00Z",
      evidence: { registeredPane: "%1", observedPid: 123, observedCommand: "claude", matchedLayer: 1, ...evidence }, ...over }) as never;
    expect(verifiedSelfReportPid(verdict(), NAME)).toBe(123);
    expect(verifiedSelfReportPid(verdict({ verdict: "unverified" }), NAME)).toBeUndefined();
    expect(verifiedSelfReportPid(verdict({ sessionName: "another-seat" }), NAME)).toBeUndefined();
    expect(verifiedSelfReportPid(verdict({}, { observedPid: null }), NAME)).toBeUndefined();
    expect(verifiedSelfReportPid(null, NAME)).toBeUndefined();
  });

  it("unreadable dir, malformed file, unknown status, wrong shape — ALL return null, never throw (fall down the ladder)", () => {
    expect(readClaudeSelfReportEvidence(input(readOf({}, true)))).toBeNull();
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": "{not json" })))).toBeNull();
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ status: "levitating" }) })))).toBeNull();
    expect(readClaudeSelfReportEvidence(input(readOf({ "1.json": record({ statusUpdatedAt: "yesterday" }) })))).toBeNull();
  });
});

describe("S19 A5 — production wiring: the sweep auto-declares, consults self-report, falls silently", () => {
  const SEAT = "node-sw-1";
  const NAME = "dev50-qa@v-openrig-build";

  function harness(opts: { runtime: string; selfReport?: "busy" | "null" }) {
    const clock = { now: 5_000_000 };
    const svc = new SeatActivityService({
      tmux: { readPaneLastActivity: async () => clock.now / 1000 - 10 }, // silent > 3s window ⇒ sampling says idle
      defaultWindowSeconds: 3,
      now: () => new Date(clock.now),
      selfReportReader: (sessionName, seatNodeId) =>
        opts.selfReport === "busy"
          ? { seatNodeId, sessionName, rung: "self-report", sourceId: "claude:pid-json", seq: clock.now, observedAt: new Date(clock.now).toISOString(), activity: "working" }
          : null,
    });
    const db = { prepare: () => ({ all: () => [{ session_name: NAME, node_id: SEAT, runtime: opts.runtime, attachment_type: "tmux" }] }) } as unknown as Database.Database;
    return { svc, db, clock };
  }

  it("a claude seat is auto-declared and the self-report rung DECIDES over contradicting sampling", async () => {
    const { svc, db } = harness({ runtime: "claude-code", selfReport: "busy" });
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.hasRungInventory(SEAT)).toBe(true);
    const s = svc.getSeatState(SEAT)!;
    expect(s.activity).toBe("working");
    expect(s.decidedBy).toBe("self-report"); // pid.json above sampling (r3 over r1)
  });

  // A dialog opened after the last hook (Claude's /config settings panel fires none): the seat's own current-process
  // report of it, newer than the idle hook's explicit zero, decides needs-input, and the send gate's question says so too.
  // A hook newer than that report (a new turn after the dialog closed) decides again; an unread report holds nothing.
  it("a dialog the seat reports after its last idle hook reads as needs-input, and the send gate holds on it", async () => {
    const clock = { now: 5_000_000 };
    let report: "waiting" | "none" = "waiting";
    let reportedAt = clock.now;
    const svc = new SeatActivityService({
      tmux: { readPaneLastActivity: async () => clock.now / 1000 - 10 }, defaultWindowSeconds: 3, now: () => new Date(clock.now),
      selfReportReader: (sessionName, seatNodeId) => report === "waiting"
        ? { seatNodeId, sessionName, rung: "self-report", sourceId: "claude:pid-json", seq: reportedAt,
          observedAt: new Date(reportedAt).toISOString(), needsInput: { count: 1, reason: "dialog owns input" } }
        : null,
    });
    const db = { prepare: () => ({ all: () => [{ session_name: NAME, node_id: SEAT, runtime: "claude-code", attachment_type: "tmux" }] }) } as unknown as Database.Database;
    const hook = (at: number, seq: number) => svc.reportEvidence({ seatNodeId: SEAT, sessionName: NAME, rung: "lifecycle-hooks", sourceId: "claude:hooks",
      seq, observedAt: new Date(at).toISOString(), activity: "idle-at-prompt", needsInput: { count: 0, reason: null } });
    await svc.pollAllRunningTmuxSeats(db);
    hook(clock.now - 30_000, 1);
    clock.now += 1_000; reportedAt = clock.now; await svc.pollAllRunningTmuxSeats(db);
    let state = svc.getSeatState(SEAT)!;
    expect(state.needsInput.count).toBe(1);
    expect(state.needsInputEvidence?.rung).toBe("self-report");
    expect(svc.claudeDialogOwnsInput(SEAT, NAME)).toBe(true);
    // A new turn's hook after the dialog's report decides again.
    clock.now += 1_000; hook(clock.now, 2); await svc.pollAllRunningTmuxSeats(db);
    state = svc.getSeatState(SEAT)!;
    expect(state.needsInput.count).toBe(0);
    expect(svc.claudeDialogOwnsInput(SEAT, NAME)).toBe(false);
    // Nothing read holds nothing.
    report = "none";
    expect(svc.claudeDialogOwnsInput(SEAT, NAME)).toBe(false);
  });

  // A newer screen read that finds nothing asked (a seen prompt cleared) outranks the same retained report, as in the
  // arbiter; a dialog Claude reports after that read still holds.
  it("a newer screen read that finds nothing asked outranks an older dialog report; a later dialog still holds", async () => {
    const clock = { now: 6_000_000 };
    let reportedAt = clock.now;
    const svc = new SeatActivityService({
      tmux: { readPaneLastActivity: async () => clock.now / 1000 - 10 }, defaultWindowSeconds: 3, now: () => new Date(clock.now),
      selfReportReader: (sessionName, seatNodeId) => ({ seatNodeId, sessionName, rung: "self-report", sourceId: "claude:pid-json", seq: reportedAt,
        observedAt: new Date(reportedAt).toISOString(), needsInput: { count: 1, reason: "dialog owns input" } }),
    });
    const db = { prepare: () => ({ all: () => [{ session_name: NAME, node_id: SEAT, runtime: "claude-code", attachment_type: "tmux" }] }) } as unknown as Database.Database;
    await svc.pollAllRunningTmuxSeats(db);
    svc.reportEvidence({ seatNodeId: SEAT, sessionName: NAME, rung: "lifecycle-hooks", sourceId: "claude:hooks", seq: 1,
      observedAt: new Date(clock.now - 60_000).toISOString(), activity: "idle-at-prompt", needsInput: { count: 0, reason: null } });
    clock.now += 1_000;
    svc.reportEvidence({ seatNodeId: SEAT, sessionName: NAME, rung: "needs-input-chrome", sourceId: "claude:chrome", seq: 1,
      observedAt: new Date(clock.now).toISOString(), needsInput: { count: 0, reason: null } });
    expect(svc.claudeDialogOwnsInput(SEAT, NAME)).toBe(false);
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.needsInput.count).toBe(0);
    clock.now += 1_000; reportedAt = clock.now;
    expect(svc.claudeDialogOwnsInput(SEAT, NAME)).toBe(true);
    // The seat's state agrees with the send gate: the later dialog report reads as needs-input, not the older clear read.
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.needsInput.count).toBe(1);
    expect(svc.getSeatState(SEAT)!.needsInput.reason).toBe("dialog owns input");
    // A screen read newer than that report decides again.
    clock.now += 1_000;
    svc.reportEvidence({ seatNodeId: SEAT, sessionName: NAME, rung: "needs-input-chrome", sourceId: "claude:chrome", seq: 2,
      observedAt: new Date(clock.now).toISOString(), needsInput: { count: 0, reason: null } });
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.needsInput.count).toBe(0);
  });

  it("reader null (unreadable file) → SILENT fall to sampling, no error, honest idle", async () => {
    const { svc, db } = harness({ runtime: "claude-code", selfReport: "null" });
    await svc.pollAllRunningTmuxSeats(db);
    const s = svc.getSeatState(SEAT)!;
    expect(s.activity).toBe("idle-at-prompt");
    expect(s.decidedBy).toBe("window-sampling");
  });

  it("#3604: after /rename an unread self-report retires on its second unread sweep and the Stop hook decides; the verified PID keeps it read", async () => {
    for (const bound of [false, true]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-sessions-"));
      try {
        const clock = { now: Date.parse("2026-11-20T07:20:00Z") };
        const pidFile = (name: string, status: string) =>
          fs.writeFileSync(path.join(dir, "4242.json"), JSON.stringify({ pid: 4242, name, status, statusUpdatedAt: clock.now }));
        const read: ClaudeSelfReportRead = { listFiles: (d) => fs.readdirSync(d), readFile: (f) => fs.readFileSync(f, "utf8"), isAlive: () => true };
        const svc = new SeatActivityService({
          tmux: { readPaneLastActivity: async () => clock.now / 1000 - 10 }, defaultWindowSeconds: 3, now: () => new Date(clock.now),
          selfReportReader: (sessionName, seatNodeId) => readClaudeSelfReportEvidence({ sessionsDir: dir, sessionName, seatNodeId, read, ...(bound ? { pid: 4242 } : {}) }),
        });
        const db = { prepare: () => ({ all: () => [{ session_name: NAME, node_id: SEAT, runtime: "claude-code", attachment_type: "tmux" }] }) } as unknown as Database.Database;
        const state = () => { const s = svc.getSeatState(SEAT)!; return [s.activity, s.decidedBy]; };
        pidFile(NAME, "busy"); await svc.pollAllRunningTmuxSeats(db);
        expect(state(), `bound=${bound}`).toEqual(["working", "self-report"]);
        clock.now += 60_000; pidFile("Some Title", "busy"); await svc.pollAllRunningTmuxSeats(db);
        expect(state(), `bound=${bound}: one unread sweep keeps it`).toEqual(["working", "self-report"]);
        clock.now += 60_000; pidFile("Some Title", "idle"); await svc.pollAllRunningTmuxSeats(db);
        svc.reportEvidence({ seatNodeId: SEAT, sessionName: NAME, rung: "lifecycle-hooks", sourceId: "claude:hooks", seq: 2,
          observedAt: new Date(clock.now).toISOString(), activity: "idle-at-prompt" });
        expect(state(), `bound=${bound}: the turn is over`).toEqual(["idle-at-prompt", bound ? "self-report" : "lifecycle-hooks"]);
        clock.now += 30 * 60_000; await svc.pollAllRunningTmuxSeats(db);
        expect(state()[0], `bound=${bound}: still idle 30 minutes on`).toBe("idle-at-prompt");
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
  });

  // A first sweep without a verified PID takes a name-matched file; a later one with it takes the PID's own file, whose
  // report can be older. That file's report decides from then on; one file's own older record is still dropped.
  function selfReportFiles() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-sessions-"));
    const clock = { now: Date.parse("2026-11-20T08:00:00Z") };
    const write = (file: string, record: Record<string, unknown>) => fs.writeFileSync(path.join(dir, file), JSON.stringify(record));
    const read: ClaudeSelfReportRead = { listFiles: (d) => fs.readdirSync(d), readFile: (f) => fs.readFileSync(f, "utf8"), isAlive: () => true };
    const verified = { pid: undefined as number | undefined };
    const svc = new SeatActivityService({
      tmux: { readPaneLastActivity: async () => clock.now / 1000 - 10 }, defaultWindowSeconds: 3, now: () => new Date(clock.now),
      selfReportReader: (sessionName, seatNodeId) => readClaudeSelfReportEvidence({ sessionsDir: dir, sessionName, seatNodeId, read,
        ...(verified.pid === undefined ? {} : { pid: verified.pid }) }),
    });
    const db = { prepare: () => ({ all: () => [{ session_name: NAME, node_id: SEAT, runtime: "claude-code", attachment_type: "tmux" }] }) } as unknown as Database.Database;
    const sweep = async () => { await svc.pollAllRunningTmuxSeats(db); const s = svc.getSeatState(SEAT)!; return [s.activity, s.decidedBy]; };
    return { dir, clock, write, verified, sweep };
  }

  it("#3605: the verified PID's own file decides once it's selected, though its report is older than the name match it replaces", async () => {
    const { dir, clock, write, verified, sweep } = selfReportFiles();
    try {
      const t1 = clock.now - 120_000;
      write("5000.json", { pid: 5000, name: NAME, status: "busy", statusUpdatedAt: clock.now }); // a name match, at T2
      write("4242.json", { pid: 4242, name: "Some Title", status: "idle", statusUpdatedAt: t1 }); // the seat's own, at T1 < T2
      expect(await sweep()).toEqual(["working", "self-report"]);
      verified.pid = 4242; // the seat's PID is verified now
      clock.now += 5_000;
      expect(await sweep()).toEqual(["idle-at-prompt", "self-report"]);
      clock.now += 60_000;
      expect(await sweep()).toEqual(["idle-at-prompt", "self-report"]); // unchanged later sweeps stay idle
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("#3605: the same file's older record is still dropped", async () => {
    const { dir, clock, write, verified, sweep } = selfReportFiles();
    try {
      verified.pid = 4242;
      write("4242.json", { pid: 4242, name: NAME, status: "busy", statusUpdatedAt: clock.now });
      expect(await sweep()).toEqual(["working", "self-report"]);
      write("4242.json", { pid: 4242, name: NAME, status: "idle", statusUpdatedAt: clock.now - 1_000 }); // out of order
      clock.now += 5_000;
      expect(await sweep()).toEqual(["working", "self-report"]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("#3605: a pane whose activity can't be read still retires an unread self-report on its second unread sweep", async () => {
    const clock = { now: 5_000_000 };
    let readable = true;
    const svc = new SeatActivityService({
      tmux: { readPaneLastActivity: async () => null }, defaultWindowSeconds: 3, now: () => new Date(clock.now),
      selfReportReader: (sessionName, seatNodeId) => readable
        ? { seatNodeId, sessionName, rung: "self-report", sourceId: "claude:pid-json", seq: clock.now, observedAt: new Date(clock.now).toISOString(), activity: "working" }
        : null,
    });
    const db = { prepare: () => ({ all: () => [{ session_name: NAME, node_id: SEAT, runtime: "claude-code", attachment_type: "tmux" }] }) } as unknown as Database.Database;
    await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.decidedBy).toBe("self-report");
    readable = false; clock.now += 1_000; await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.decidedBy, "one unread sweep keeps it").toBe("self-report");
    clock.now += 1_000; await svc.pollAllRunningTmuxSeats(db);
    expect(svc.getSeatState(SEAT)!.decidedBy).not.toBe("self-report");
    expect(svc.getSeatState(SEAT)!.activity).not.toBe("working");
  });

  it("a codex seat never consults self-report (rung absent by inventory) and shows the honest rung set", async () => {
    const { svc, db } = harness({ runtime: "codex", selfReport: "busy" });
    await svc.pollAllRunningTmuxSeats(db);
    const s = svc.getSeatState(SEAT)!;
    expect(s.decidedBy).toBe("window-sampling");
    expect(s.rungs.some((r) => r.rung === "self-report")).toBe(false); // absent, not guessed
    expect(s.rungs.find((r) => r.rung === "lifecycle-hooks")!.trust).toBe("trial");
  });
});
