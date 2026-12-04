import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireDaemonStartLock, type StaleLockCheck } from "../src/daemon-start-lock.js";

const BOOT = Date.parse("2026-12-01T00:00:00Z");
const PAST = BOOT - 60_000;
const CURRENT = BOOT + 60_000;
const header = (bootId = "previous", startedAt = PAST) => JSON.stringify({ launcherPid: 4242, bootId, startedAt: new Date(startedAt).toISOString() }) + "\n";
let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-incomplete-lock-")); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });
const file = () => path.join(home, "daemon-start.lock");
const check = (extra: Partial<StaleLockCheck> = {}): StaleLockCheck => ({ bootId: "current", bootedAtMs: BOOT, pidNamespace: "host", processLiveness: () => "unknown", ...extra });
function write(raw: string, time = PAST) { fs.writeFileSync(file(), raw); fs.utimesSync(file(), time / 1000, time / 1000); }
function retained(raw: string, stale = check()) {
  const ino = fs.statSync(file()).ino;
  expect(() => acquireDaemonStartLock(home, stale)).toThrow(/already reserved/);
  expect(fs.statSync(file()).ino).toBe(ino);
  expect(fs.readFileSync(file(), "utf8")).toBe(raw);
  expect(fs.readdirSync(home).filter(name => name.includes(".abandoned-"))).toEqual([]);
}

describe("an incomplete reservation from before boot uses the existing archive claim (#4442)", () => {
  it.each([
    ["empty", ""],
    ["truncated first record", '{"launcherPid":'],
    ["non-object JSON", "null\n"],
    ["array JSON", "[]\n"],
    ["missing identity", "{}\n"],
    ["invalid time", '{"launcherPid":4242,"startedAt":"invalid"}\n'],
    ["valid header and truncated child", header() + '{"childPid":'],
    ["valid time but no PID", JSON.stringify({ startedAt: new Date(PAST).toISOString() }) + "\n"],
  ])("archives %s, preserving the raw bytes", (_name, raw) => {
    write(raw);
    const ino = fs.statSync(file()).ino;
    const lock = acquireDaemonStartLock(home, _name === "invalid time" ? check({ processLiveness: () => "dead" }) : check());
    try {
      expect(lock.archived).toContain(".abandoned-");
      expect(fs.readFileSync(lock.archived!, "utf8")).toBe(raw);
      expect(fs.statSync(lock.archived!).ino).toBe(ino);
      expect(fs.statSync(file()).ino).not.toBe(ino);
      expect(JSON.parse(fs.readFileSync(file(), "utf8").trim())).toMatchObject({ launcherPid: process.pid, bootId: "current" });
      expect(fs.readdirSync(home).filter(name => name.includes(".claim-"))).toEqual([]);
    } finally { lock.release(); }
  });

  it("uses observed mtime for the archive name when no valid start time exists", () => {
    write("");
    const lock = acquireDaemonStartLock(home, check());
    try { expect(path.basename(lock.archived!)).toMatch(/^daemon-start\.lock\.abandoned-20261130T235900Z-/); }
    finally { lock.release(); }
  });

  it.each(["", '{"launcherPid":', "null\n", header("current", CURRENT) + '{"childPid":'])(
    "keeps current-boot incomplete bytes %s", raw => { write(raw, CURRENT); retained(raw); });

  it("keeps an empty file whose mtime is exactly the boot boundary", () => { write("", BOOT); retained(""); });
  it("a current boot ID wins over an old mtime when the child record is truncated", () => {
    const raw = header("current") + '{"childPid":'; write(raw); retained(raw);
  });
  it("a valid current start time keeps an incomplete old-mtime file when boot IDs are absent", () => {
    const raw = JSON.stringify({ startedAt: new Date(CURRENT).toISOString() }) + "\n"; write(raw); retained(raw, check({ bootId: undefined }));
  });
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "keeps a missing-identity reservation when the boot time is unknown (%s)", bootedAtMs => { write(""); retained("", check({ bootId: undefined, bootedAtMs })); });
  it("does not ignore a current-boot record after an unreadable line", () => {
    const raw = '{"broken":\n' + header("current"); write(raw); retained(raw);
  });

  it("keeps a replacement inode written after inspection", () => {
    write(""); const replacement = header("current", CURRENT);
    expect(() => acquireDaemonStartLock(home, check({ afterInspect: () => { fs.renameSync(file(), file() + ".old"); fs.writeFileSync(file(), replacement); } }))).toThrow(/already reserved/);
    expect(fs.readFileSync(file(), "utf8")).toBe(replacement);
  });
  it("keeps changed content even if its old mtime is restored", () => {
    write(""); const changed = "{}\n";
    expect(() => acquireDaemonStartLock(home, check({ afterInspect: () => write(changed) }))).toThrow(/already reserved/);
    expect(fs.readFileSync(file(), "utf8")).toBe(changed);
  });
  it("keeps an unchanged incomplete file touched after inspection", () => {
    write(""); retained("", check({ afterInspect: () => fs.utimesSync(file(), CURRENT / 1000, CURRENT / 1000) }));
  });
  it("keeps the named crash-held claim limit", () => {
    write(""); fs.linkSync(file(), file() + ".claim-" + fs.statSync(file()).ino); retained("");
  });
  it("retains complete-record same-boot recovery when both processes are gone", () => {
    const raw = header("current", CURRENT) + JSON.stringify({ childPid: 5151, pidNamespace: "host" }) + "\n"; write(raw, CURRENT);
    const lock = acquireDaemonStartLock(home, check({ processLiveness: () => "dead" }));
    try { expect(fs.readFileSync(lock.archived!, "utf8")).toContain('"reason":"launcher-and-child-gone"'); }
    finally { lock.release(); }
  });
  it("keeps a complete same-boot launch with a live child", () => {
    const raw = header("current", CURRENT) + JSON.stringify({ childPid: 5151, pidNamespace: "host" }) + "\n"; write(raw, CURRENT); retained(raw, check({ processLiveness: pid => pid === 5151 ? "alive" : "dead" }));
  });
});


describe("incomplete timestamp fallback keeps the recorded PID checks", () => {
  const noBootId = () => JSON.stringify({ launcherPid: 4242, startedAt: new Date(PAST).toISOString() }) + '\n{"childPid":';
  it.each(["unknown", "alive"] as const)("keeps an incomplete no-boot-ID reservation when its launcher is %s", liveness => {
    const raw = noBootId(); write(raw);
    retained(raw, check({ processLiveness: () => liveness }));
  });
  it("archives an incomplete no-boot-ID reservation when its recorded launcher is dead", () => {
    const raw = noBootId(); write(raw);
    const lock = acquireDaemonStartLock(home, check({ processLiveness: () => "dead" }));
    try { expect(fs.readFileSync(lock.archived!, "utf8")).toBe(raw); }
    finally { lock.release(); }
  });
  it("still uses a positive earlier-boot ID when the PID number has been reused", () => {
    const raw = header() + '{"childPid":'; write(raw);
    const lock = acquireDaemonStartLock(home, check({ processLiveness: () => "alive" }));
    try { expect(fs.readFileSync(lock.archived!, "utf8")).toBe(raw); }
    finally { lock.release(); }
  });
});
