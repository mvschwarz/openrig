// Slice 18 — `--codex-home` and `--host` on the commands that move a Codex home: `rig auth status|list|save|switch` and
// `rig seat restart`. `--host` runs the same rig command on another registered machine over its SSH entry, as the
// calling seat; only that argv goes out, and the remote command's own output and status come back.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { authCommand } from "../src/commands/auth.js";
import { seatCommand } from "../src/commands/seat.js";
import type { CrossHostResult } from "../src/cross-host-executor.js";
import type { HostEntry } from "../src/host-registry.js";
import { createPrivateTextFile } from "../../daemon/src/domain/private-text-file.js";
import { expectPrivateFile } from "./helpers/private-file.js";

// This machine's persisted identity, as `rig send --host` reads it (the real reader opens the local store).
vi.mock("../src/local-origin.js", () => ({ readLocalOrigin: () => "host-local" }));

const SEAT = "fleet-agent@fleet";
const REGISTRY = {
  ok: true as const,
  registry: { hosts: [
    { id: "box-ssh", transport: "ssh", target: "box.local" },
    { id: "box", transport: "http", url: "http://box.local:7433" },
  ] as HostEntry[] },
};

let ran: Array<{ host: string; argv: readonly string[]; origin?: string }>;
let reply: CrossHostResult;
const ORIGIN = `${SEAT}@host-a`;
let selfHostId: string | undefined = "host-a";
const host = {
  hostRegistryLoader: () => REGISTRY,
  selfHostId: async () => selfHostId,
  crossHostRun: async (entry: HostEntry, argv: readonly string[], opts?: { originTriple?: string }) => {
    ran.push({ host: entry.id, argv, origin: opts?.originTriple });
    return reply;
  },
};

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

let home: string;
const auth = (args: string[]) => capture(() =>
  authCommand({ env: { CODEX_HOME: path.join(home, "default"), HOME: home, OPENRIG_SESSION_NAME: SEAT }, loginStatus: () => "unavailable", host })
    .parseAsync(args, { from: "user" }));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "move-host-"));
  ran = [];
  selfHostId = "host-a";
  reply = { ok: true, failedStep: "none", stdout: "activated_profile: codex-2\n", stderr: "", remoteExitCode: 0 };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("rig auth --codex-home", () => {
  it("acts on the named home instead of CODEX_HOME", async () => {
    const other = path.join(home, "seat-home");
    fs.mkdirSync(other, { recursive: true });
    createPrivateTextFile(path.join(other, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }));
    expectPrivateFile(path.join(other, "auth.json"));
    const saved = await capture(() => authCommand({ env: { CODEX_HOME: other, HOME: home }, loginStatus: () => "unavailable" }).parseAsync(["save", "codex-2"], { from: "user" }));
    expect(saved.code).toBeUndefined();

    expect((await auth(["status", "--codex-home", other])).out).toContain(`codex_home: ${other}`);
    expect((await auth(["list", "--codex-home", other])).out).toBe("codex-2");
    expect((await auth(["list"])).out).toBe("");
    const switched = await auth(["switch", "codex-2", "--codex-home", other]);
    expect(switched.code).toBeUndefined();
    expect(switched.out).toContain(`active_auth: ${path.join(other, "auth.json")}`);
    expect(ran).toEqual([]);
  });
});

describe("rig auth save --codex-home (#3628)", () => {
  const login = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }), { mode: 0o600 });
  };

  it("saves the named home's active login there, naming the home and the user, and whether it replaced a profile", async () => {
    const other = path.join(home, "seat-home");
    login(other);
    const first = await auth(["save", "codex-2", "--codex-home", other]);
    expect(first.code).toBeUndefined();
    expect(first.out).toContain(`codex_home: ${other}`);
    expect(first.out).toContain(`user: ${os.userInfo().username}`);
    expect(first.out).toContain("saved_profile: codex-2");
    expect(first.out).toContain("replaced_profile: no");
    expect(fs.readFileSync(path.join(other, "auth-profiles", "codex-2.json"), "utf8")).toBe(JSON.stringify({ auth_mode: "chatgpt" }));
    // The default home (CODEX_HOME) is untouched.
    expect(fs.existsSync(path.join(home, "default"))).toBe(false);
    // Today's save replaces a profile of the same name, and now says so.
    fs.writeFileSync(path.join(other, "auth.json"), JSON.stringify({ auth_mode: "apikey" }), { mode: 0o600 });
    const again = await auth(["save", "codex-2", "--codex-home", other]);
    expect(again.out).toContain("replaced_profile: yes");
    expect(fs.readFileSync(path.join(other, "auth-profiles", "codex-2.json"), "utf8")).toBe(JSON.stringify({ auth_mode: "apikey" }));
    expect(ran).toEqual([]);
  });

  it("a home whose login is kept in the keyring is named as such, and nothing is saved", async () => {
    const keyring = path.join(home, "keyring-home");
    fs.mkdirSync(keyring, { recursive: true });
    fs.writeFileSync(path.join(keyring, "config.toml"), 'model = "o3"\ncli_auth_credentials_store = "keyring"\n');
    const res = await auth(["save", "codex-2", "--codex-home", keyring]);
    expect(res.code).toBe(1);
    expect(res.err).toContain(`not_configured (no auth.json in ${keyring}, whose config.toml sets cli_auth_credentials_store = "keyring"`);
    expect(fs.existsSync(path.join(keyring, "auth-profiles"))).toBe(false);
    // A file-store home with no login is the plain reason, as before: no config, or one that names the file store.
    const plain = await auth(["save", "codex-2", "--codex-home", path.join(home, "empty")]);
    expect(plain.err).toBe("rig auth: not_configured");
    const fileStore = path.join(home, "file-home");
    fs.mkdirSync(fileStore, { recursive: true });
    fs.writeFileSync(path.join(fileStore, "config.toml"), 'cli_auth_credentials_store = "file"\n');
    expect((await auth(["save", "codex-2", "--codex-home", fileStore])).err).toBe("rig auth: not_configured");
  });

  it("a relative home is printed and acted on as resolved, here or (over SSH) from the entry's login folder", async () => {
    const cwd = process.cwd();
    try {
      process.chdir(home);
      login(path.join(home, "rel-home"));
      const res = await auth(["save", "codex-2", "--codex-home", "rel-home"]);
      const resolved = path.join(fs.realpathSync(home), "rel-home");
      expect(res.out).toContain(`codex_home: ${resolved}`);
      expect(res.out).toContain(`profile_path: ${path.join(resolved, "auth-profiles", "codex-2.json")}`);
      expect((await auth(["status", "--codex-home", "rel-home"])).out).toContain(`codex_home: ${resolved}`);
    } finally { process.chdir(cwd); }
  });
});

describe("rig auth --host", () => {
  it("the unknown-outcome status check preserves a home with spaces and an apostrophe", async () => {
    reply = { ok: false, failedStep: "ssh-unreachable", sshStderr: "connection lost" };
    const remoteHome = "/owned path/User ' 中文/.codex";
    const result = await auth(["switch", "codex-2", "--host", "box-ssh", "--codex-home", remoteHome]);
    expect(result.err).toContain("remote-outcome-unknown");
    const command = result.err.split("Check before repeating it: ")[1]!.split(" (a switch")[0]!;
    let argv: string[];
    if (process.platform === "win32") {
      const script = "function rig { ConvertTo-Json -Compress -InputObject @($args) }\n" + command;
      argv = JSON.parse(execFileSync(path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
        { encoding: "utf8", windowsHide: true, timeout: 15000, stdio: "pipe" }).trim());
    } else argv = execFileSync("/bin/sh", ["-c", `rig() { printf '%s\\n' "$@"; }; ${command}`], { encoding: "utf8", timeout: 15000 }).trim().split("\n");
    expect(argv).toEqual(["auth", "status", "--host", "box-ssh", "--codex-home", remoteHome]);
    expect(ran).toHaveLength(1); // The check is displayed, never run or retried.
  });

  it("runs the same switch on that machine's SSH entry, as this seat, with the exact home, and passes its output on", async () => {
    const res = await auth(["switch", "codex-2", "--host", "box-ssh", "--codex-home", "/home/ubuntu/.codex"]);
    expect(ran).toEqual([{ host: "box-ssh", origin: ORIGIN, argv: ["rig", "auth", "switch", "codex-2", "--runtime", "codex", "--codex-home", "/home/ubuntu/.codex"] }]);
    expect(res.out).toBe("activated_profile: codex-2");
    expect(res.err).toBe("[via host=box-ssh (box.local)]");
    expect(res.code).toBeUndefined();
  });

  it("status and list go the same way; the home is optional there", async () => {
    await auth(["status", "--host", "box-ssh"]);
    await auth(["list", "--host", "box-ssh", "--codex-home", "/srv/codex"]);
    expect(ran.map((r) => r.argv)).toEqual([
      ["rig", "auth", "status", "--runtime", "codex"],
      ["rig", "auth", "list", "--runtime", "codex", "--codex-home", "/srv/codex"],
    ]);
  });

  it("save runs on that machine with the exact home, and passes its lines on", async () => {
    reply = { ok: true, failedStep: "none", stdout: "codex_home: /home/ubuntu/.codex\nuser: ubuntu\nsaved_profile: codex-2\nreplaced_profile: no\n", stderr: "", remoteExitCode: 0 };
    const res = await auth(["save", "codex-2", "--host", "box-ssh", "--codex-home", "/home/ubuntu/.codex"]);
    expect(ran).toEqual([{ host: "box-ssh", origin: ORIGIN, argv: ["rig", "auth", "save", "codex-2", "--runtime", "codex", "--codex-home", "/home/ubuntu/.codex"] }]);
    expect(res.out).toBe("codex_home: /home/ubuntu/.codex\nuser: ubuntu\nsaved_profile: codex-2\nreplaced_profile: no");
    expect(res.err).toBe("[via host=box-ssh (box.local)]");
    expect(res.code).toBeUndefined();
  });

  it("save without a home runs there with none named, so that machine resolves its own default; this machine's home never goes", async () => {
    reply = { ok: true, failedStep: "none", stdout: "codex_home: /home/ubuntu/.codex\nuser: ubuntu\nsaved_profile: codex-2\nreplaced_profile: yes\n", stderr: "", remoteExitCode: 0 };
    const res = await auth(["save", "codex-2", "--host", "box-ssh"]);
    expect(ran).toEqual([{ host: "box-ssh", origin: ORIGIN, argv: ["rig", "auth", "save", "codex-2", "--runtime", "codex"] }]);
    expect(ran[0]!.argv.join(" ")).not.toContain(path.join(home, "default"));
    // The home, the user and whether it replaced a profile come back as that machine reported them.
    expect(res.out).toBe("codex_home: /home/ubuntu/.codex\nuser: ubuntu\nsaved_profile: codex-2\nreplaced_profile: yes");
    expect(res.err).toBe("[via host=box-ssh (box.local)]");
    expect(res.code).toBeUndefined();
  });

  it("a lost connection during a save is an unknown outcome, with a read to run that names only what was given", async () => {
    const lostReply: CrossHostResult = { ok: false, failedStep: "ssh-unreachable", sshStderr: "Connection to box.local closed by remote host." };
    reply = lostReply;
    const named = await auth(["save", "codex-2", "--host", "box-ssh", "--codex-home", "/home/ubuntu/.codex"]);
    expect(named.code).toBe(1);
    expect(named.err).toContain("remote-outcome-unknown: the connection to host=box-ssh (box.local) failed or dropped, so whether rig auth save ran there is unknown");
    expect(named.err).toContain("Check before repeating it:\nrig auth list --host box-ssh --codex-home /home/ubuntu/.codex\nIt lists the profile names in that home");
    const unnamed = await auth(["save", "codex-2", "--host", "box-ssh"]);
    expect(unnamed.code).toBe(1);
    expect(unnamed.err).toContain("Check before repeating it:\nrig auth list --host box-ssh\nIt lists the profile names in that home");
    const spaced = await auth(["save", "codex-2", "--host", "box-ssh", "--codex-home", "/srv/codex homes/a"]);
    expect(spaced.err).toContain("Check before repeating it:\nrig auth list --host box-ssh --codex-home '/srv/codex homes/a'\n");
    // A literal ~ stays literal: left bare, the person's own shell would expand it to their home when they paste it.
    const tilde = await auth(["save", "codex-2", "--host", "box-ssh", "--codex-home", "~/codex"]);
    expect(tilde.err).toContain("Check before repeating it:\nrig auth list --host box-ssh --codex-home '~/codex'\n");
    const quote = await auth(["save", "codex-2", "--host", "box-ssh", "--codex-home", "/srv/it's"]);
    expect(quote.err).toContain("Check before repeating it:\nrig auth list --host box-ssh --codex-home '/srv/it'\\''s'\n");
    for (const res of [named, unnamed, spaced, tilde, quote]) {
      expect(res.err).not.toContain("undefined");
      // It doesn't call a repeat safe: the login may have changed, and a repeat replaces the profile.
      expect(res.err).not.toContain("so it's safe");
      expect(res.err).toContain("doesn't show whether this save ran, replaced a profile, or which login it holds");
      expect(res.err).toContain("which may have changed since");
    }
    // The read it names survives a paste and is one this CLI runs: a POSIX shell parses the printed words as a person's
    // shell would (quotes, spaces, ~), and the CLI sends the same list to the same machine for the same home.
    const cases: Array<[string, string[]]> = [
      [named.err, ["--codex-home", "/home/ubuntu/.codex"]], [unnamed.err, []], [spaced.err, ["--codex-home", "/srv/codex homes/a"]],
      [tilde.err, ["--codex-home", "~/codex"]], [quote.err, ["--codex-home", "/srv/it's"]],
    ];
    for (const [err, home] of cases) {
      const printed = /Check before repeating it:\n(rig auth list [^\n]+)/.exec(err)![1]!;
      const words = execFileSync("sh", ["-c", `for w in ${printed}; do printf '%s\\0' "$w"; done`], {
        env: { PATH: process.env.PATH, HOME: "/home/person" }, encoding: "utf8",
      }).split("\0").slice(0, -1);
      expect(words.slice(0, 3)).toEqual(["rig", "auth", "list"]);
      ran = [];
      reply = { ok: true, failedStep: "none", stdout: "codex-2\n", stderr: "", remoteExitCode: 0 };
      const read = await auth(words.slice(2));
      expect(read.code).toBeUndefined();
      expect(ran).toEqual([{ host: "box-ssh", origin: ORIGIN, argv: ["rig", "auth", "list", "--runtime", "codex", ...home] }]);
    }
  });

  it("refuses a remote switch that doesn't name the home, and runs nothing", async () => {
    const res = await auth(["switch", "codex-2", "--host", "box-ssh"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("switch --host needs --codex-home");
    expect(ran).toEqual([]);
  });

  it("an HTTP entry can't run it: says which entry to use instead, and runs nothing", async () => {
    const res = await auth(["switch", "codex-2", "--host", "box", "--codex-home", "/home/ubuntu/.codex"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("that entry reaches the machine over http, which can't run auth switch there");
    expect(res.err).toContain("Name the same machine's SSH entry instead");
    expect(ran).toEqual([]);
  });

  it("whatever the remote shell answered comes back as its own output and status", async () => {
    reply = { ok: false, failedStep: "remote-command-failed", stdout: "", stderr: "rig auth: profile_not_found codex-9\n", remoteExitCode: 1 };
    const refused = await auth(["switch", "codex-9", "--host", "box-ssh", "--codex-home", "/h"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("rig auth: profile_not_found codex-9");
    // A machine whose login shell has no rig: its own words and its 127, plus the existing hint.
    reply = { ok: false, failedStep: "remote-command-not-found", stdout: "", stderr: "sh: rig: command not found\n", remoteExitCode: 127, hint: "The remote login PATH does not resolve `rig`." };
    const missing = await auth(["status", "--host", "box-ssh"]);
    expect(missing.code).toBe(127);
    expect(missing.err).toContain("sh: rig: command not found");
    expect(missing.err).toContain("The remote login PATH does not resolve `rig`.");
    reply = { ok: false, failedStep: "remote-daemon-unreachable", stdout: '{"ok":false,"code":"daemon_not_running"}\n', stderr: "", remoteExitCode: 1 };
    const noDaemon = await auth(["status", "--host", "box-ssh"]);
    expect(noDaemon.out).toBe('{"ok":false,"code":"daemon_not_running"}');
    expect(noDaemon.code).toBe(1);
  });

  it("a lost connection during a switch is an unknown outcome with the read to check; during a read, a failure", async () => {
    reply = { ok: false, failedStep: "ssh-unreachable", sshStderr: "Connection to box.local closed by remote host." };
    const lost = await auth(["switch", "codex-2", "--host", "box-ssh", "--codex-home", "/home/ubuntu/.codex"]);
    expect(lost.code).toBe(1);
    expect(lost.err).toContain("remote-outcome-unknown: the connection to host=box-ssh (box.local) failed or dropped, so whether rig auth switch ran there is unknown");
    expect(lost.err).toContain("Check before repeating it:\nrig auth status --host box-ssh --codex-home /home/ubuntu/.codex");
    const read = await auth(["status", "--host", "box-ssh"]);
    expect(read.err).toContain("ssh to host=box-ssh (target=box.local) failed");
    expect(read.err).not.toContain("remote-outcome-unknown");
  });

  it("carries this host's id in the origin, keeps a full triple as given, and falls back to the seat name", async () => {
    await auth(["status", "--host", "box-ssh"]);
    selfHostId = undefined;
    await auth(["status", "--host", "box-ssh"]);
    await capture(() => authCommand({ env: { HOME: home, RIGGED_SESSION_NAME: "old@rig@host-z" }, host }).parseAsync(["status", "--host", "box-ssh"], { from: "user" }));
    expect(ran.map((r) => r.origin)).toEqual([ORIGIN, SEAT, "old@rig@host-z"]);
  });
});

describe("rig seat restart --host", () => {
  const before = process.env.OPENRIG_SESSION_NAME;
  beforeEach(() => { process.env.OPENRIG_SESSION_NAME = SEAT; });
  afterEach(() => { if (before === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = before; });
  const restart = (args: string[]) => capture(() =>
    seatCommand({ lifecycleDeps: {} as never, clientFactory: () => { throw new Error("no local daemon call"); }, host })
      .parseAsync(["node", "seat", "restart", ...args]));

  it("runs the restart on that machine with its reason, naming this seat as the operator, and passes the JSON on", async () => {
    reply = { ok: true, failedStep: "none", stdout: '{"ok":true,"outcome":"restarted_account_unverified"}\n', stderr: "", remoteExitCode: 0 };
    const res = await restart(["dev-impl@team", "--keep-conversation", "--reason", "take codex-2", "--host", "box-ssh", "--json"]);
    expect(ran).toEqual([{ host: "box-ssh", origin: ORIGIN, argv: ["rig", "seat", "restart", "dev-impl@team", "--keep-conversation", "--reason", "take codex-2", "--operator", ORIGIN, "--json"] }]);
    expect(JSON.parse(res.out)).toEqual({ ok: true, outcome: "restarted_account_unverified" });
  });

  it("plan and verify go the same way, without an operator; an explicit operator wins", async () => {
    await restart(["dev-impl@team", "--keep-conversation", "--plan", "--host", "box-ssh"]);
    await restart(["dev-impl@team", "--keep-conversation", "--verify", "--expect-account", "two@example.com", "--host", "box-ssh"]);
    await restart(["dev-impl@team", "--keep-conversation", "--reason", "r", "--operator", "person@kernel", "--host", "box-ssh"]);
    expect(ran.map((r) => r.argv.slice(3))).toEqual([
      ["dev-impl@team", "--keep-conversation", "--plan"],
      ["dev-impl@team", "--keep-conversation", "--verify", "--expect-account", "two@example.com"],
      ["dev-impl@team", "--keep-conversation", "--reason", "r", "--operator", "person@kernel"],
    ]);
  });

  it("a lost connection during a restart is an unknown outcome, in JSON with --json, naming the plan to read; not for a plan", async () => {
    reply = { ok: false, failedStep: "ssh-unreachable", sshStderr: "client_loop: send disconnect: Broken pipe" };
    const lost = await restart(["dev-impl@team", "--keep-conversation", "--reason", "r", "--host", "box-ssh", "--json"]);
    expect(lost.code).toBe(1);
    expect(JSON.parse(lost.out)).toMatchObject({
      ok: false, code: "remote-outcome-unknown", cross_host: { host: "box-ssh", target: "box.local" },
      check: "rig seat restart dev-impl@team --keep-conversation --plan --host box-ssh (its lastRestart says whether this restart ran); don't restart it again on this result alone",
    });
    const plan = await restart(["dev-impl@team", "--keep-conversation", "--plan", "--host", "box-ssh", "--json"]);
    expect(JSON.parse(plan.out)).toMatchObject({ ok: false, failedStep: "ssh-unreachable" });
    expect(plan.out).not.toContain("remote-outcome-unknown");
  });

  it("checks its own options before anything goes out", async () => {
    const res = await restart(["dev-impl@team", "--keep-conversation", "--host", "box-ssh"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("A restart requires --reason");
    expect(ran).toEqual([]);
  });
});

describe("the origin's host id, as rig send reads it", () => {
  const before = process.env.OPENRIG_URL;
  afterEach(() => { if (before === undefined) delete process.env.OPENRIG_URL; else process.env.OPENRIG_URL = before; });

  it("is this machine's persisted id, even when OPENRIG_URL points at another machine's daemon", async () => {
    process.env.OPENRIG_URL = "http://host-b.example:7433";
    const { selfHostId: _injected, ...production } = host;
    await capture(() => authCommand({ env: { HOME: home, OPENRIG_SESSION_NAME: SEAT, OPENRIG_URL: "http://host-b.example:7433" }, host: production })
      .parseAsync(["status", "--host", "box-ssh"], { from: "user" }));
    expect(ran.at(-1)?.origin).toBe(`${SEAT}@host-local`);
  });
});

describe("#4321 pasteable auth checks", () => {
  it.each([["save", "list"], ["switch", "status"]])("%s names literal shell arguments without the retry explanation", async (verb, readVerb) => {
    const hostId = "box's place";
    const codexHome = "/srv/codex homes/alice's";
    const registry = { ok: true as const, registry: { hosts: [{ id: hostId, transport: "ssh", target: "box.local" }] as HostEntry[] } };
    reply = { ok: false, failedStep: "ssh-unreachable", sshStderr: "connection lost" };
    const res = await capture(() => authCommand({ env: { HOME: home }, host: { ...host, hostRegistryLoader: () => registry } })
      .parseAsync([verb, "work", "--host", hostId, "--codex-home", codexHome], { from: "user" }));
    expect(res.code).toBe(1);
    const command = res.err.split("\n").find((line) => line.startsWith("rig auth "));
    expect(command).toBeDefined();
    const argv = execFileSync("sh", ["-c", "set -- " + command + "; printf '%s\\n' \"$@\""], { encoding: "utf8" }).trimEnd().split("\n");
    expect(argv).toEqual(["rig", "auth", readVerb, "--host", hostId, "--codex-home", codexHome]);
    expect(res.err).toContain(verb === "save" ? "which may have changed since" : "same saved profile");
  });
});
