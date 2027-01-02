// authLogin: sign in to Codex in a fresh attempt home inside the target home, then import only that attempt's login into
// the named profile. Every case runs a fake `codex` on PATH in a temp target home; the real codex never runs.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { authLogin, authSignOut, resolveCodexHome, type AuthLoginEvent, type AuthLoginOptions } from "../src/domain/codex-auth.js";

const SENTINEL = "SENTINEL_TOKEN_LOGIN_e5f6a7b8_DO_NOT_PRINT";
const URL = "https://auth.example.test/codex/device";
const CODE = "ABCD-1234";

// The device prompt in the shape codex prints it, with its ANSI colours, plus other output that must never be passed on.
const FAKE_CODEX = `#!/bin/sh
echo $$ > "$FAKE_CODEX_DIR/pid"
printf '%s\\n' "$*" > "$FAKE_CODEX_DIR/args"
printf '%s\\n' "$CODEX_HOME" > "$FAKE_CODEX_DIR/home"
grep -q '^cli_auth_credentials_store = "file"$' "$CODEX_HOME/config.toml" || exit 7
printf 'debug %s\\n' "$SENTINEL"
printf '\\n1. Open this link in your browser and sign in to your account\\n   \\033[94m${URL}\\033[0m\\n\\n'
printf '2. Enter this one-time code \\033[90m(expires in 15 minutes)\\033[0m\\n   \\033[94m${CODE}\\033[0m\\n\\n'
printf 'trace %s\\n' "$SENTINEL"
save() { printf '{"tokens":{"access_token":"%s"}}' "$SENTINEL" > "$CODEX_HOME/auth.json"; }
case "$FAKE_CODEX_MODE" in
  save) sleep 0.2; save; exit 0 ;;
  nofile) sleep 0.2; exit 0 ;;
  fail) sleep 0.2; exit 1 ;;
  hang) exec sleep 30 ;;
  stubborn) trap '' TERM; exec sleep 30 ;;
  change) sleep 0.2; printf 'changed by someone else' > "$FAKE_PROFILE"; save; exit 0 ;;
  pin) sleep 0.2; save; chmod 500 "$(dirname "$CODEX_HOME")"; exit 0 ;;
esac
exit 9
`;

let root: string;
let home: string;
let fakeDir: string;
let paths: ReturnType<typeof resolveCodexHome>;
let before: { auth: Buffer; config: Buffer };

function setUp(store = "file"): void {
  fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "active-login" } }), { mode: 0o600 });
  fs.writeFileSync(path.join(home, "config.toml"), `model = "m"\ncli_auth_credentials_store = "${store}"\n`);
  before = { auth: fs.readFileSync(path.join(home, "auth.json")), config: fs.readFileSync(path.join(home, "config.toml")) };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "codexauth-login-"));
  home = path.join(root, "home");
  fakeDir = path.join(root, "fake");
  fs.mkdirSync(home);
  fs.mkdirSync(fakeDir);
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, "codex"), FAKE_CODEX, { mode: 0o755 });
  paths = resolveCodexHome({ CODEX_HOME: home });
  setUp();
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const profile = (name = "work") => path.join(home, "auth-profiles", `${name}.json`);
const modeOf = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);

function run(mode: string, options: Partial<AuthLoginOptions> = {}, name = "work") {
  const events: AuthLoginEvent[] = [];
  const env = {
    PATH: `${path.join(root, "bin")}:${process.env.PATH ?? ""}`,
    FAKE_CODEX_MODE: mode, FAKE_CODEX_DIR: fakeDir, FAKE_PROFILE: profile(name), SENTINEL,
  };
  const onProgress = (event: AuthLoginEvent) => { events.push(event); options.onProgress?.(event); };
  return authLogin(paths, name, { env, heartbeatMs: 60_000, killGraceMs: 200, ...options, onProgress }).then((result) => ({ result, events }));
}

function expectTargetUnchanged(): void {
  expect(fs.readFileSync(path.join(home, "auth.json")).equals(before.auth)).toBe(true);
  expect(fs.readFileSync(path.join(home, "config.toml")).equals(before.config)).toBe(true);
}

function expectNoLeak(value: unknown): void {
  expect(JSON.stringify(value)).not.toContain(SENTINEL);
}

function codexStopped(): boolean {
  const pid = Number(fs.readFileSync(path.join(fakeDir, "pid"), "utf8"));
  try { process.kill(pid, 0); return false; } catch { return true; }
}

const loginDir = () => path.join(home, "auth-login");
const attempts = () => (fs.existsSync(loginDir()) ? fs.readdirSync(loginDir()) : []);

describe("authLogin", () => {
  it("saves the attempt's login into the profile, removes the attempt and activates nothing", async () => {
    const { result, events } = await run("save");
    expect(result).toMatchObject({ outcome: "saved", name: "work", replaced: false, profilePath: profile(), switchCommand: "rig auth switch work" });
    expect(result.attemptDir).toBeUndefined();
    expect(result.storeNote).toBeUndefined();
    expect(fs.readFileSync(profile(), "utf8")).toBe(`{"tokens":{"access_token":"${SENTINEL}"}}`);
    expect(modeOf(profile())).toBe("600");
    expect(attempts()).toEqual([]);
    expect(events.map((e) => e.state)).toEqual(["starting", "waiting", "signed_in"]);
    expect(events[1]).toEqual({ state: "waiting", verificationUrl: URL, userCode: CODE });
    expect(fs.readFileSync(path.join(fakeDir, "args"), "utf8").trim()).toBe("login --device-auth");
    expectNoLeak({ result, events });
    expectTargetUnchanged();
  });

  it("signs in inside a 0700 attempt home under <home>/auth-login/, never the target home", async () => {
    let seen: { home: string; mode: string } | undefined;
    const { result } = await run("save", {
      onProgress: (e) => {
        if (e.state !== "waiting") return;
        const attemptHome = fs.readFileSync(path.join(fakeDir, "home"), "utf8").trim();
        seen = { home: attemptHome, mode: modeOf(attemptHome) };
      },
    });
    expect(result.outcome).toBe("saved");
    expect(seen?.mode).toBe("700");
    expect(path.dirname(seen!.home)).toBe(loginDir());
    expect(modeOf(loginDir())).toBe("700");
  });

  it("emits the replaces notice before the code when the profile exists, and reports replaced", async () => {
    fs.mkdirSync(path.dirname(profile()), { recursive: true });
    fs.writeFileSync(profile(), "old login", { mode: 0o600 });
    const { result, events } = await run("save");
    expect(events.map((e) => e.state)).toEqual(["starting", "replaces", "waiting", "signed_in"]);
    expect(events[1]).toMatchObject({ state: "replaces", profile: "work" });
    expect(result).toMatchObject({ outcome: "saved", replaced: true });
    expect(fs.readFileSync(profile(), "utf8")).toContain(SENTINEL);
    expectTargetUnchanged();
  });

  it("does not save when the profile changed during the wait, and keeps the attempt", async () => {
    fs.mkdirSync(path.dirname(profile()), { recursive: true });
    fs.writeFileSync(profile(), "old login", { mode: 0o600 });
    const { result, events } = await run("change");
    expect(result.outcome).toBe("not_saved_profile_changed");
    expect(fs.readFileSync(profile(), "utf8")).toBe("changed by someone else");
    expect(result.attemptDir).toBeDefined();
    expect(fs.existsSync(path.join(result.attemptDir!, "auth.json"))).toBe(true);
    expectNoLeak({ result, events });
    expectTargetUnchanged();
  });

  // Another command holding the profile's lock (#5262). Its time is ahead, so a slow run never takes it for a stale one.
  function holdLock(): string {
    const lock = `${profile()}.lock`;
    fs.mkdirSync(lock, { recursive: true });
    const ahead = new Date(Date.now() + 60_000);
    fs.utimesSync(lock, ahead, ahead);
    return lock;
  }
  /** That command's save, as authSave's own: a new file renamed over the profile. */
  function otherSave(login: string): void {
    fs.writeFileSync(`${profile()}.other`, login, { mode: 0o600 });
    fs.renameSync(`${profile()}.other`, profile());
  }
  /** What that command does while the import waits for the lock, which is then released. */
  function whileWaiting(lock: string, meanwhile: () => void) {
    return vi.spyOn(Atomics, "wait").mockImplementationOnce(() => {
      meanwhile();
      fs.rmdirSync(lock);
      return "timed-out";
    });
  }

  it("doesn't replace a profile that another command writes while the import waits for its lock, and keeps the attempt (#5262)", async () => {
    let waited: ReturnType<typeof whileWaiting> | undefined;
    const { result } = await run("save", {
      onProgress: (e) => { if (e.state === "signed_in") waited = whileWaiting(holdLock(), () => otherSave("other login")); },
    });
    expect(waited).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe("not_saved_profile_changed");
    expect(fs.readFileSync(profile(), "utf8")).toBe("other login");
    expect(fs.readFileSync(path.join(result.attemptDir!, "auth.json"), "utf8")).toContain(SENTINEL);
    expectNoLeak(result);
  });

  it("goes ahead when the lock stays held, says so and keeps the attempt, which holds the login if the other command then replaces it (#5262)", async () => {
    let lock = "";
    const { result } = await run("save", { onProgress: (e) => { if (e.state === "signed_in") lock = holdLock(); } });
    expect(result).toMatchObject({ outcome: "saved", replaced: false, withoutLock: true });
    expect(fs.readFileSync(profile(), "utf8")).toContain(SENTINEL);
    const kept = path.join(result.attemptDir!, "auth.json");
    expect(fs.readFileSync(kept, "utf8")).toContain(SENTINEL);

    // A run while the other command still holds the lock: the profile has the login, but that command may yet replace it.
    expect((await run("fail")).result.earlierAttempts).toBeUndefined();
    expect(fs.existsSync(kept)).toBe(true);

    otherSave("other login");
    fs.rmdirSync(lock);
    // The run that made the attempt has ended: its record names this test's own process, which is still alive.
    const record = path.join(result.attemptDir!, "attempt.json");
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, "utf8")), pid: null, codexPid: null }));
    const next = await run("fail");
    expect(next.result.earlierAttempts).toEqual([{ name: "work", outcome: "not_saved_profile_changed", attemptDir: result.attemptDir }]);
    expect(fs.readFileSync(profile(), "utf8")).toBe("other login");
    expect(fs.existsSync(kept)).toBe(true);
  });

  it("removes the attempt it kept, without a report, once the profile holds that login (#5262)", async () => {
    let lock = "";
    const { result } = await run("save", { onProgress: (e) => { if (e.state === "signed_in") lock = holdLock(); } });
    expect(result.withoutLock).toBe(true);
    fs.rmdirSync(lock);
    const next = await run("fail");
    expect(next.result.earlierAttempts).toBeUndefined();
    expect(attempts()).toEqual([]);
  });

  it("reports a leftover saved when another run saves it and removes it first (#5262)", async () => {
    const leftover = path.join(loginDir(), "earlier");
    fs.mkdirSync(leftover, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(leftover, "attempt.json"), JSON.stringify({ name: "work", startedAt: "2026-01-01T00:00:00.000Z", profileStart: { absent: true } }));
    fs.writeFileSync(path.join(leftover, "auth.json"), `{"leftover":"${SENTINEL}"}`, { mode: 0o600 });
    const waited = whileWaiting(holdLock(), () => {
      otherSave(`{"leftover":"${SENTINEL}"}`);
      fs.rmSync(leftover, { recursive: true });
    });
    const { result } = await run("save");
    expect(waited).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ outcome: "saved", replaced: false, fromEarlierAttempt: true });
    expect(result.attemptDir).toBeUndefined();
    expect(result.earlierAttempts).toBeUndefined();
    expect(fs.existsSync(path.join(fakeDir, "args"))).toBe(false); // no new sign-in
  });

  it("keeps a leftover that another run saves first while a third command holds the lock (#5262)", async () => {
    const leftover = path.join(loginDir(), "earlier");
    fs.mkdirSync(leftover, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(leftover, "attempt.json"), JSON.stringify({ name: "work", startedAt: "2026-01-01T00:00:00.000Z", profileStart: { absent: true } }));
    fs.writeFileSync(path.join(leftover, "auth.json"), `{"leftover":"${SENTINEL}"}`, { mode: 0o600 });
    holdLock();
    vi.spyOn(Atomics, "wait").mockImplementationOnce(() => { otherSave(`{"leftover":"${SENTINEL}"}`); return "timed-out"; });
    const { result } = await run("save");
    expect(result).toMatchObject({ outcome: "saved", withoutLock: true, attemptDir: leftover, fromEarlierAttempt: true });
    expect(fs.existsSync(path.join(leftover, "auth.json"))).toBe(true);
  });

  it("names no kept folder when the run that saved it has removed that folder already (#5262)", async () => {
    const leftover = path.join(loginDir(), "earlier");
    fs.mkdirSync(leftover, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(leftover, "attempt.json"), JSON.stringify({ name: "work", startedAt: "2026-01-01T00:00:00.000Z", profileStart: { absent: true } }));
    fs.writeFileSync(path.join(leftover, "auth.json"), `{"leftover":"${SENTINEL}"}`, { mode: 0o600 });
    holdLock();
    vi.spyOn(Atomics, "wait").mockImplementationOnce(() => {
      otherSave(`{"leftover":"${SENTINEL}"}`);
      fs.rmSync(leftover, { recursive: true });
      return "timed-out";
    });
    const { result } = await run("save");
    expect(result).toMatchObject({ outcome: "saved", withoutLock: true, fromEarlierAttempt: true });
    expect(result.attemptDir).toBeUndefined();
  });

  it("reports signed in, not saved when codex exits 0 without writing auth.json", async () => {
    const { result, events } = await run("nofile");
    expect(result.outcome).toBe("signed_in_not_saved");
    expect(events.at(-1)).toEqual({ state: "signed_in" });
    expect(fs.existsSync(profile())).toBe(false);
    expect(attempts()).toEqual([]);
    expectTargetUnchanged();
  });

  it("reports failed when codex exits non-zero before saving", async () => {
    const { result, events } = await run("fail");
    expect(result.outcome).toBe("failed");
    expect(events.map((e) => e.state)).not.toContain("signed_in");
    expect(fs.existsSync(profile())).toBe(false);
    expect(attempts()).toEqual([]);
    expectTargetUnchanged();
  });

  it("stops codex on timeout, with SIGKILL when it ignores SIGTERM, and sends heartbeats while waiting", async () => {
    const { result, events } = await run("stubborn", { timeoutMs: 600, heartbeatMs: 100 });
    expect(result.outcome).toBe("timed_out");
    expect(codexStopped()).toBe(true);
    expect(events.filter((e) => e.state === "heartbeat").length).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(profile())).toBe(false);
    expect(attempts()).toEqual([]);
    expectNoLeak({ result, events });
    expectTargetUnchanged();
  });

  it("stops codex and reports cancelled when the signal aborts", async () => {
    const controller = new AbortController();
    const { result } = await run("hang", {
      signal: controller.signal,
      onProgress: (e) => { if (e.state === "waiting") setTimeout(() => controller.abort(), 50); },
    });
    expect(result.outcome).toBe("cancelled");
    expect(codexStopped()).toBe(true);
    expect(attempts()).toEqual([]);
    expectTargetUnchanged();
  });

  it("reconciles a leftover attempt with a login before starting a new sign-in", async () => {
    const leftover = path.join(loginDir(), "earlier");
    fs.mkdirSync(leftover, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(leftover, "attempt.json"), JSON.stringify({ name: "work", startedAt: "2026-01-01T00:00:00.000Z", profileStart: { absent: true } }));
    fs.writeFileSync(path.join(leftover, "auth.json"), `{"leftover":"${SENTINEL}"}`, { mode: 0o600 });
    const { result, events } = await run("fail");
    expect(result).toMatchObject({ outcome: "saved", name: "work", fromEarlierAttempt: true, replaced: false });
    expect(fs.readFileSync(profile(), "utf8")).toBe(`{"leftover":"${SENTINEL}"}`);
    expect(fs.existsSync(path.join(fakeDir, "pid"))).toBe(false);
    expect(attempts()).toEqual([]);
    expectNoLeak({ result, events });
    expectTargetUnchanged();
  });

  it("adds a store note when the target home keeps logins in the keyring", async () => {
    setUp("keyring");
    const { result } = await run("save");
    expect(result.outcome).toBe("saved");
    expect(result.storeNote).toMatch(/rig auth switch.*auth\.json.*keyring/);
    expectTargetUnchanged();
  });

  it("refuses a symlinked auth-login folder without starting codex", async () => {
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, loginDir());
    const { result } = await run("save");
    expect(result).toMatchObject({ outcome: "refused", reason: "unsafe_path" });
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.existsSync(path.join(fakeDir, "pid"))).toBe(false);
    expectTargetUnchanged();
  });

  it("reports an attempt folder it couldn't remove after a save, and a later run removes it as that save, not a changed profile", async () => {
    const first = await run("pin");
    expect(first.result).toMatchObject({ outcome: "saved", replaced: false });
    expect(first.result.attemptDir).toBeDefined();
    expect(fs.existsSync(first.result.attemptDir!)).toBe(true);
    const savedBytes = fs.readFileSync(profile());
    const second = await run("fail");
    expect(second.events.filter((e) => e.state === "earlier_attempt")).toEqual([]);
    expect(second.result.earlierAttempts).toBeUndefined();
    expect(fs.readFileSync(profile()).equals(savedBytes)).toBe(true);
    expect(attempts()).toEqual([]);
    expectNoLeak({ first, second });
  });

  it("a sign-out also removes the copy a login left behind, so the next login doesn't bring the profile back", async () => {
    const first = await run("save");
    expect(first.result.outcome).toBe("saved");
    // Recreate the state just after saving. A failed recursive removal can leave an empty folder.
    const left = path.join(loginDir(), "interrupted");
    fs.mkdirSync(left, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(left, "attempt.json"), JSON.stringify({ name: "work", startedAt: "2026-01-01T00:00:00.000Z",
      deadline: "2026-01-01T00:16:00.000Z", pid: 2 ** 22 + 12345, codexPid: 2 ** 22 + 12346, profileStart: { absent: true } }), { mode: 0o600 });
    fs.copyFileSync(profile(), path.join(left, "auth.json"));
    expect(fs.existsSync(path.join(left, "auth.json"))).toBe(true);
    const signedOut = authSignOut(paths, "work");
    expect(signedOut).toMatchObject({ removedProfiles: ["work"], removedStagedLogins: 1, notRemoved: [] });
    expect(attempts()).toEqual([]);
    const next = await run("fail", {}, "other");
    expect(next.result).toMatchObject({ outcome: "failed", name: "other" });
    expect(next.result.earlierAttempts).toBeUndefined();
    expect(fs.existsSync(profile())).toBe(false);
    expectNoLeak({ signedOut, next });
    expectTargetUnchanged();
  });

  it("leaves an attempt with no login yet alone until its deadline, since its PIDs may belong to another host or container", async () => {
    const attempt = (id: string, deadline: number) => {
      const dir = path.join(loginDir(), id);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, "attempt.json"), JSON.stringify({ name: "elsewhere", startedAt: new Date().toISOString(),
        deadline: new Date(deadline).toISOString(), pid: 2 ** 22 + 12345, codexPid: 2 ** 22 + 12346, profileStart: { absent: true } }));
      return dir;
    };
    const waiting = attempt("waiting", Date.now() + 600_000), over = attempt("over", Date.now() - 600_000);
    const { result } = await run("fail");
    expect(fs.existsSync(waiting)).toBe(true);
    expect(fs.existsSync(over)).toBe(false);
    expect(result.earlierAttempts).toEqual([{ name: "elsewhere", outcome: "failed" }]);
  });

  it("leaves an attempt alone, reported unknown, while its codex is alive past the deadline", async () => {
    const leftover = path.join(loginDir(), "orphan");
    fs.mkdirSync(leftover, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(leftover, "attempt.json"), JSON.stringify({ name: "work", startedAt: "2026-01-01T00:00:00.000Z",
      deadline: "2026-01-01T00:16:00.000Z", pid: 2 ** 22 + 12345, codexPid: process.pid, profileStart: { absent: true } }));
    fs.writeFileSync(path.join(leftover, "auth.json"), `{"leftover":"${SENTINEL}"}`, { mode: 0o600 });
    const { result } = await run("fail");
    expect(result.earlierAttempts).toEqual([{ name: "work", outcome: "unknown", attemptDir: leftover }]);
    expect(fs.existsSync(profile())).toBe(false);
    expect(fs.existsSync(path.join(leftover, "auth.json"))).toBe(true);
  });

  it("removes, without a report, a leftover whose login is already the profile byte for byte (its save succeeded)", async () => {
    fs.mkdirSync(path.dirname(profile()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(profile(), `{"saved":"${SENTINEL}"}`, { mode: 0o600 });
    const leftover = path.join(loginDir(), "kept");
    fs.mkdirSync(leftover, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(leftover, "attempt.json"), JSON.stringify({ name: "work", startedAt: "2026-01-01T00:00:00.000Z",
      deadline: "2026-01-01T00:16:00.000Z", pid: 2 ** 22 + 12345, profileStart: { absent: true } }));
    fs.writeFileSync(path.join(leftover, "auth.json"), `{"saved":"${SENTINEL}"}`, { mode: 0o600 });
    const { result } = await run("fail");
    expect(result.earlierAttempts).toBeUndefined();
    expect(attempts()).toEqual([]);
    expect(fs.readFileSync(profile(), "utf8")).toBe(`{"saved":"${SENTINEL}"}`);
  });

  it("never touches an attempt home another run is still making, and removes one abandoned for over an hour", async () => {
    const making = path.join(loginDir(), ".1-aaaa.new");
    const abandoned = path.join(loginDir(), ".2-bbbb.new");
    for (const dir of [making, abandoned]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, "config.toml"), 'cli_auth_credentials_store = "file"\n');
    }
    const hourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(abandoned, hourAgo, hourAgo);
    const { result } = await run("fail");
    expect(result.outcome).toBe("failed");
    expect(result.earlierAttempts).toBeUndefined();
    expect(attempts()).toEqual([".1-aaaa.new"]);
  });

  it("makes its attempt home under a dot name and renames it into place whole", async () => {
    const seen: string[][] = [];
    await run("save", { onProgress: (e) => { if (e.state === "waiting") seen.push(attempts()); } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(1);
    expect(seen[0]![0]).toMatch(/^\d+-[0-9a-f]{8}$/);
    expect(fs.readFileSync(path.join(fakeDir, "home"), "utf8").trim()).toBe(path.join(loginDir(), seen[0]![0]!));
  });

  it("a login that starts while another is still making its attempt home leaves that home alone, and both finish", async () => {
    // Another run's reconcile is set off at the moment this one writes its attempt record: authLogin reconciles
    // synchronously before its first await, so it runs exactly then.
    const write = fs.writeFileSync;
    const homes = new Set<string>(); // each login's attempt home, by id, whether staged or in place
    let other: ReturnType<typeof run> | undefined;
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof file === "string" && file.endsWith("attempt.json.tmp")) {
        // Noted before the other login starts: it writes its own record here too, before run() returns.
        const isFirst = homes.size === 0;
        homes.add(path.basename(path.dirname(file)).replace(/^\.|\.new$/g, ""));
        if (isFirst) other = run("fail", {}, "other");
      }
      return (write as (...a: unknown[]) => void)(file, ...rest);
    }) as typeof fs.writeFileSync);
    try {
      const first = await run("save");
      expect(other).toBeDefined();
      const second = await other!;
      expect(first.result).toMatchObject({ outcome: "saved", name: "work" });
      expect(fs.existsSync(profile())).toBe(true);
      expect(second.result.outcome).toBe("failed");
      expect(second.result.earlierAttempts).toBeUndefined();
      expect(homes.size).toBe(2); // this login and exactly one other
    } finally {
      spy.mockRestore();
    }
  });
});

