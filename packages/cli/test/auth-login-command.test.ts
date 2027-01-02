import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand } from "../src/commands/auth.js";
import type { CrossHostResult, RunCrossHostCommandOpts } from "../src/cross-host-executor.js";
import type { HostEntry } from "../src/host-registry.js";

// #3628 step 2: `rig auth login <profile>` signs in to Codex in a fresh home of its own inside the target home, shows
// only the link and one-time code, and saves only that attempt's login as the named profile. Nothing is activated.
// These run the real command and library against a fake `codex`; nothing signs in and no real home is touched.

const SENTINEL = "SENTINEL_TOKEN_CLI_LOGIN_9c1d_DO_NOT_PRINT";
const FAKE_CODEX = `#!/bin/sh
grep -q '^cli_auth_credentials_store = "file"$' "$CODEX_HOME/config.toml" || exit 7
printf 'debug %s\\n' "$SENTINEL"
printf 'stderr %s\\n' "$SENTINEL" >&2
printf '\\n1. Open this link in your browser and sign in to your account\\n   \\033[94mhttps://auth.example.test/codex/device\\033[0m\\n\\n'
printf '2. Enter this one-time code \\033[90m(expires in 15 minutes)\\033[0m\\n   \\033[94mWXYZ-5678\\033[0m\\n\\n'
case "$FAKE_CODEX_MODE" in
  save) sleep 0.2; printf '{"tokens":{"access_token":"%s"}}' "$SENTINEL" > "$CODEX_HOME/auth.json"; exit 0 ;;
  nofile) sleep 0.2; exit 0 ;;
  fail) sleep 0.2; exit 1 ;;
esac
exit 9
`;

let root: string;
let home: string;
let bin: string;

async function capture(run: () => Promise<unknown>): Promise<{ out: string; err: string; code: number | undefined }> {
  const out: string[] = [], err: string[] = [];
  const log = console.log, error = console.error, write = process.stdout.write, writeErr = process.stderr.write, exit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => void err.push(a.map(String).join(" "));
  process.stdout.write = ((chunk: string) => { out.push(String(chunk).replace(/\n$/, "")); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => { err.push(String(chunk).replace(/\n$/, "")); return true; }) as typeof process.stderr.write;
  let code: number | undefined;
  try {
    await run();
    code = process.exitCode as number | undefined;
  } finally {
    console.log = log; console.error = error; process.stdout.write = write; process.stderr.write = writeErr; process.exitCode = exit;
  }
  return { out: out.join("\n"), err: err.join("\n"), code };
}

const login = (mode: string, args: string[] = []) => capture(() =>
  authCommand({ env: { HOME: root, PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_CODEX_MODE: mode, SENTINEL } })
    .parseAsync(["login", "work", "--codex-home", home, ...args], { from: "user" }));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "auth-login-cli-"));
  home = path.join(root, "home");
  bin = path.join(root, "bin");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "codex"), FAKE_CODEX, { mode: 0o755 });
  fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "active-login" } }), { mode: 0o600 });
  fs.writeFileSync(path.join(home, "config.toml"), 'model = "m"\n');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("rig auth login", () => {
  it("shows only the link and code, saves the attempt's login as the profile, and activates nothing", async () => {
    const before = fs.readFileSync(path.join(home, "auth.json"));
    const r = await login("save");
    expect(r.code ?? 0).toBe(0);
    const lines = r.out.split("\n");
    expect(lines).toContain(`codex_home: ${home}`);
    expect(lines).toContain("verification_url: https://auth.example.test/codex/device");
    expect(lines).toContain("user_code: WXYZ-5678");
    expect(lines).toContain("outcome: saved");
    expect(lines).toContain("saved_profile: work");
    expect(lines).toContain("replaced_profile: no");
    expect(lines).toContain(`activate_with: rig auth switch work --codex-home ${home}`);
    expect(lines.indexOf("user_code: WXYZ-5678")).toBeLessThan(lines.indexOf("outcome: saved"));
    expect(`${r.out}\n${r.err}`).not.toContain(SENTINEL);
    expect(fs.readFileSync(path.join(home, "auth.json"))).toEqual(before);
    expect(fs.readFileSync(path.join(home, "auth-profiles", "work.json"), "utf8")).toContain(SENTINEL);
    expect(fs.readdirSync(path.join(home, "auth-login"))).toEqual([]);
  });

  it("says before the code that it replaces an existing profile, and reports it replaced", async () => {
    fs.mkdirSync(path.join(home, "auth-profiles"), { mode: 0o700 });
    fs.writeFileSync(path.join(home, "auth-profiles", "work.json"), "{}", { mode: 0o600 });
    const r = await login("save");
    const lines = r.out.split("\n");
    const replaces = lines.findIndex((l) => l.startsWith("note: This replaces the existing profile"));
    expect(replaces).toBeGreaterThanOrEqual(0);
    expect(replaces).toBeLessThan(lines.indexOf("user_code: WXYZ-5678"));
    expect(lines).toContain("replaced_profile: yes");
  });

  it("says when it saved without waiting for another command saving that profile, and names the login it kept (#5262)", async () => {
    const lock = path.join(home, "auth-profiles", "work.json.lock");
    fs.mkdirSync(lock, { recursive: true });
    const ahead = new Date(Date.now() + 60_000);
    fs.utimesSync(lock, ahead, ahead); // never taken for a stale one
    const r = await login("save");
    const kept = path.join(home, "auth-login", fs.readdirSync(path.join(home, "auth-login"))[0]!);
    const lines = r.out.split("\n");
    expect(r.code ?? 0).toBe(0);
    expect(lines).toContain("outcome: saved");
    expect(lines).toContain("note: another command may be saving this profile; this save didn't wait for it to finish, so check which login the profile holds.");
    expect(lines.filter((l) => l.includes(kept))).toEqual([expect.stringMatching(/^note: This sign-in's login is kept as well/)]);
    expect(fs.existsSync(path.join(kept, "auth.json"))).toBe(true);
  });

  it("reports signed in, not saved, and fails, with a non-zero exit and nothing saved", async () => {
    const notSaved = await login("nofile");
    expect(notSaved.out.split("\n")).toContain("outcome: signed_in_not_saved");
    expect(notSaved.code).toBe(1);
    const failed = await login("fail");
    expect(failed.out.split("\n")).toContain("outcome: failed");
    expect(failed.code).toBe(1);
    expect(fs.existsSync(path.join(home, "auth-profiles", "work.json"))).toBe(false);
  });
});

describe("rig auth login --host", () => {
  const REGISTRY = { ok: true as const, registry: { hosts: [{ id: "box-ssh", transport: "ssh", target: "box.local" }] as HostEntry[] } };
  const remote = (reply: CrossHostResult, seen: { argv?: readonly string[]; streamed?: boolean }) => ({
    hostRegistryLoader: () => REGISTRY,
    selfHostId: async () => "host-a",
    crossHostRun: async (_host: HostEntry, argv: readonly string[], opts?: RunCrossHostCommandOpts) => {
      seen.argv = argv;
      seen.streamed = typeof opts?.onStdout === "function";
      opts?.onStdout?.("verification_url: https://auth.example.test/codex/device\nuser_code: WXYZ-5678\n");
      return reply;
    },
  });

  it("runs the same login on that machine, streaming its link and code as they arrive", async () => {
    const seen: { argv?: readonly string[]; streamed?: boolean } = {};
    const r = await capture(() => authCommand({ env: { HOME: root }, host: remote(
      { ok: true, failedStep: "none", stdout: "verification_url: https://auth.example.test/codex/device\nuser_code: WXYZ-5678\n", stderr: "", remoteExitCode: 0 }, seen) })
      .parseAsync(["login", "work", "--host", "box-ssh", "--codex-home", "/srv/codex"], { from: "user" }));
    expect(seen.argv).toEqual(["rig", "auth", "login", "work", "--via-host", "box-ssh", "--runtime", "codex", "--codex-home", "/srv/codex"]);
    expect(seen.streamed).toBe(true);
    expect(r.out.split("\n").filter((l) => l === "user_code: WXYZ-5678")).toHaveLength(1);
  });

  it("says the outcome is unknown when the connection drops, and names the read to run first", async () => {
    const r = await capture(() => authCommand({ env: { HOME: root }, host: remote(
      { ok: false, failedStep: "ssh-unreachable", sshStderr: "Connection closed" }, {}) })
      .parseAsync(["login", "work", "--host", "box-ssh"], { from: "user" }));
    expect(r.err).toContain("remote-outcome-unknown");
    expect(r.err).toContain("rig auth list --host box-ssh");
    expect(r.code).toBe(1);
  });
});

describe("rig auth login, review fixes (dev-review2 on f6fd307cc)", () => {
  it("run for another machine (--via-host), names the switch with that machine's --host (B1)", async () => {
    const r = await login("save", ["--via-host", "box-ssh"]);
    expect(r.out.split("\n")).toContain(`activate_with: rig auth switch work --host box-ssh --codex-home ${home}`);
  });

  it("refuses a --timeout past Node's timer limit, which would stop the sign-in at once (N1)", async () => {
    const r = await login("save", ["--timeout", "3000000"]);
    expect(r.err).toContain("--timeout takes at most 2147483 seconds");
    expect(r.code).toBe(1);
    expect(fs.existsSync(path.join(home, "auth-login"))).toBe(false);
  });

  it("reports an earlier attempt before the code (N2)", async () => {
    const left = path.join(home, "auth-login", "left");
    fs.mkdirSync(left, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(left, "attempt.json"), JSON.stringify({ name: "other", startedAt: "2026-01-01T00:00:00.000Z", deadline: "2026-01-01T00:16:00.000Z", pid: 1, profileStart: { absent: true } }));
    fs.writeFileSync(path.join(left, "auth.json"), '{"tokens":{}}', { mode: 0o600 });
    const lines = (await login("save")).out.split("\n");
    const earlier = lines.findIndex((l) => l.startsWith("earlier_attempt: other saved"));
    expect(earlier).toBeGreaterThanOrEqual(0);
    expect(earlier).toBeLessThan(lines.indexOf("user_code: WXYZ-5678"));
  });

  it("never lets Codex's own output through, its stderr included, in a real process (T1)", async () => {
    const { spawnSync } = await import("node:child_process");
    const entry = path.join(root, "run-login.mjs");
    fs.writeFileSync(entry, `import { authCommand } from ${JSON.stringify(new URL("../src/commands/auth.ts", import.meta.url).pathname)};\n`
      + "await authCommand({ env: process.env }).parseAsync(process.argv.slice(2), { from: \"user\" });\n");
    const run = spawnSync(process.execPath, ["--import", "tsx", entry, "login", "work", "--codex-home", home], {
      env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_CODEX_MODE: "save", SENTINEL },
      encoding: "utf8", timeout: 60_000,
    });
    expect(run.stdout).toContain("outcome: saved");
    expect(`${run.stdout}\n${run.stderr}`).not.toContain(SENTINEL);
  });
});
