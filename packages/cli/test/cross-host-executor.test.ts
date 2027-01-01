import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn as spawnChild } from "node:child_process";
import {
  runCrossHostCommand,
  classifyResult,
  KILL_GRACE_MS,
  shellQuote,
  type SpawnFn,
} from "../src/cross-host-executor.js";
import type { HostEntry } from "../src/host-registry.js";

// ---------------------------------------------------------------------------
// Mock spawn helpers
// ---------------------------------------------------------------------------

interface MockChild extends EventEmitter {
  stdin: { write: (s: string) => void; end: () => void };
  stdout: EventEmitter;
  stderr: EventEmitter;
}

function makeMockChild(): MockChild {
  const child = new EventEmitter() as MockChild;
  child.stdin = { write: vi.fn(), end: vi.fn() };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

function mockSpawnFor(opts: {
  exitCode: number;
  stdout?: string;
  stderr?: string;
  capture?: { command?: string; args?: readonly string[] };
}): SpawnFn {
  return ((command: string, args: readonly string[]) => {
    if (opts.capture) {
      opts.capture.command = command;
      opts.capture.args = args;
    }
    const child = makeMockChild();
    queueMicrotask(() => {
      if (opts.stdout) child.stdout.emit("data", Buffer.from(opts.stdout, "utf-8"));
      if (opts.stderr) child.stderr.emit("data", Buffer.from(opts.stderr, "utf-8"));
      child.emit("close", opts.exitCode);
    });
    return child as never;
  }) as SpawnFn;
}

const HOST: HostEntry = { id: "vm-test", transport: "ssh", target: "vm-test.local" };
const HOST_WITH_USER: HostEntry = { id: "vm-test", transport: "ssh", target: "vm-test.local", user: "ops" };

// ---------------------------------------------------------------------------
// shellQuote unit
// ---------------------------------------------------------------------------

describe("shellQuote", () => {
  it("wraps simple strings in single quotes", () => {
    expect(shellQuote("hello")).toBe("'hello'");
  });
  it("escapes embedded single quotes via the standard '\\'' trick", () => {
    expect(shellQuote("it's fine")).toBe("'it'\\''s fine'");
  });
  it("preserves spaces, equals signs, and special chars literally inside the quotes", () => {
    expect(shellQuote("a b=c d?e")).toBe("'a b=c d?e'");
  });
});

// ---------------------------------------------------------------------------
// classifyResult — unit table
// ---------------------------------------------------------------------------

describe("classifyResult", () => {
  it("exit 0 → ok / failedStep=none", () => {
    const r = classifyResult(0, "Sent to dev-impl@rig\nVerified: yes\n", "");
    expect(r).toEqual({
      ok: true,
      failedStep: "none",
      stdout: "Sent to dev-impl@rig\nVerified: yes\n",
      stderr: "",
      remoteExitCode: 0,
    });
  });

  it.each([
    "ssh: Permission denied (publickey).",
    "Could not query Keychain entry",
    "Host key verification failed",
    "Could not request authentication agent",
    "no mutual signature algorithm",
  ])("permission failure retains classification and usable inline guidance: %s", (stderr) => {
    const r = classifyResult(255, "", stderr);
    expect(r.ok).toBe(false);
    expect(r.failedStep).toBe("permission-gate");
    if (r.failedStep === "permission-gate") {
      expect(r.sshStderr).toBe(stderr);
      expect(r.hint).toContain("registered host/user");
      expect(r.hint).toContain("authentication");
      expect(r.hint).toContain("host-key");
      expect(r.hint).toContain("keep host verification enabled");
      expect(r.hint).not.toContain("openrig-work/");
    }
  });

  it("exit 255 with Keychain pattern → permission-gate", () => {
    const r = classifyResult(255, "", "Could not query Keychain entry for ...");
    expect(r.failedStep).toBe("permission-gate");
  });

  it("exit 255 with unknown stderr → ssh-unreachable", () => {
    const r = classifyResult(255, "", "ssh: connect to host vm-test.local port 22: Connection refused");
    expect(r.failedStep).toBe("ssh-unreachable");
    if (r.failedStep === "ssh-unreachable") {
      expect(r.sshStderr).toContain("Connection refused");
    }
  });

  it("exit 1 with Daemon-not-running stderr → remote-daemon-unreachable", () => {
    const r = classifyResult(1, "", "Daemon not running. Start it with: rig daemon start\n");
    expect(r.failedStep).toBe("remote-daemon-unreachable");
    if (r.failedStep === "remote-daemon-unreachable") {
      expect(r.remoteExitCode).toBe(1);
    }
  });

  it("exit 2 with daemon-fetch-failure stderr → remote-daemon-unreachable", () => {
    const r = classifyResult(2, "", "Failed to fetch rig list from daemon (HTTP 500). Check daemon status with: rig status\n");
    expect(r.failedStep).toBe("remote-daemon-unreachable");
  });

  it("exit non-zero without daemon signal → remote-command-failed", () => {
    const r = classifyResult(1, "", "Send failed: session not found\n");
    expect(r.failedStep).toBe("remote-command-failed");
    if (r.failedStep === "remote-command-failed") {
      expect(r.remoteExitCode).toBe(1);
      expect(r.stderr).toContain("session not found");
    }
  });

  it("exit -1 (spawn error) → ssh-unreachable", () => {
    const r = classifyResult(-1, "", "[spawn error] ENOENT");
    expect(r.failedStep).toBe("ssh-unreachable");
  });
});

// ---------------------------------------------------------------------------
// runCrossHostCommand — integration with mocked spawn
// ---------------------------------------------------------------------------

describe("runCrossHostCommand", () => {
  it("constructs the ssh argv with ConnectTimeout and quoted remote command line", async () => {
    const capture: { command?: string; args?: readonly string[] } = {};
    const spawn = mockSpawnFor({ exitCode: 0, stdout: "ok\n", capture });
    await runCrossHostCommand(HOST, ["rig", "send", "dev-impl@rig", "hello world", "--verify"], { spawn });
    expect(capture.command).toBe("ssh");
    // D13 supersession: the remote command now runs under `sh -lc` (login-shell PATH
    // resolution) — the quoted argv rides inside one further quoting layer.
    // SEP-1: `--` ends ssh's own option parsing before the target.
    expect(capture.args).toEqual([
      "-o", "ConnectTimeout=10",
      "--",
      "vm-test.local",
      "sh -lc ''\\''rig'\\'' '\\''send'\\'' '\\''dev-impl@rig'\\'' '\\''hello world'\\'' '\\''--verify'\\'''",
    ]);
  });

  // A2 — P23: the SSH relay re-runs `rig` in a NON-login shell that resolves ITS OWN seat identity,
  // degrading the origin. Prefix OPENRIG_SESSION_NAME=<origin triple> INSIDE the sh -lc line so the
  // remote's DaemonClient stamps the ORIGIN identity (matching A4's HTTP header). Byte-exact via the
  // real shellQuote (the design's "byte-asserted, quoting included"): the env assignment precedes the
  // argv, and --from STAYS on the argv (additive per the P23-D1 expiry — a pre-I4 remote reads origin
  // from --from, so an early removal would silently degrade attribution in the mixed-version window).
  it("A2 — prefixes OPENRIG_SESSION_NAME=<origin triple> into the sh -lc line; --from stays additive", async () => {
    const capture: { command?: string; args?: readonly string[] } = {};
    const spawn = mockSpawnFor({ exitCode: 0, stdout: "ok\n", capture });
    const triple = "dev50@v-rig@origin-host";
    const argv = ["rig", "send", "dev-impl@rig", "hi", "--from", triple];
    await runCrossHostCommand(HOST, argv, { spawn, originTriple: triple });
    const line = String(capture.args?.[capture.args.length - 1] ?? "");
    // byte-exact composition, via the same shellQuote the impl uses:
    const expectedInner = `OPENRIG_SESSION_NAME=${shellQuote(triple)} ${argv.map(shellQuote).join(" ")}`;
    expect(line).toBe(`sh -lc ${shellQuote(expectedInner)}`);
    // and the additive-state guarantees, resilient to quoting:
    expect(line).toContain("OPENRIG_SESSION_NAME=");
    expect(line).toContain("--from"); // STAYS (P23-D1) — a premature removal fails here
    expect(line.indexOf("OPENRIG_SESSION_NAME=")).toBeLessThan(line.indexOf("send")); // env precedes the command
  });

  // A relayed `rig send` for a caller on this host: the remote CLI tells its daemon, whose receipt is printed back here.
  it("prefixes OPENRIG_SEND_FROM_ANOTHER_HOST=1 into the sh -lc line after any origin, through the same quoting", async () => {
    const triple = "dev50@v-rig@origin-host";
    const argv = ["rig", "send", "dev-impl@rig", "hi"];
    for (const [opts, inner] of [
      [{ fromAnotherHost: true }, `OPENRIG_SEND_FROM_ANOTHER_HOST=1 ${argv.map(shellQuote).join(" ")}`],
      [{ fromAnotherHost: true, originTriple: triple }, `OPENRIG_SESSION_NAME=${shellQuote(triple)} OPENRIG_SEND_FROM_ANOTHER_HOST=1 ${argv.map(shellQuote).join(" ")}`],
    ] as const) {
      const capture: { command?: string; args?: readonly string[] } = {};
      const spawn = mockSpawnFor({ exitCode: 0, stdout: "ok\n", capture });
      await runCrossHostCommand(HOST, argv, { spawn, ...opts });
      expect(String(capture.args?.[capture.args.length - 1] ?? "")).toBe(`sh -lc ${shellQuote(inner)}`);
    }
  });

  // `rig ps --nodes --host <id>`: the caller's id for the host, so a restart step the remote rig ps prints names it.
  it("prefixes OPENRIG_VIA_HOST=<id> into the sh -lc line after any other prefix, through the same quoting", async () => {
    const triple = "dev50@v-rig@origin-host";
    const argv = ["rig", "ps", "--nodes", "--rig", "team"];
    for (const [opts, inner] of [
      [{ viaHost: "vm-a" }, `OPENRIG_VIA_HOST=${shellQuote("vm-a")} ${argv.map(shellQuote).join(" ")}`],
      [{ viaHost: "vm-a", originTriple: triple }, `OPENRIG_SESSION_NAME=${shellQuote(triple)} OPENRIG_VIA_HOST=${shellQuote("vm-a")} ${argv.map(shellQuote).join(" ")}`],
    ] as const) {
      const capture: { command?: string; args?: readonly string[] } = {};
      const spawn = mockSpawnFor({ exitCode: 0, stdout: "ok\n", capture });
      await runCrossHostCommand(HOST, argv, { spawn, ...opts });
      expect(String(capture.args?.[capture.args.length - 1] ?? "")).toBe(`sh -lc ${shellQuote(inner)}`);
    }
  });

  // #5755: an entry's remote installation settings go into the same line as data, one quoted word each: the home and the
  // daemon address before the origin, the CLI in place of `rig` only. A home or an address first clears the daemon address
  // the login shell has, so it can't come from another installation. The rest of the command is the one OpenRig built.
  // A home or an address also sets OPENRIG_HOST_SELECTED=local after them, so a host selection saved on that machine (its
  // login shell's or the selected home's) can't send the command to another host before the selected daemon is used.
  const CLEARED = "unset OPENRIG_URL RIGGED_URL OPENRIG_PORT RIGGED_PORT OPENRIG_HOST RIGGED_HOST OPENRIG_HEADERS_FILE; ";
  // A home also unsets the credentials and database the login shell names in place of the home's own.
  const HOME_CLEARED = "unset OPENRIG_URL RIGGED_URL OPENRIG_PORT RIGGED_PORT OPENRIG_HOST RIGGED_HOST OPENRIG_HEADERS_FILE OPENRIG_TERMINAL_BEARER_TOKEN OPENRIG_AUTH_BEARER_TOKEN OPENRIG_DB RIGGED_DB; ";
  const LOCAL = "OPENRIG_HOST_SELECTED=local ";
  // A home with no address also asks the remote CLI to require that home's own daemon (selected-home.ts).
  const HOME_DAEMON = "OPENRIG_REQUIRE_HOME_DAEMON=1 ";
  it.each([
    { label: "all three settings, with an origin, a relayed send and a via host", host: { remote_home: "/srv/openrig-2/state", remote_cli: "/srv/openrig-2/bin/rig", remote_url: "http://127.0.0.1:7533" },
      opts: { originTriple: "dev50@v-rig@origin-host", fromAnotherHost: true, viaHost: "vm-a" },
      inner: (q: typeof shellQuote) => `${HOME_CLEARED}OPENRIG_HOME=${q("/srv/openrig-2/state")} OPENRIG_URL=${q("http://127.0.0.1:7533")} ${LOCAL}OPENRIG_SESSION_NAME=${q("dev50@v-rig@origin-host")} OPENRIG_SEND_FROM_ANOTHER_HOST=1 OPENRIG_VIA_HOST=${q("vm-a")} ${["/srv/openrig-2/bin/rig", "send", "dev-impl@rig", "rig"].map(q).join(" ")}` },
    { label: "only a CLI path (the login shell's home, address and host selection)", host: { remote_cli: "/srv/openrig-2/bin/rig" }, opts: {},
      inner: (q: typeof shellQuote) => ["/srv/openrig-2/bin/rig", "send", "dev-impl@rig", "rig"].map(q).join(" ") },
    { label: "only a home (that home's own address)", host: { remote_home: "/srv/openrig-2/state" }, opts: {},
      inner: (q: typeof shellQuote) => `${HOME_CLEARED}OPENRIG_HOME=${q("/srv/openrig-2/state")} ${LOCAL}${HOME_DAEMON}${["rig", "send", "dev-impl@rig", "rig"].map(q).join(" ")}` },
    { label: "only an address (the login shell's home)", host: { remote_url: "http://127.0.0.1:7533" }, opts: {},
      inner: (q: typeof shellQuote) => `${CLEARED}OPENRIG_URL=${q("http://127.0.0.1:7533")} ${LOCAL}${["rig", "send", "dev-impl@rig", "rig"].map(q).join(" ")}` },
    { label: "an address with its one root slash, which the command leaves out", host: { remote_url: "https://b.example/" }, opts: {},
      inner: (q: typeof shellQuote) => `${CLEARED}OPENRIG_URL=${q("https://b.example")} ${LOCAL}${["rig", "send", "dev-impl@rig", "rig"].map(q).join(" ")}` },
    { label: "a home and a CLI, with an origin", host: { remote_home: "/srv/openrig-2/state", remote_cli: "/srv/openrig-2/bin/rig" }, opts: { originTriple: "dev50@v-rig@origin-host" },
      inner: (q: typeof shellQuote) => `${HOME_CLEARED}OPENRIG_HOME=${q("/srv/openrig-2/state")} ${LOCAL}${HOME_DAEMON}OPENRIG_SESSION_NAME=${q("dev50@v-rig@origin-host")} ${["/srv/openrig-2/bin/rig", "send", "dev-impl@rig", "rig"].map(q).join(" ")}` },
  ])("names the remote installation as data: $label", async ({ host, opts, inner }) => {
    const capture: { command?: string; args?: readonly string[] } = {};
    const spawn = mockSpawnFor({ exitCode: 0, capture });
    await runCrossHostCommand({ ...HOST, ...host }, ["rig", "send", "dev-impl@rig", "rig"], { spawn, ...opts });
    expect(capture.args?.slice(0, -1)).toEqual(["-o", "ConnectTimeout=10", "--", "vm-test.local"]);
    expect(String(capture.args?.[capture.args.length - 1] ?? "")).toBe(`sh -lc ${shellQuote(inner(shellQuote))}`);
  });

  it("leaves a command that isn't rig (host doctor's shell probes) byte-unchanged on an entry with an installation", async () => {
    const host = { ...HOST, remote_home: "/srv/openrig-2/state", remote_cli: "/srv/openrig-2/bin/rig", remote_url: "http://127.0.0.1:7533" };
    for (const argv of [["true"], ["sh", "-c", "id -u openrig 2>/dev/null"]]) {
      const capture: { command?: string; args?: readonly string[] } = {};
      await runCrossHostCommand(host, argv, { spawn: mockSpawnFor({ exitCode: 0, capture }) });
      expect(String(capture.args?.[capture.args.length - 1] ?? "")).toBe(`sh -lc ${shellQuote(argv.map(shellQuote).join(" "))}`);
    }
  });

  it("A2 — NO originTriple ⇒ NO env prefix (backward-compatible; the local/no-origin path is byte-unchanged)", async () => {
    const capture: { command?: string; args?: readonly string[] } = {};
    const spawn = mockSpawnFor({ exitCode: 0, stdout: "ok\n", capture });
    await runCrossHostCommand(HOST, ["rig", "ps"], { spawn });
    const line = String(capture.args?.[capture.args.length - 1] ?? "");
    expect(line).not.toContain("OPENRIG_SESSION_NAME=");
    expect(line).toBe(`sh -lc ${shellQuote(["rig", "ps"].map(shellQuote).join(" "))}`);
  });

  it("includes -l <user> when host.user is set", async () => {
    const capture: { command?: string; args?: readonly string[] } = {};
    const spawn = mockSpawnFor({ exitCode: 0, capture });
    await runCrossHostCommand(HOST_WITH_USER, ["rig", "ps"], { spawn });
    expect(capture.args?.[0]).toBe("-l");
    expect(capture.args?.[1]).toBe("ops");
  });

  it("SEP-1 — `--` separates the options from the target, whatever shape the target has", async () => {
    const capture: { command?: string; args?: readonly string[] } = {};
    const spawn = mockSpawnFor({ exitCode: 0, capture });
    await runCrossHostCommand({ id: "vm-test", transport: "ssh", target: "-oProxyCommand=touch /tmp/nothing" }, ["rig", "ps"], { spawn });
    const args = capture.args ?? [];
    const separator = args.indexOf("--");
    expect(separator).toBeGreaterThan(0);
    // The whole target reaches ssh as one argument after the separator, so an option-shaped
    // destination is a host ssh rejects rather than an option it obeys.
    expect(args[separator + 1]).toBe("-oProxyCommand=touch /tmp/nothing");
    // Everything we pass as an option stays before it.
    expect(separator).toBeGreaterThan(args.indexOf("-o"));
    expect(separator).toBeLessThan(args.length - 1);
  });

  it("SEP-1 — the separator sits after -l <user> too", async () => {
    const capture: { command?: string; args?: readonly string[] } = {};
    const spawn = mockSpawnFor({ exitCode: 0, capture });
    await runCrossHostCommand(HOST_WITH_USER, ["rig", "ps"], { spawn });
    const args = capture.args ?? [];
    expect(args.slice(0, args.indexOf("--"))).toEqual(["-l", "ops", "-o", "ConnectTimeout=10"]);
  });

  it("happy path returns stdout/stderr verbatim", async () => {
    const spawn = mockSpawnFor({
      exitCode: 0,
      stdout: "Sent to dev-impl@rig\nVerified: yes\n",
      stderr: "",
    });
    const result = await runCrossHostCommand(HOST, ["rig", "send", "dev-impl@rig", "hello"], { spawn });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.stdout).toContain("Verified: yes");
      expect(result.remoteExitCode).toBe(0);
    }
  });

  it("--verify honest pass-through: ssh exit 0 + remote 'Verified: no' surfaces in stdout (NOT collapsed)", async () => {
    // This is the slice's load-bearing rule: ssh success is NOT verify success.
    const spawn = mockSpawnFor({
      exitCode: 0,
      stdout: "Sent to dev-impl@rig\nVerified: no\n",
    });
    const result = await runCrossHostCommand(HOST, ["rig", "send", "dev-impl@rig", "hi", "--verify"], { spawn });
    expect(result.ok).toBe(true); // ssh layer succeeded
    if (result.ok) {
      // remote verify result is in stdout, not synthesized into ok=false.
      // Callers (send command) are responsible for surfacing 'Verified: no' to the user.
      expect(result.stdout).toContain("Verified: no");
    }
  });

  it("classifies 255 + Permission denied as permission-gate", async () => {
    const spawn = mockSpawnFor({ exitCode: 255, stderr: "ssh: Permission denied (publickey)." });
    const result = await runCrossHostCommand(HOST, ["rig", "ps"], { spawn });
    expect(result.failedStep).toBe("permission-gate");
  });

  it("classifies 255 + connection refused as ssh-unreachable", async () => {
    const spawn = mockSpawnFor({
      exitCode: 255,
      stderr: "ssh: connect to host vm-test.local port 22: Connection refused",
    });
    const result = await runCrossHostCommand(HOST, ["rig", "ps"], { spawn });
    expect(result.failedStep).toBe("ssh-unreachable");
  });

  it("classifies remote daemon-not-running as remote-daemon-unreachable", async () => {
    const spawn = mockSpawnFor({
      exitCode: 1,
      stderr: "Daemon not running. Start it with: rig daemon start\n",
    });
    const result = await runCrossHostCommand(HOST, ["rig", "send", "x", "y"], { spawn });
    expect(result.failedStep).toBe("remote-daemon-unreachable");
  });

  it("classifies other remote non-zero as remote-command-failed", async () => {
    const spawn = mockSpawnFor({ exitCode: 3, stderr: "Some other rig error\n" });
    const result = await runCrossHostCommand(HOST, ["rig", "send", "x", "y"], { spawn });
    expect(result.failedStep).toBe("remote-command-failed");
    if (result.failedStep === "remote-command-failed") {
      expect(result.remoteExitCode).toBe(3);
    }
  });

  it("rejects non-ssh transport (defense-in-depth on top of registry validation)", async () => {
    const result = await runCrossHostCommand(
      { id: "vm-x", transport: "tailscale" as never, target: "vm-x.local" } as HostEntry,
      ["rig", "ps"],
      { spawn: mockSpawnFor({ exitCode: 0 }) },
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.failedStep === "ssh-unreachable") {
      expect(result.sshStderr).toContain("not ssh");
    }
  });

  it("forwards stdin to the spawned process when provided", async () => {
    const writes: string[] = [];
    let stdinEnded = false;
    const spawn: SpawnFn = ((command: string, _args: readonly string[]) => {
      const child = makeMockChild();
      child.stdin.write = (s: string) => writes.push(s);
      child.stdin.end = () => { stdinEnded = true; };
      queueMicrotask(() => child.emit("close", 0));
      return child as never;
    }) as SpawnFn;
    await runCrossHostCommand(HOST, ["cat"], { spawn, stdin: "from-stdin\n" });
    expect(writes).toEqual(["from-stdin\n"]);
    expect(stdinEnded).toBe(true);
  });

  it("respects custom connect timeout", async () => {
    const capture: { args?: readonly string[] } = {};
    await runCrossHostCommand(HOST, ["rig", "ps"], {
      spawn: mockSpawnFor({ exitCode: 0, capture }),
      connectTimeoutSeconds: 30,
    });
    expect(capture.args).toContain("ConnectTimeout=30");
  });
});

// ─── D13 (INTAKE 5674431c): remote rig resolution over ssh ─────────────────────
// Bare quoted argv over ssh runs in a NON-LOGIN shell (no operator PATH) → exit 127.
// Fix: the remote command runs under `sh -lc` (the operator's own login PATH), and a
// 127/command-not-found classifies LOUD as its own step with a teaching hint.
import { runCrossHostCommand as d13Run, classifyResult as d13Classify } from "../src/cross-host-executor.js";
import { EventEmitter } from "node:events";

function d13Child(exitCode: number, stderr = "") {
  const child = new EventEmitter() as import("node:child_process").ChildProcess;
  (child as unknown as { stdin: { write(): void; end(): void } }).stdin = { write() {}, end() {} };
  const out = new EventEmitter(); const err = new EventEmitter();
  (child as unknown as { stdout: EventEmitter }).stdout = out;
  (child as unknown as { stderr: EventEmitter }).stderr = err;
  setImmediate(() => { if (stderr) err.emit("data", stderr); child.emit("close", exitCode); });
  return child;
}

describe("D13 — remote rig resolution + loud 127", () => {
  it("the remote command runs under a login shell (sh -lc) so the operator PATH resolves rig", async () => {
    const capture: { command?: string; args?: readonly string[] } = {};
    const spawn = mockSpawnFor({ exitCode: 0, capture });
    await d13Run(HOST, ["rig", "ps", "--json"], { spawn });
    const full = [capture.command!, ...capture.args!];
    const remote = full[full.length - 1]!;
    expect(full.slice(-2)[0]).toBe("vm-test.local");
    expect(remote).toMatch(/^sh -lc /); // login-shell bootstrap present
    expect(remote).toContain("rig"); // the command rides inside it
  });

  it("exit 127 / command-not-found classifies as remote-command-not-found with a teaching hint", () => {
    const r = d13Classify(127, "", "sh: rig: command not found");
    expect(r.ok).toBe(false);
    expect(r.failedStep).toBe("remote-command-not-found");
    expect((r as { hint?: string }).hint).toMatch(/PATH|login/i);
    // #5755: the hint names the entry setting that exists, never the hosts.yaml rigPath field, which doesn't.
    expect((r as { hint?: string }).hint).toContain("rig host edit <id> --remote-cli <absolute path>");
    expect((r as { hint?: string }).hint).not.toContain("rigPath");
  });

  it("control: non-127 remote failures keep their existing classification", () => {
    expect(d13Classify(1, "", "boom").failedStep).toBe("remote-command-failed");
    expect(d13Classify(255, "", "Permission denied (publickey)").failedStep).toBe("permission-gate");
  });
});


describe("remote output byte boundaries", () => {
  it("preserves UTF-8 from real child stdout and stderr pipes", async () => {
    const expected = "界🙂café";
    const spawn: SpawnFn = () => spawnChild(process.execPath, ["-e", `
      const bytes = Buffer.from(${JSON.stringify(expected)});
      let i = 0;
      const timer = setInterval(() => {
        process.stdout.write(bytes.subarray(i, i + 1));
        process.stderr.write(bytes.subarray(i, i + 1));
        if (++i === bytes.length) clearInterval(timer);
      }, 20);
    `]);
    const result = await runCrossHostCommand(HOST, ["rig", "capture", "dev@rig"], { spawn });
    expect(result).toMatchObject({ ok: true, stdout: expected, stderr: expected });
  });

  it("flushes an incomplete final UTF-8 character from both pipes on close", async () => {
    const spawn: SpawnFn = () => {
      const child = makeMockChild();
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from([0xe7]));
        child.stderr.emit("data", Buffer.from([0xf0, 0x9f]));
        child.emit("close", 0);
      });
      return child as never;
    };
    const result = await runCrossHostCommand(HOST, ["rig", "capture", "dev@rig"], { spawn });
    expect(result).toMatchObject({ ok: true, stdout: "\ufffd", stderr: "\ufffd" });
  });

  it.each([0, 1])("preserves split UTF-8 on both pipes for exit %s", async (exitCode) => {
    const stdout = '{"content":"界🙂café"}\n';
    const stderr = "diagnostic: naïve 日本語\n";
    const spawn: SpawnFn = () => {
      const child = makeMockChild();
      queueMicrotask(() => {
        for (const byte of Buffer.from(stdout)) child.stdout.emit("data", Buffer.from([byte]));
        for (const byte of Buffer.from(stderr)) child.stderr.emit("data", Buffer.from([byte]));
        child.emit("close", exitCode);
      });
      return child as never;
    };
    const result = await runCrossHostCommand(HOST, ["rig", "capture", "dev@rig", "--json"], { spawn });
    expect(result).toMatchObject({ stdout, stderr });
    expect(result.failedStep).toBe(exitCode === 0 ? "none" : "remote-command-failed");
  });
});

describe("runCrossHostCommand timeoutMs (#3269)", () => {
  it("kills an ssh process that outlives the limit and reports it as timed out", async () => {
    const child = makeMockChild() as MockChild & { kill: (signal?: string) => boolean };
    const killed: Array<string | undefined> = [];
    child.kill = (signal?: string) => { killed.push(signal); setImmediate(() => child.emit("close", null)); return true; };
    const spawn = (() => child) as unknown as SpawnFn;
    const result = await runCrossHostCommand(HOST, ["rig", "queue", "staged", "--for", "laptop", "--json"], { spawn, timeoutMs: 20 });
    expect(killed).toEqual(["SIGTERM"]);
    expect(result).toMatchObject({ ok: false, failedStep: "ssh-unreachable" });
    expect(result.ok ? "" : "sshStderr" in result ? result.sshStderr : "").toMatch(/^timed out after 20 ms/);
  });

  it("an ssh that ignores SIGTERM gets SIGKILL after the grace period, not before", async () => {
    vi.useFakeTimers();
    try {
      const child = makeMockChild() as MockChild & { kill: (signal?: string) => boolean };
      const killed: Array<string | undefined> = [];
      child.kill = (signal?: string) => {
        killed.push(signal);
        if (signal === "SIGKILL") queueMicrotask(() => child.emit("close", null));
        return true;
      };
      const spawn = (() => child) as unknown as SpawnFn;
      const pending = runCrossHostCommand(HOST, ["rig", "queue", "staged", "--for", "laptop", "--json"], { spawn, timeoutMs: 20 });
      await vi.advanceTimersByTimeAsync(20);
      expect(killed).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(KILL_GRACE_MS - 1);
      expect(killed).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(killed).toEqual(["SIGTERM", "SIGKILL"]);
      const result = await pending;
      expect(result.ok ? "" : "sshStderr" in result ? result.sshStderr : "").toMatch(/^timed out after 20 ms/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an ssh whose close never comes after SIGKILL still settles at the end of the grace period, and its streams are released", async () => {
    vi.useFakeTimers();
    try {
      const child = makeMockChild() as MockChild & { kill: (signal?: string) => boolean; unref: () => void };
      const killed: Array<string | undefined> = [];
      const destroyed: string[] = [];
      // A helper holding a pipe open: close never follows the kill.
      child.kill = (signal?: string) => { killed.push(signal); return true; };
      child.unref = vi.fn();
      Object.assign(child.stdin, { destroy: () => destroyed.push("stdin") });
      Object.assign(child.stdout, { destroy: () => destroyed.push("stdout") });
      Object.assign(child.stderr, { destroy: () => destroyed.push("stderr") });
      const spawn = (() => child) as unknown as SpawnFn;
      let settled = false;
      const pending = runCrossHostCommand(HOST, ["rig", "queue", "staged", "--for", "laptop", "--json"], { spawn, timeoutMs: 20 })
        .then((r) => { settled = true; return r; });
      await vi.advanceTimersByTimeAsync(20 + KILL_GRACE_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(killed).toEqual(["SIGTERM", "SIGKILL"]);
      expect(destroyed.sort()).toEqual(["stderr", "stdin", "stdout"]);
      expect(child.unref).toHaveBeenCalledTimes(1);
      const result = await pending;
      expect(result).toMatchObject({ ok: false, failedStep: "ssh-unreachable" });
      expect(result.ok ? "" : "sshStderr" in result ? result.sshStderr : "").toMatch(/^timed out after 20 ms/);

      // A late close and error are ignored.
      child.emit("close", 0);
      child.emit("error", new Error("late"));
      expect(await pending).toBe(result);
      expect(result.ok ? "" : "sshStderr" in result ? result.sshStderr : "").not.toContain("late");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an error after SIGTERM and before close (a failed signal) keeps the forced SIGKILL and stream cleanup", async () => {
    vi.useFakeTimers();
    try {
      const child = makeMockChild() as MockChild & { kill: (signal?: string) => boolean; unref: () => void };
      const killed: Array<string | undefined> = [];
      const destroyed: string[] = [];
      child.kill = (signal?: string) => {
        killed.push(signal);
        // The SIGTERM fails: the child reports an error and stays open.
        if (signal === "SIGTERM") queueMicrotask(() => child.emit("error", new Error("kill EPERM")));
        return signal !== "SIGTERM";
      };
      child.unref = vi.fn();
      Object.assign(child.stdin, { destroy: () => destroyed.push("stdin") });
      Object.assign(child.stdout, { destroy: () => destroyed.push("stdout") });
      Object.assign(child.stderr, { destroy: () => destroyed.push("stderr") });
      const spawn = (() => child) as unknown as SpawnFn;
      let settled = false;
      const pending = runCrossHostCommand(HOST, ["rig", "queue", "staged", "--for", "laptop", "--json"], { spawn, timeoutMs: 20 })
        .then((r) => { settled = true; return r; });
      await vi.advanceTimersByTimeAsync(20);
      expect(killed).toEqual(["SIGTERM"]);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
      expect(settled).toBe(true);
      expect(killed).toEqual(["SIGTERM", "SIGKILL"]);
      expect(destroyed.sort()).toEqual(["stderr", "stdin", "stdout"]);
      expect(child.unref).toHaveBeenCalledTimes(1);
      const result = await pending;
      expect(result.ok ? "" : "sshStderr" in result ? result.sshStderr : "").toMatch(/^timed out after 20 ms[\s\S]*kill EPERM/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an ssh that closes stdin early (EPIPE on the write) is a result with the error in stderr, not a crash", async () => {
    const child = makeMockChild();
    const stdin = new EventEmitter() as EventEmitter & { write: (s: string) => void; end: () => void };
    stdin.write = () => { queueMicrotask(() => stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))); };
    stdin.end = () => {};
    (child as unknown as { stdin: typeof stdin }).stdin = stdin;
    const spawn = (() => {
      setImmediate(() => { child.stderr.emit("data", "Connection closed by 10.0.0.5 port 22\n"); child.emit("close", 255); });
      return child;
    }) as unknown as SpawnFn;
    const result = await runCrossHostCommand(HOST, ["rig", "queue", "staged-ack", "--for", "laptop", "--json"], { spawn, stdin: "{\"acks\":[]}" });
    expect(result).toMatchObject({ ok: false, failedStep: "ssh-unreachable" });
    expect(result.ok ? "" : "sshStderr" in result ? result.sshStderr : "").toContain("[stdin error] write EPIPE");
  });

  it("a command that ends inside the limit is classified as usual", async () => {
    const child = makeMockChild() as MockChild & { kill: () => boolean };
    child.kill = () => { throw new Error("must not be killed"); };
    const spawn = (() => { setImmediate(() => { child.stdout.emit("data", "{}\n"); child.emit("close", 0); }); return child; }) as unknown as SpawnFn;
    const result = await runCrossHostCommand(HOST, ["rig", "queue", "staged", "--for", "laptop", "--json"], { spawn, timeoutMs: 5_000 });
    expect(result).toMatchObject({ ok: true, stdout: "{}\n" });
  });
});

// ---------------------------------------------------------------------------
// #3628: onStdout, for a remote command that waits (a sign-in)
// ---------------------------------------------------------------------------

describe("runCrossHostCommand onStdout", () => {
  it("hands each stdout chunk over as it arrives, before the command ends, and still returns the whole stdout", async () => {
    let child: MockChild | undefined;
    const spawn = (() => {
      child = makeMockChild();
      return child as never;
    }) as SpawnFn;
    const seen: string[] = [];
    const running = runCrossHostCommand(HOST, ["rig", "auth", "login", "work"], { spawn, onStdout: (text) => seen.push(text) });
    await new Promise((resolve) => setImmediate(resolve));
    child!.stdout.emit("data", Buffer.from("state: waiting\n", "utf-8"));
    expect(seen).toEqual(["state: waiting\n"]);
    child!.stdout.emit("data", Buffer.from("outcome: saved\n", "utf-8"));
    child!.emit("close", 0);
    const result = await running;
    expect(seen).toEqual(["state: waiting\n", "outcome: saved\n"]);
    expect(result).toMatchObject({ ok: true, stdout: "state: waiting\noutcome: saved\n" });
  });
});

describe("runCrossHostCommand signal (CodeRabbit on #5251)", () => {
  it("stops the ssh process when the caller's signal aborts, and reports that the remote command may still run", async () => {
    let child: (MockChild & { kill: (s: string) => boolean }) | undefined;
    const kills: string[] = [];
    const spawn = (() => {
      child = Object.assign(makeMockChild(), { kill: (s: string) => { kills.push(s); queueMicrotask(() => child!.emit("close", null)); return true; } });
      return child as never;
    }) as SpawnFn;
    const stop = new AbortController();
    const running = runCrossHostCommand(HOST, ["rig", "auth", "login", "work"], { spawn, signal: stop.signal });
    await new Promise((resolve) => setImmediate(resolve));
    stop.abort();
    const result = await running;
    expect(kills).toEqual(["SIGTERM"]);
    expect(result).toMatchObject({ ok: false, failedStep: "ssh-unreachable" });
    expect((result as { sshStderr: string }).sshStderr).toContain("stopped here; the remote command may still be running");
  });
});

describe("runCrossHostCommand signal, round 2 (CodeRabbit on #5251)", () => {
  it("an error after the caller's SIGTERM (a failed signal) keeps the forced SIGKILL and stream cleanup", async () => {
    vi.useFakeTimers();
    try {
      const child = makeMockChild() as MockChild & { kill: (signal?: string) => boolean; unref: () => void };
      const killed: Array<string | undefined> = [];
      const destroyed: string[] = [];
      child.kill = (signal?: string) => {
        killed.push(signal);
        if (signal === "SIGTERM") queueMicrotask(() => child.emit("error", new Error("kill EPERM")));
        return signal !== "SIGTERM";
      };
      child.unref = vi.fn();
      Object.assign(child.stdin, { destroy: () => destroyed.push("stdin") });
      Object.assign(child.stdout, { destroy: () => destroyed.push("stdout") });
      Object.assign(child.stderr, { destroy: () => destroyed.push("stderr") });
      const spawn = (() => child) as unknown as SpawnFn;
      const stop = new AbortController();
      let settled = false;
      const pending = runCrossHostCommand(HOST, ["rig", "auth", "login", "work"], { spawn, signal: stop.signal })
        .then((r) => { settled = true; return r; });
      await vi.advanceTimersByTimeAsync(1);
      stop.abort();
      await vi.advanceTimersByTimeAsync(1);
      expect(killed).toEqual(["SIGTERM"]);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
      expect(settled).toBe(true);
      expect(killed).toEqual(["SIGTERM", "SIGKILL"]);
      expect(destroyed.sort()).toEqual(["stderr", "stdin", "stdout"]);
      expect(child.unref).toHaveBeenCalledTimes(1);
      const result = await pending;
      expect(result.ok ? "" : "sshStderr" in result ? result.sshStderr : "").toMatch(/^stopped here; the remote command may still be running[\s\S]*kill EPERM/);
    } finally {
      vi.useRealTimers();
    }
  });
});
