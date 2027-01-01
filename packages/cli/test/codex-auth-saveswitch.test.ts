// OPR.0.4.1.29 — save / switch / list: file-snapshot mode-guard, never echo contents.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { resolveCodexHome, authSave, authSwitch, authList, authStatus, authSignOut } from "../src/lib/codex-auth.js";

const SENTINEL = "SENTINEL_TOKEN_MUST_NEVER_APPEAR_sk-xyz789";
let home: string;
let paths: ReturnType<typeof resolveCodexHome>;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "codexauth-ss-"));
  paths = resolveCodexHome({ CODEX_HOME: home });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const writeActive = (mode = 0o600) => {
  fs.writeFileSync(paths.activeAuth, JSON.stringify({ OPENAI_API_KEY: SENTINEL }), { mode });
  fs.chmodSync(paths.activeAuth, mode);
};

describe("authSave (snapshot active auth -> named profile, 0600, no content echo)", () => {
  it("snapshots the active auth file into a 0600 profile and reports only name/path/mode", () => {
    writeActive();
    const r = authSave(paths, "work");
    expect(r).toMatchObject({ ok: true, name: "work", mode: "600" });
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
    const saved = path.join(paths.profileDir, "work.json");
    expect(fs.existsSync(saved)).toBe(true);
    expect((fs.statSync(saved).mode & 0o777).toString(8)).toBe("600");
    expect((fs.statSync(paths.profileDir).mode & 0o777).toString(8)).toBe("700");
  });

  it("reports not_configured when there is no active auth file", () => {
    expect(authSave(paths, "work")).toEqual({ ok: false, reason: "not_configured" });
  });

  it("rejects an invalid profile name fail-closed", () => {
    writeActive();
    expect(authSave(paths, "../evil")).toEqual({ ok: false, reason: "invalid_profile" });
  });

  it("refuses to write through a symlink target (unsafe_path)", () => {
    writeActive();
    fs.mkdirSync(paths.profileDir, { recursive: true });
    const outside = path.join(home, "outside.json");
    fs.symlinkSync(outside, path.join(paths.profileDir, "work.json"));
    expect(authSave(paths, "work")).toEqual({ ok: false, reason: "unsafe_path" });
    expect(fs.existsSync(outside)).toBe(false); // never wrote through the link
  });
});

describe("authSave takes the profile's lock, so two writers never overwrite each other unseen (#5262)", () => {
  const profile = () => path.join(paths.profileDir, "work.json");
  const lock = () => `${profile()}.lock`;
  const active = () => fs.readFileSync(paths.activeAuth, "utf8");
  const OTHER = JSON.stringify({ OPENAI_API_KEY: "another-login" });

  /** Another command part-way through saving this profile: it holds the lock until `authSave` waits for it, then puts
   *  its login there, and can also replace the active login, as a switch does. Resolves once the lock is held. A save
   *  that never waits leaves it to give up, with exit code 1. */
  async function otherSave(opts: { replacesActive?: string } = {}): Promise<{ exited: Promise<number | null> }> {
    fs.mkdirSync(paths.profileDir, { recursive: true });
    const waiting = path.join(home, "the-save-waits");
    const child = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      const [profile, active, login, nextActive, waiting] = JSON.parse(process.argv[1]);
      fs.writeFileSync(profile + ".other", login, { mode: 0o600 });
      fs.mkdirSync(profile + ".lock");
      const cell = new Int32Array(new SharedArrayBuffer(4)), giveUp = Date.now() + 5000;
      while (!fs.existsSync(waiting)) { if (Date.now() > giveUp) process.exit(1); Atomics.wait(cell, 0, 0, 1); }
      if (nextActive) { fs.writeFileSync(active + ".other", nextActive, { mode: 0o600 }); fs.renameSync(active + ".other", active); }
      fs.renameSync(profile + ".other", profile);
      fs.rmdirSync(profile + ".lock");
    `, JSON.stringify([profile(), paths.activeAuth, OTHER, opts.replacesActive ?? null, waiting])], { stdio: "ignore" });
    const wait = Atomics.wait as (...args: unknown[]) => "ok" | "not-equal" | "timed-out";
    vi.spyOn(Atomics, "wait").mockImplementationOnce(((...args: unknown[]) => {
      fs.writeFileSync(waiting, "");
      return wait(...args);
    }) as typeof Atomics.wait);
    let done = false;
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => { done = true; resolve(code); }));
    while (!fs.existsSync(lock()) && !done) await new Promise((r) => setTimeout(r, 2));
    return { exited };
  }

  it("a save behind another one waits, then replaces its login and says so", async () => {
    writeActive();
    const { exited } = await otherSave();
    const r = authSave(paths, "work");
    expect(await exited).toBe(0);
    expect(r).toEqual({ ok: true, name: "work", path: profile(), mode: "600", replaced: true });
    expect(fs.readFileSync(profile(), "utf8")).toBe(active());
    expect(fs.existsSync(lock())).toBe(false);
  });

  it("a save that must not replace anything finds the other one's login, and leaves it", async () => {
    writeActive();
    const { exited } = await otherSave();
    const r = authSave(paths, "work", "absent");
    expect(await exited).toBe(0);
    expect(r).toEqual({ ok: false, reason: "name_taken" });
    expect(fs.readFileSync(profile(), "utf8")).toBe(OTHER);
    expect(fs.existsSync(lock())).toBe(false);
  });

  it("a link at the name counts as taken for a save that must not replace anything", () => {
    writeActive();
    fs.mkdirSync(paths.profileDir, { recursive: true });
    fs.symlinkSync(path.join(home, "nowhere.json"), profile());
    expect(authSave(paths, "work", "absent")).toEqual({ ok: false, reason: "name_taken" });
  });

  it("a taken name is refused also when there is no login to save", () => {
    fs.mkdirSync(paths.profileDir, { recursive: true });
    fs.writeFileSync(profile(), OTHER, { mode: 0o600 });
    expect(authSave(paths, "work", "absent")).toEqual({ ok: false, reason: "name_taken" });
    expect(authSave(paths, "work")).toEqual({ ok: false, reason: "not_configured" });
    expect(fs.readFileSync(profile(), "utf8")).toBe(OTHER);
  });

  it("a save saves the login that is active once it has the lock, not one replaced while it waited", async () => {
    writeActive();
    const next = JSON.stringify({ OPENAI_API_KEY: "signed-in-meanwhile" });
    const { exited } = await otherSave({ replacesActive: next });
    const r = authSave(paths, "work");
    expect(await exited).toBe(0);
    expect(r).toMatchObject({ ok: true, replaced: true });
    expect(fs.readFileSync(profile(), "utf8")).toBe(next);
  });

  it("a lock left by a crashed command is taken over", () => {
    writeActive();
    fs.mkdirSync(lock(), { recursive: true });
    const old = Date.now() / 1000 - 10;
    fs.utimesSync(lock(), old, old);
    expect(authSave(paths, "work")).toEqual({ ok: true, name: "work", path: profile(), mode: "600", replaced: false });
    expect(fs.existsSync(lock())).toBe(false);
  });

  it("a save whose lock was taken over while it ran leaves the other command's lock", () => {
    writeActive();
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      rename(from, to);
      fs.rmdirSync(lock());
      fs.mkdirSync(lock());
      const later = Date.now() / 1000 + 3; // a takeover comes only once the first lock is stale
      fs.utimesSync(lock(), later, later);
    });
    expect(authSave(paths, "work")).toMatchObject({ ok: true, replaced: false });
    expect(fs.existsSync(lock())).toBe(true);
  });

  it("a lock still held when the wait ends doesn't stop the save, which says so; the lock never shows as a profile", () => {
    writeActive();
    fs.mkdirSync(lock(), { recursive: true });
    const began = Date.now();
    expect(authSave(paths, "work")).toMatchObject({ ok: true, replaced: false, withoutLock: true });
    expect(Date.now() - began).toBeLessThan(1_500);
    expect(fs.readFileSync(profile(), "utf8")).toBe(active());
    expect(fs.existsSync(lock())).toBe(true); // the other command's, so it isn't removed
    expect(authList(paths)).toEqual(["work"]);
    expect(authStatus(paths, { loginStatus: () => "logged_in" }).profileCount).toBe(1);
    expect(authSignOut(paths)).toMatchObject({ outcome: "signed_out", removedProfiles: ["work"], unchecked: [], notRemoved: [] });
  });
});

describe("authSwitch (activate a saved profile, restart note, no content echo)", () => {
  it("copies the profile to the active auth at 0600 and returns a restart note, no secret", () => {
    writeActive();
    authSave(paths, "work");
    fs.rmSync(paths.activeAuth);
    const r = authSwitch(paths, "work");
    expect(r).toMatchObject({ ok: true, name: "work", mode: "600" });
    if (r.ok) expect(r.note).toMatch(/restart/i);
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
    expect((fs.statSync(paths.activeAuth).mode & 0o777).toString(8)).toBe("600");
  });

  it("reports missing_profile for an unsaved profile", () => {
    expect(authSwitch(paths, "ghost")).toEqual({ ok: false, reason: "missing_profile" });
  });

  it("refuses to overwrite an active auth that has unsafe permissions", () => {
    writeActive();
    authSave(paths, "work");
    fs.chmodSync(paths.activeAuth, 0o644);
    expect(authSwitch(paths, "work")).toEqual({ ok: false, reason: "unsafe_permissions" });
  });

  it("refuses a symlinked active auth and never writes profile bytes through it (unsafe_path)", () => {
    writeActive();
    authSave(paths, "work");
    // Replace the active auth with a symlink pointing OUTSIDE CODEX_HOME. copyFileSync would otherwise
    // follow it and write the profile's secret bytes to `outside`, escaping the managed boundary.
    const outside = path.join(home, "outside-target.json");
    fs.writeFileSync(outside, JSON.stringify({ note: "untouched" }), { mode: 0o600 });
    fs.rmSync(paths.activeAuth);
    fs.symlinkSync(outside, paths.activeAuth);
    expect(authSwitch(paths, "work")).toEqual({ ok: false, reason: "unsafe_path" });
    expect(fs.lstatSync(paths.activeAuth).isSymbolicLink()).toBe(true); // link not clobbered
    expect(fs.readFileSync(outside, "utf8")).toContain("untouched"); // target never written through
    expect(fs.readFileSync(outside, "utf8")).not.toContain(SENTINEL);
  });
});

describe("authList", () => {
  it("lists saved profile names sorted, never reading contents", () => {
    writeActive();
    authSave(paths, "team-b");
    authSave(paths, "acct-a");
    expect(authList(paths)).toEqual(["acct-a", "team-b"]);
  });
  it("returns [] when no profile dir", () => {
    expect(authList(paths)).toEqual([]);
  });
});
