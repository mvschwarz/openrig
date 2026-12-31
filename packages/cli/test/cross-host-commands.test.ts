import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { captureCommand, type CaptureDeps } from "../src/commands/capture.js";
import { psCommand, type PsDeps } from "../src/commands/ps.js";
import { whoamiCommand, type WhoamiDeps } from "../src/commands/whoami.js";
import { providerCommand } from "../src/commands/provider.js";
import type { CrossHostResult, RunCrossHostCommandOpts } from "../src/cross-host-executor.js";
import type { HostEntry, HostRegistryLoadResult } from "../src/host-registry.js";

// Capture stdout / stderr / exitCode for command actions.
interface CapturedOutput {
  stdoutLines: string[];
  stderrLines: string[];
  stdoutWrites: string[];
  stderrWrites: string[];
  exitCode: number | undefined;
}

let captured: CapturedOutput;
let originalLog: typeof console.log;
let originalError: typeof console.error;
let originalStdoutWrite: typeof process.stdout.write;
let originalStderrWrite: typeof process.stderr.write;

beforeEach(() => {
  // P18: an env-less send DELIVERS-and-labels (no boundary refusal). Stub a DETERMINISTIC origin seat so
  // the SSH reconstruction's exact-argv assertions stay deterministic: with a resolved origin the relay
  // appends `--from <derived origin>` from the seat env — the P23-D1 skew-compat shim for pre-I4 remotes
  // (PM ruled --from removal to P23-D1, qitem-20260811055900-f5920c0e), NOT a boundary guard. An env-less
  // origin would simply omit `--from`. Individual provenance tests override the seat explicitly.
  vi.stubEnv("OPENRIG_SESSION_NAME", "origin@rig-a");
  vi.stubEnv("RIGGED_SESSION_NAME", "");
  captured = { stdoutLines: [], stderrLines: [], stdoutWrites: [], stderrWrites: [], exitCode: undefined };
  originalLog = console.log;
  originalError = console.error;
  originalStdoutWrite = process.stdout.write.bind(process.stdout);
  originalStderrWrite = process.stderr.write.bind(process.stderr);
  console.log = (...args: unknown[]) => { captured.stdoutLines.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { captured.stderrLines.push(args.map(String).join(" ")); };
  process.stdout.write = ((s: string | Uint8Array) => { captured.stdoutWrites.push(typeof s === "string" ? s : Buffer.from(s).toString("utf-8")); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => { captured.stderrWrites.push(typeof s === "string" ? s : Buffer.from(s).toString("utf-8")); return true; }) as typeof process.stderr.write;
  process.exitCode = undefined;
});

afterEach(() => {
  console.log = originalLog;
  console.error = originalError;
  process.stdout.write = originalStdoutWrite;
  process.stderr.write = originalStderrWrite;
  captured.exitCode = process.exitCode;
  process.exitCode = undefined;
  vi.unstubAllEnvs();
});

const KNOWN_REGISTRY: HostRegistryLoadResult = {
  ok: true,
  registry: {
    hosts: [{ id: "vm-a", transport: "ssh", target: "vm-a.local" }],
  },
};

function deps(overrides: { run?: (h: never, argv: readonly string[], opts?: RunCrossHostCommandOpts) => Promise<CrossHostResult>; registry?: HostRegistryLoadResult } = {}): SendDeps & CaptureDeps {
  const lifecycleDeps = { exists: () => false } as never;
  const clientFactory = (() => ({}) as never) as never;
  return {
    lifecycleDeps,
    clientFactory,
    hostRegistryLoader: () => overrides.registry ?? KNOWN_REGISTRY,
    crossHostRun: overrides.run ?? (async () => ({ ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 })),
  };
}

// ---------------------------------------------------------------------------
// `rig send --host <id>`
// ---------------------------------------------------------------------------

describe("send --host (cross-host short-circuit)", () => {
  it("a message that starts with -- reaches the remote as the message: options first, then --", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = sendCommand(deps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "Sent to dev-impl@my-rig\n", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a", "--json", "dev-impl@my-rig", "--", "--help me, this text starts with dashes"], { from: "user" });
    expect(captureCalls.argv).toEqual(["rig", "send", "--from", "origin@rig-a", "--json", "--", "dev-impl@my-rig", "--help me, this text starts with dashes"]);
    expect(captureCalls.argv!.indexOf("--")).toBe(captureCalls.argv!.length - 3);
  });

  it("happy path: forwards reconstructed argv to the executor and surfaces remote stdout verbatim", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = sendCommand(deps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "Sent to dev-impl@my-rig\nVerified: yes\n", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", "hello world", "--verify"], { from: "user" });
    // P18: with a resolved origin seat (stubbed above) the reconstruction deterministically appends
    // `--from <derived origin>` from the seat env (never a caller override) — the P23-D1 skew-compat shim
    // for pre-I4 remotes, not a boundary guard. An env-less origin would omit `--from`.
    expect(captureCalls.argv).toEqual(["rig", "send", "--verify", "--from", "origin@rig-a", "--", "dev-impl@my-rig", "hello world"]);
    expect(captured.stdoutLines[0]).toBe("[via host=vm-a (vm-a.local)]");
    const stdoutText = captured.stdoutWrites.join("");
    expect(stdoutText).toContain("Verified: yes");
    expect(process.exitCode).toBeUndefined();
  });

  it("sender provenance: SSH reconstruction appends --from <origin> when an origin session resolves", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "orch-lead@rig-a");
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = sendCommand(deps({
      run: async (_h, argv) => { captureCalls.argv = argv; return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }; },
    }));
    await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", "hi"], { from: "user" });
    const argv = captureCalls.argv!;
    expect(argv).toContain("--from");
    expect(argv[argv.indexOf("--from") + 1]).toBe("orch-lead@rig-a");
  });

  // P21 I4 (REVISED, was "explicit --from wins"): --from is DEPRECATED + IGNORED — the cross-host origin
  // is the relay's OWN authenticated seat env (its X-OpenRig-Session), never a caller-supplied override,
  // which was the forgeable surface. A forged --from must NOT appear in the reconstructed argv.
  it("explicit --from is IGNORED — the reconstructed argv carries the DERIVED seat origin, never a --from override", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "orch-lead@rig-a");
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = sendCommand(deps({
      run: async (_h, argv) => { captureCalls.argv = argv; return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }; },
    }));
    await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", "hi", "--from", "worker@rig-a"], { from: "user" });
    const argv = captureCalls.argv!;
    expect(argv[argv.indexOf("--from") + 1]).toBe("orch-lead@rig-a"); // the seat env, not the forged --from
    expect(argv).not.toContain("worker@rig-a"); // the --from override never rides the wire
  });

  // A2 (P23): the send --host relay passes the ORIGIN triple to the executor as the env-prefix identity
  // (OPENRIG_SESSION_NAME=<triple>), so the remote's rig derives the origin from its env. --from STAYS
  // additive (P23-D1: a pre-I4 remote still reads origin from it). A 3-part origin (an upstream relay's
  // triple) is preserved VERBATIM — never re-stamped with this host's id.
  it("A2 — passes the origin triple to the runner (env-prefix); --from stays additive; a 3-part origin is verbatim", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "orch-lead@rig-a@upstream-host"); // already 3-part (upstream relay)
    const captured: { argv?: readonly string[]; opts?: RunCrossHostCommandOpts } = {};
    const cmd = sendCommand(deps({
      run: async (_h, argv, opts) => { captured.argv = argv; captured.opts = opts; return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }; },
    }));
    await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", "hi"], { from: "user" });
    expect(captured.opts?.originTriple).toBe("orch-lead@rig-a@upstream-host"); // env-prefix identity, 3-part preserved verbatim
    const argv = captured.argv!;
    expect(argv).toContain("--from"); // STAYS (additive, P23-D1)
    expect(argv[argv.indexOf("--from") + 1]).toBe("orch-lead@rig-a@upstream-host"); // same origin on both surfaces
  });

  it("--verify honesty: SSH success + remote 'Verified: no' surfaces in output, NOT collapsed into success+silence", async () => {
    const cmd = sendCommand(deps({
      run: async () => ({ ok: true, failedStep: "none", stdout: "Sent to dev-impl@my-rig\nVerified: no\n", stderr: "", remoteExitCode: 0 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", "hi", "--verify"], { from: "user" });
    const stdoutText = captured.stdoutWrites.join("");
    expect(stdoutText).toContain("Verified: no"); // remote authority surfaced
    // ssh layer succeeded; CLI does NOT inject Verified: yes.
    expect(stdoutText).not.toMatch(/^Verified: yes$/m);
  });

  it("forwards --force, --wait-for-idle, --json flags into the remote argv", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = sendCommand(deps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "{}", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r", "msg", "--force", "--json"], { from: "user" });
    expect(captureCalls.argv).toContain("--force");
    expect(captureCalls.argv).toContain("--json");
  });

  it("JSON output wraps the executor result in a cross_host envelope", async () => {
    const cmd = sendCommand(deps({
      run: async () => ({ ok: true, failedStep: "none", stdout: "{}", stderr: "", remoteExitCode: 0 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r", "msg", "--json"], { from: "user" });
    const out = JSON.parse(captured.stdoutLines[0]!);
    expect(out.cross_host).toEqual({ host: "vm-a", target: "vm-a.local" });
    expect(out.result.ok).toBe(true);
  });

  it("unknown host id surfaces a friendly error with discoverability hint", async () => {
    const cmd = sendCommand(deps());
    await cmd.parseAsync(["--host", "vm-unknown", "s@r", "msg"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("unknown host id 'vm-unknown'");
    expect(captured.stderrLines.join("\n")).toContain("vm-a"); // known-id hint
    expect(process.exitCode).toBe(1);
  });

  it("registry load failure surfaces the error", async () => {
    const cmd = sendCommand(deps({
      registry: { ok: false, error: "host registry not found at /nope" },
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r", "msg"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("host registry not found");
    expect(process.exitCode).toBe(1);
  });

  it("ssh-unreachable failure → exit 1 with operator-actionable message", async () => {
    const cmd = sendCommand(deps({
      run: async () => ({ ok: false, failedStep: "ssh-unreachable", sshStderr: "ssh: connect to host: Connection refused" }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r", "msg"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("ssh to host=vm-a");
    expect(captured.stderrLines.join("\n")).toContain("Verify SSH access");
    expect(process.exitCode).toBe(1);
  });

  it("permission-gate failure → exit 1 with field-note hint", async () => {
    const cmd = sendCommand(deps({
      run: async () => ({ ok: false, failedStep: "permission-gate", sshStderr: "Permission denied", hint: "See keychain doc" }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r", "msg"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("permission/auth gate");
    expect(captured.stderrLines.join("\n")).toContain("See keychain doc");
    expect(process.exitCode).toBe(1);
  });

  it("remote-daemon-unreachable → exit 1 with daemon-start hint", async () => {
    const cmd = sendCommand(deps({
      run: async () => ({ ok: false, failedStep: "remote-daemon-unreachable", stdout: "", stderr: "Daemon not running", remoteExitCode: 1 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r", "msg"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("could not reach the remote daemon");
    expect(captured.stderrLines.join("\n")).toContain("rig daemon start");
    expect(process.exitCode).toBe(1);
  });

  it("remote-command-failed → exit 1 with remote stderr surfaced", async () => {
    const cmd = sendCommand(deps({
      run: async () => ({ ok: false, failedStep: "remote-command-failed", stdout: "", stderr: "session not found", remoteExitCode: 3 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r", "msg"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("remote rig command on host=vm-a failed");
    expect(captured.stderrLines.join("\n")).toContain("session not found");
    expect(process.exitCode).toBe(1);
  });

  // The remote `rig send` exits 1 for "Recorded, not delivered". Red before: only its stderr reached the failure line, and
  // the result line saying the message reached no seat was dropped.
  it("remote-command-failed with result lines: the remote's own stdout comes first, verbatim, then the failure line", async () => {
    const result = "Recorded, not delivered to s@r. Message recorded in the sender outbox, not delivered. No forwarding or automatic reassignment was performed.\n";
    const cmd = sendCommand(deps({
      run: async () => ({ ok: false, failedStep: "remote-command-failed", stdout: result,
        stderr: "Destination status: No local rig r; no live seat by this name on this daemon. The row keeps the exact destination.\n", remoteExitCode: 1 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r", "msg"], { from: "user" });
    expect(captured.stdoutLines[0]).toBe("[via host=vm-a (vm-a.local)]");
    expect(captured.stdoutWrites.join("")).toBe(result);
    expect(captured.stderrLines.join("\n")).toContain("remote rig command on host=vm-a failed (exit=1): Destination status: No local rig r");
    expect(process.exitCode).toBe(1);
  });

  it("JSON output for failure surfaces failedStep + permission-gate hint under result", async () => {
    const cmd = sendCommand(deps({
      run: async () => ({ ok: false, failedStep: "permission-gate", sshStderr: "Permission denied", hint: "See keychain doc" }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r", "msg", "--json"], { from: "user" });
    const out = JSON.parse(captured.stdoutLines[0]!);
    expect(out.cross_host).toEqual({ host: "vm-a", target: "vm-a.local" });
    expect(out.result.ok).toBe(false);
    expect(out.result.failedStep).toBe("permission-gate");
    expect(out.result.hint).toBe("See keychain doc");
    expect(process.exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// `rig capture --host <id>`
// ---------------------------------------------------------------------------

describe("capture --host (cross-host short-circuit)", () => {
  it("happy path: forwards reconstructed argv with session + lines", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = captureCommand(deps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "pane content here\n", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", "--lines", "50"], { from: "user" });
    expect(captureCalls.argv).toEqual(["rig", "capture", "dev-impl@my-rig", "--lines", "50"]);
    expect(captured.stdoutLines[0]).toBe("[via host=vm-a (vm-a.local)]");
    expect(captured.stdoutWrites.join("")).toContain("pane content here");
  });

  it("multi-target form: forwards --rig and --pod when no session is supplied", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = captureCommand(deps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "{}", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a", "--rig", "my-rig", "--pod", "dev", "--json"], { from: "user" });
    expect(captureCalls.argv).toEqual(["rig", "capture", "--rig", "my-rig", "--pod", "dev", "--json"]);
  });

  it("forwards an explicit --lines as given, even one this CLI wouldn't cut on (the remote decides)", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = captureCommand(deps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", "--lines", "5x"], { from: "user" });
    expect(captureCalls.argv).toEqual(["rig", "capture", "dev-impl@my-rig", "--lines", "5x"]);
  });

  it("forwards a fractional --lines as given: a positive parseInt means the remote decides", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = captureCommand(deps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", "--lines=3.5"], { from: "user" });
    expect(captureCalls.argv).toEqual(["rig", "capture", "dev-impl@my-rig", "--lines", "3.5"]);
  });

  it("forwards a non-positive or non-numeric --lines as the documented default of 20", async () => {
    for (const value of ["0", "-1", "abc"]) {
      const captureCalls: { argv?: readonly string[] } = {};
      const cmd = captureCommand(deps({
        run: async (_h, argv) => {
          captureCalls.argv = argv;
          return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 };
        },
      }));
      await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", `--lines=${value}`], { from: "user" });
      expect(captureCalls.argv).toEqual(["rig", "capture", "dev-impl@my-rig", "--lines", "20"]);
    }
  });

  it("forwards --history-plus-pane with the --lines it applies to", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = captureCommand(deps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", "--lines", "5", "--history-plus-pane"], { from: "user" });
    expect(captureCalls.argv).toEqual(["rig", "capture", "dev-impl@my-rig", "--lines", "5", "--history-plus-pane"]);
  });

  it("forwards --readable and --size", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = captureCommand(deps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a", "dev-impl@my-rig", "--readable", "--size", "160x50"], { from: "user" });
    expect(captureCalls.argv).toEqual(["rig", "capture", "dev-impl@my-rig", "--readable", "--size", "160x50"]);
  });

  it("unknown host id surfaces a friendly error", async () => {
    const cmd = captureCommand(deps());
    await cmd.parseAsync(["--host", "vm-bogus", "s@r"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("unknown host id 'vm-bogus'");
    expect(process.exitCode).toBe(1);
  });

  it("ssh-unreachable failure surfaces actionable error", async () => {
    const cmd = captureCommand(deps({
      run: async () => ({ ok: false, failedStep: "ssh-unreachable", sshStderr: "Connection refused" }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("ssh to host=vm-a");
    expect(process.exitCode).toBe(1);
  });

  it("JSON output wraps result in cross_host envelope", async () => {
    const cmd = captureCommand(deps({
      run: async () => ({ ok: true, failedStep: "none", stdout: "{}", stderr: "", remoteExitCode: 0 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "s@r", "--json"], { from: "user" });
    const out = JSON.parse(captured.stdoutLines[0]!);
    expect(out.cross_host).toEqual({ host: "vm-a", target: "vm-a.local" });
    expect(out.result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Compat regression: `rig send` and `rig capture` WITHOUT --host MUST NOT add
// the cross-host annotation and MUST NOT call the executor at all.
// ---------------------------------------------------------------------------

describe("compat regression: no --host means no cross-host annotation", () => {
  it("send help text mentions --host (so operators discover it)", () => {
    const cmd = sendCommand(deps());
    expect(cmd.helpInformation()).toContain("--host");
  });

  it("capture help text mentions --host", () => {
    const cmd = captureCommand(deps());
    expect(cmd.helpInformation()).toContain("--host");
  });

  it("send without --host does NOT call the cross-host executor (registry loader untouched, executor untouched)", async () => {
    const loaderSpy = vi.fn();
    const runSpy = vi.fn();
    // qitem-c113bd41: the local probe is advisory now — the send proceeds to
    // the ACTUAL local transport even when the probe fails, so the client
    // stub must answer the POST (the old empty stub relied on the removed
    // "Daemon not running" short-circuit).
    const postSpy = vi.fn(async (..._args: unknown[]) => ({ status: 200, data: { ok: true, sessionName: "s@r" } }));
    const cmd = sendCommand({
      lifecycleDeps: makeFailingLifecycleDeps(),
      clientFactory: () => ({ post: postSpy } as never),
      hostRegistryLoader: loaderSpy as never,
      crossHostRun: runSpy as never,
    });
    await cmd.parseAsync(["s@r", "msg"], { from: "user" });
    // The local transport was attempted exactly once — and the cross-host
    // machinery stayed untouched.
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy.mock.calls[0]![0]).toBe("/api/transport/send");
    expect(loaderSpy).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();
  });

  it("capture without --host does NOT call the cross-host executor", async () => {
    const loaderSpy = vi.fn();
    const runSpy = vi.fn();
    const cmd = captureCommand({
      lifecycleDeps: makeFailingLifecycleDeps(),
      clientFactory: () => ({} as never),
      hostRegistryLoader: loaderSpy as never,
      crossHostRun: runSpy as never,
    });
    await cmd.parseAsync(["s@r"], { from: "user" });
    expect(loaderSpy).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();
  });
});

function makeFailingLifecycleDeps(): never {
  // Stub LifecycleDeps that responds with "no daemon" on every probe — the
  // local-path branch short-circuits with "Daemon not running" before doing
  // anything cross-host.
  return {
    exists: (_p: string) => false,
    readFileText: (_p: string) => "",
    spawnDetached: () => ({ pid: 0 }),
    isPidAlive: (_p: number) => false,
    fetchHealthDetail: async () => ({ ok: false, code: "unreachable" }),
    // A refused connection is what makes the probe read "no daemon" (stopped).
    fetch: async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); },
    sleep: async () => {},
  } as never;
}

// ---------------------------------------------------------------------------
// `rig ps --host <id>` (C9b)
// ---------------------------------------------------------------------------

function psDeps(overrides: { run?: (h: never, argv: readonly string[]) => Promise<CrossHostResult>; registry?: HostRegistryLoadResult } = {}): PsDeps {
  return {
    lifecycleDeps: { exists: () => false } as never,
    clientFactory: (() => ({}) as never) as never,
    hostRegistryLoader: () => overrides.registry ?? KNOWN_REGISTRY,
    crossHostRun: overrides.run ?? (async () => ({ ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 })),
  };
}

describe("ps --host (cross-host short-circuit)", () => {
  it("argv reconstruction: forwards every shaping flag in operator-declared order", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = psCommand(psDeps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: '[{"rigName":"r1"}]\n', stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync([
      "--host", "vm-a", "--no-cleanup", "--nodes", "-A", "--full", "--limit", "20",
      "--fields", "rigName,sessionStatus", "--summary", "--filter", "status=running", "--json",
    ], { from: "user" });
    expect(captureCalls.argv).toEqual([
      "rig", "ps", "--no-cleanup", "--nodes", "--full", "--all-rigs", "--limit", "20", "--fields", "rigName,sessionStatus",
      "--summary", "--filter", "status=running", "--json",
    ]);
  });

  it("argv reconstruction: bare `--host vm-a` produces ['rig','ps'] with no extra flags", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = psCommand(psDeps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a"], { from: "user" });
    expect(captureCalls.argv).toEqual(["rig", "ps"]);
  });

  it("verbatim remote stdout passthrough on success — no double-JSON-wrapping", async () => {
    const remoteJson = '[{"rigName":"r1","status":"running"},{"rigName":"r2","status":"stopped"}]\n';
    const cmd = psCommand(psDeps({
      run: async () => ({ ok: true, failedStep: "none", stdout: remoteJson, stderr: "", remoteExitCode: 0 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "--json"], { from: "user" });
    const stdoutText = captured.stdoutWrites.join("");
    // Output is verbatim remote stdout; NOT wrapped in {cross_host:..., result:...}.
    expect(stdoutText).toBe(remoteJson);
    expect(stdoutText).not.toContain("cross_host");
  });

  it("gives each rig restart in an ssh host's --nodes output that host's --host, so it doesn't restart a same-named seat here", async () => {
    const next = `rig seat restart 'dev.impl@team' --keep-conversation --reason "<why>" --restart-anyway`;
    // As the remote's compact --json page prints them.
    const remoteJson = `${JSON.stringify({ entries: [{ rigName: "team", canonicalSessionName: "dev-impl@team", seatRig: { state: "stale", seatCli: "/old/cli/dist/index.js",
      seatVersion: "0.8.4", daemonCli: "/new/cli/dist/index.js", daemonVersion: "0.8.6", nextStep: next } }], totalNodes: 1, truncated: false })}\n`;
    const remoteText = `Rig command (dev-impl@team): stale: it runs rig 0.8.4 at /old/cli/dist/index.js, not the daemon's rig 0.8.6 at /new/cli/dist/index.js. Next step: ${next}\n`;
    await psCommand(psDeps({ run: async () => ({ ok: true, failedStep: "none", stdout: remoteJson, stderr: "", remoteExitCode: 0 }) }))
      .parseAsync(["--host", "vm-a", "--nodes", "-A", "--json"], { from: "user" });
    const page = JSON.parse(captured.stdoutWrites.join(""));
    expect(page.entries[0].seatRig.nextStep).toBe(`${next} --host 'vm-a'`);
    expect(page.totalNodes).toBe(1);
    captured.stdoutWrites.length = 0;
    await psCommand(psDeps({ run: async () => ({ ok: true, failedStep: "none", stdout: remoteText, stderr: "", remoteExitCode: 0 }) }))
      .parseAsync(["--host", "vm-a", "--nodes", "-A"], { from: "user" });
    expect(captured.stdoutWrites.join("")).toContain(`Next step: ${next} --host 'vm-a'\n`);
  });

  it("ssh-unreachable failure surfaces actionable error and exits 1", async () => {
    const cmd = psCommand(psDeps({
      run: async () => ({ ok: false, failedStep: "ssh-unreachable", sshStderr: "ssh: connect refused" }),
    }));
    await cmd.parseAsync(["--host", "vm-a"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("ssh to host=vm-a");
    expect(process.exitCode).toBe(1);
  });

  it("permission-gate failure surfaces hint and exits 1", async () => {
    const cmd = psCommand(psDeps({
      run: async () => ({ ok: false, failedStep: "permission-gate", sshStderr: "Permission denied", hint: "See keychain doc" }),
    }));
    await cmd.parseAsync(["--host", "vm-a"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("permission/auth gate");
    expect(captured.stderrLines.join("\n")).toContain("See keychain doc");
    expect(process.exitCode).toBe(1);
  });

  it("remote-daemon-unreachable surfaces daemon-start hint", async () => {
    const cmd = psCommand(psDeps({
      run: async () => ({ ok: false, failedStep: "remote-daemon-unreachable", stdout: "", stderr: "Daemon not running", remoteExitCode: 1 }),
    }));
    await cmd.parseAsync(["--host", "vm-a"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("could not reach the remote daemon");
    expect(process.exitCode).toBe(1);
  });

  it("remote-command-failed surfaces remote stderr", async () => {
    const cmd = psCommand(psDeps({
      run: async () => ({ ok: false, failedStep: "remote-command-failed", stdout: "", stderr: "Some rig error", remoteExitCode: 3 }),
    }));
    await cmd.parseAsync(["--host", "vm-a"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("remote rig command on host=vm-a failed");
    expect(process.exitCode).toBe(1);
  });

  // A remote `rig ps --nodes` that couldn't read one rig exits 3 and prints the rest: that partial result is forwarded
  // with exit 3, as a local partial read does, whichever way its stderr warning gets classified.
  const PARTIAL_STDOUT = '{"entries":[{"canonicalSessionName":"dev-impl@alpha"}],"totalNodes":1,"truncated":false,"skippedRigs":[{"rigId":"rB","rigName":"beta","error":"HTTP 503"}]}\n';
  const PARTIAL_STDERR = 'Warning: failed to fetch nodes for rig "beta" (HTTP 503). List rigs with: rig ps\n';
  it.each(["remote-command-failed", "remote-daemon-unreachable"] as const)("--nodes: a remote partial read (exit 3, %s) is forwarded with exit 3", async (failedStep) => {
    const cmd = psCommand(psDeps({
      run: async () => ({ ok: false, failedStep, stdout: PARTIAL_STDOUT, stderr: PARTIAL_STDERR, remoteExitCode: 3 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "--nodes", "-A", "--json"], { from: "user" });
    expect(captured.stdoutWrites.join("")).toBe(PARTIAL_STDOUT);
    expect(captured.stdoutLines.join("\n")).not.toContain("cross_host");
    expect(captured.stderrWrites.join("")).toBe(PARTIAL_STDERR);
    expect(process.exitCode).toBe(3);
  });

  it("--nodes: a remote partial read is forwarded in human output too, with exit 3", async () => {
    const cmd = psCommand(psDeps({
      run: async () => ({ ok: false, failedStep: "remote-command-failed", stdout: "RIG  SESSION\nalpha  dev-impl@alpha\n", stderr: PARTIAL_STDERR, remoteExitCode: 3 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "--nodes", "-A"], { from: "user" });
    expect(captured.stdoutLines.join("\n")).toContain("[via host=vm-a");
    expect(captured.stdoutWrites.join("")).toContain("dev-impl@alpha");
    expect(captured.stderrWrites.join("")).toBe(PARTIAL_STDERR);
    expect(captured.stderrLines.join("\n")).not.toContain("remote rig command on host=vm-a failed");
    expect(process.exitCode).toBe(3);
  });

  it("--nodes: any other remote failure (exit 2) keeps the cross-host error and exit 1", async () => {
    const cmd = psCommand(psDeps({
      run: async () => ({ ok: false, failedStep: "remote-command-failed", stdout: "", stderr: "Failed to fetch rig list (HTTP 503)", remoteExitCode: 2 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "--nodes", "-A", "--json"], { from: "user" });
    expect(captured.stdoutLines.join("\n")).toContain('"ok":false');
    expect(captured.stdoutWrites.join("")).toBe("");
    expect(process.exitCode).toBe(1);
  });

  it("unknown host id surfaces friendly error with discoverability hint", async () => {
    const cmd = psCommand(psDeps());
    await cmd.parseAsync(["--host", "vm-bogus"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("unknown host id 'vm-bogus'");
    expect(process.exitCode).toBe(1);
  });

  it("JSON output for failure surfaces top-level failedStep envelope", async () => {
    const cmd = psCommand(psDeps({
      run: async () => ({ ok: false, failedStep: "permission-gate", sshStderr: "Permission denied", hint: "See keychain doc" }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "--json"], { from: "user" });
    const out = JSON.parse(captured.stdoutLines[0]!);
    expect(out.ok).toBe(false);
    expect(out.cross_host).toEqual({ host: "vm-a", target: "vm-a.local" });
    expect(out.failedStep).toBe("permission-gate");
    expect(out.hint).toBe("See keychain doc");
    expect(process.exitCode).toBe(1);
  });

  it("help text mentions --host (operator discoverability)", () => {
    const cmd = psCommand(psDeps());
    expect(cmd.helpInformation()).toContain("--host");
  });

  it("compat regression: ps without --host does NOT call registry loader OR executor", async () => {
    const loaderSpy = vi.fn();
    const runSpy = vi.fn();
    const cmd = psCommand({
      lifecycleDeps: makeFailingLifecycleDeps(),
      clientFactory: () => ({} as never),
      hostRegistryLoader: loaderSpy as never,
      crossHostRun: runSpy as never,
    });
    await cmd.parseAsync([], { from: "user" });
    expect(loaderSpy).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// `rig whoami --host <id>` (C9b')
// ---------------------------------------------------------------------------

function whoamiDeps(overrides: { run?: (h: never, argv: readonly string[]) => Promise<CrossHostResult>; registry?: HostRegistryLoadResult } = {}): WhoamiDeps {
  return {
    lifecycleDeps: { exists: () => false } as never,
    clientFactory: (() => ({}) as never) as never,
    hostRegistryLoader: () => overrides.registry ?? KNOWN_REGISTRY,
    crossHostRun: overrides.run ?? (async () => ({ ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 })),
  };
}

describe("whoami --host (cross-host short-circuit)", () => {
  it("argv reconstruction: forwards --node-id, --session, --json in operator-declared order", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = whoamiCommand(whoamiDeps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "{}", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync([
      "--host", "vm-a", "--node-id", "01ABC", "--session", "foo@rig", "--json",
    ], { from: "user" });
    expect(captureCalls.argv).toEqual([
      "rig", "whoami", "--node-id", "01ABC", "--session", "foo@rig", "--json",
    ]);
  });

  it.each(["--full", "--verbose"])("forwards %s over SSH as the full payload request", async (flag) => {
    const calls: { argv?: readonly string[] } = {};
    const fullPayload = '{"identity":{"rigName":"remote"},"contextUsage":{"availability":"known"},"workspace":{"root":"/fixture"}}\n';
    const cmd = whoamiCommand(whoamiDeps({
      run: async (_host, argv) => {
        calls.argv = argv;
        // The remote CLI receives the reconstructed argv and selects its view.
        return { ok: true, failedStep: "none", stdout: argv.includes("--full") ? fullPayload : '{"identity":{"rigName":"remote"}}\n', stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a", "--session", "worker@remote", "--json", flag], { from: "user" });
    expect(calls.argv).toEqual(["rig", "whoami", "--session", "worker@remote", "--json", "--full"]);
    expect(captured.stdoutWrites.join("")).toBe(fullPayload);
    expect(process.exitCode).toBeUndefined();
  });

  it("argv reconstruction: bare `--host vm-a` produces ['rig','whoami'] with no extra flags", async () => {
    const captureCalls: { argv?: readonly string[] } = {};
    const cmd = whoamiCommand(whoamiDeps({
      run: async (_h, argv) => {
        captureCalls.argv = argv;
        return { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 };
      },
    }));
    await cmd.parseAsync(["--host", "vm-a"], { from: "user" });
    expect(captureCalls.argv).toEqual(["rig", "whoami"]);
  });

  it("cross-host runs BEFORE local identity-source resolution (no local --node-id/--session required)", async () => {
    // Critical for whoami: the local resolveIdentitySource() walks env vars and
    // tmux pane metadata. Cross-host must NOT require any of that — the remote
    // rig has its own identity context.
    const cmd = whoamiCommand(whoamiDeps({
      run: async () => ({ ok: true, failedStep: "none", stdout: '{"rigName":"remote"}\n', stderr: "", remoteExitCode: 0 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "--json"], { from: "user" });
    // Should NOT have errored on "Cannot determine identity"; should have
    // successfully written remote stdout.
    expect(captured.stderrLines.join("\n")).not.toContain("Cannot determine identity");
    const stdoutText = captured.stdoutWrites.join("");
    expect(stdoutText).toContain("remote");
  });

  it("verbatim remote stdout passthrough on success — no double-JSON-wrapping", async () => {
    const remoteJson = '{"resolvedBy":"node_id","identity":{"rigName":"x"}}\n';
    const cmd = whoamiCommand(whoamiDeps({
      run: async () => ({ ok: true, failedStep: "none", stdout: remoteJson, stderr: "", remoteExitCode: 0 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "--json"], { from: "user" });
    const stdoutText = captured.stdoutWrites.join("");
    expect(stdoutText).toBe(remoteJson);
    expect(stdoutText).not.toContain("cross_host");
  });

  it("ssh-unreachable failure exits 1 with actionable message", async () => {
    const cmd = whoamiCommand(whoamiDeps({
      run: async () => ({ ok: false, failedStep: "ssh-unreachable", sshStderr: "Connection refused" }),
    }));
    await cmd.parseAsync(["--host", "vm-a"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("ssh to host=vm-a");
    expect(process.exitCode).toBe(1);
  });

  it("unknown host id surfaces friendly error", async () => {
    const cmd = whoamiCommand(whoamiDeps());
    await cmd.parseAsync(["--host", "vm-bogus"], { from: "user" });
    expect(captured.stderrLines.join("\n")).toContain("unknown host id 'vm-bogus'");
    expect(process.exitCode).toBe(1);
  });

  it("JSON output for failure surfaces top-level failedStep envelope", async () => {
    const cmd = whoamiCommand(whoamiDeps({
      run: async () => ({ ok: false, failedStep: "remote-daemon-unreachable", stdout: "", stderr: "Daemon not running", remoteExitCode: 1 }),
    }));
    await cmd.parseAsync(["--host", "vm-a", "--json"], { from: "user" });
    const out = JSON.parse(captured.stdoutLines[0]!);
    expect(out.ok).toBe(false);
    expect(out.cross_host).toEqual({ host: "vm-a", target: "vm-a.local" });
    expect(out.failedStep).toBe("remote-daemon-unreachable");
    expect(process.exitCode).toBe(1);
  });

  it("help text mentions --host", () => {
    const cmd = whoamiCommand(whoamiDeps());
    expect(cmd.helpInformation()).toContain("--host");
  });

  it("compat regression: whoami without --host does NOT call registry loader OR executor", async () => {
    const loaderSpy = vi.fn();
    const runSpy = vi.fn();
    const cmd = whoamiCommand({
      lifecycleDeps: makeFailingLifecycleDeps(),
      clientFactory: () => ({} as never),
      hostRegistryLoader: loaderSpy as never,
      crossHostRun: runSpy as never,
    });
    // Passing --node-id avoids the "cannot determine identity" branch; the
    // local daemon-down path runs after that (or partial-result; either way
    // does NOT consult the cross-host machinery).
    await cmd.parseAsync(["--node-id", "abc"], { from: "user" });
    expect(loaderSpy).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// `rig ps --host <id>` — OPR.0.4.0.34 breadth-flag forwarding over SSH
// ---------------------------------------------------------------------------

describe("ps --host (cross-host argv forwarding, OPR.0.4.0.34)", () => {
  function psWithCapture(cap: { argv?: readonly string[] }) {
    return psCommand(deps({
      run: async (_h, argv) => {
        cap.argv = argv;
        return { ok: true, failedStep: "none", stdout: "[]", stderr: "", remoteExitCode: 0 };
      },
    }) as unknown as PsDeps);
  }

  it("forwards -A/--all-rigs into the remote SSH argv (breadth preserved across the hop)", async () => {
    const cap: { argv?: readonly string[] } = {};
    await psWithCapture(cap).parseAsync(["--host", "vm-a", "-A", "--nodes", "--json"], { from: "user" });
    expect(cap.argv).toContain("--all-rigs");
    expect(cap.argv).toContain("--nodes");
  });

  it("forwards --active into the remote SSH argv (also covers --running via normalization)", async () => {
    const capRunning: { argv?: readonly string[] } = {};
    await psWithCapture(capRunning).parseAsync(["--host", "vm-a", "--running", "--json"], { from: "user" });
    expect(capRunning.argv).toContain("--active");

    const capActive: { argv?: readonly string[] } = {};
    await psWithCapture(capActive).parseAsync(["--host", "vm-a", "--active", "--json"], { from: "user" });
    expect(capActive.argv).toContain("--active");
  });
});

// ---------------------------------------------------------------------------
// `rig provider account add|list|remove --host <id>` (#3625)
// ---------------------------------------------------------------------------

describe("provider account --host (runs on that machine's SSH entry)", () => {
  const SSH_AND_HTTP: HostRegistryLoadResult = { ok: true, registry: { hosts: [
    { id: "vm-a", transport: "ssh", target: "vm-a.local" },
    { id: "vm-http", transport: "http", url: "http://vm-a.local:7433" },
  ] as HostEntry[] } };
  let ran: Array<{ host: string; argv: readonly string[]; origin?: string }>;
  const account = (args: string[], reply: CrossHostResult = { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }) => {
    ran = [];
    const clientFactory = vi.fn();
    return providerCommand({ lifecycleDeps: { exists: () => false } as never, clientFactory: clientFactory as never }, {
      env: { OPENRIG_SESSION_NAME: "dev-core@fleet" },
      host: {
        hostRegistryLoader: () => SSH_AND_HTTP,
        selfHostId: async () => "host-a",
        crossHostRun: async (entry, argv, opts) => { ran.push({ host: entry.id, argv, origin: opts?.originTriple }); return reply; },
      },
    }).parseAsync(["account", ...args], { from: "user" }).then(() => clientFactory);
  };

  it("add, list and remove send the same command to that machine, as this seat, and never reach the local daemon", async () => {
    const local = await account(["add", "max-1", "--provider", "claude", "--token-file", "/keys/max-1", "--host", "vm-a"],
      { ok: true, failedStep: "none", stdout: "Added the claude account max-1: the token file /keys/max-1.\n", stderr: "", remoteExitCode: 0 });
    expect(ran).toEqual([{ host: "vm-a", argv: ["rig", "provider", "account", "add", "max-1", "--provider", "claude", "--token-file", "/keys/max-1"], origin: "dev-core@fleet@host-a" }]);
    expect(local).not.toHaveBeenCalled();
    expect(captured.stdoutWrites.join("")).toContain("Added the claude account max-1");
    expect(captured.stderrLines).toContain("[via host=vm-a (vm-a.local)]");

    await account(["add", "work", "--provider", "codex", "--codex-home", "/homes/a", "--login", "work", "--json", "--host", "vm-a"]);
    expect(ran[0]!.argv).toEqual(["rig", "provider", "account", "add", "work", "--provider", "codex", "--codex-home", "/homes/a", "--login", "work", "--json"]);
    await account(["list", "--provider", "codex", "--json", "--host", "vm-a"]);
    expect(ran[0]!.argv).toEqual(["rig", "provider", "account", "list", "--provider", "codex", "--json"]);
    await account(["remove", "max-1", "--provider", "claude", "--host", "vm-a"]);
    expect(ran[0]!.argv).toEqual(["rig", "provider", "account", "remove", "max-1", "--provider", "claude"]);
  });

  it("the remote refusal comes back as its own output and exit status", async () => {
    await account(["add", "open", "--provider", "claude", "--api-key-file", "/keys/open", "--host", "vm-a"],
      { ok: false, failedStep: "remote-command-failed", stdout: "", stderr: "the API-key file must be private (0600 or 0400) and at most 8192 bytes. Nothing was stored.\n", remoteExitCode: 1 } as CrossHostResult);
    expect(captured.stderrWrites.join("")).toContain("must be private (0600 or 0400)");
    expect(process.exitCode).toBe(1);
  });

  it("a lost connection during add or remove is an unknown outcome naming the list to check; during list, a failure", async () => {
    const lost = { ok: false, failedStep: "ssh-unreachable", sshStderr: "ssh: connect to host: Connection refused" } as CrossHostResult;
    for (const verb of [["add", "max-1", "--provider", "claude", "--token-file", "/keys/max-1"], ["remove", "max-1", "--provider", "claude"]]) {
      await account([...verb, "--host", "vm-a"], lost);
      expect(captured.stderrLines.join("\n")).toContain("remote-outcome-unknown");
      expect(captured.stderrLines.join("\n")).toContain("rig provider account list --host vm-a --provider claude");
      captured.stderrLines.length = 0;
    }
    await account(["list", "--host", "vm-a"], lost);
    expect(captured.stderrLines.join("\n")).not.toContain("remote-outcome-unknown");
    expect(process.exitCode).toBe(1);
  });

  it("status runs on that machine with the same options and output; a lost connection is a plain failure, since it reads", async () => {
    ran = [];
    const status = (args: string[], reply?: CrossHostResult) => providerCommand({ lifecycleDeps: { exists: () => false } as never, clientFactory: vi.fn() as never }, {
      env: { OPENRIG_SESSION_NAME: "dev-core@fleet" },
      host: { hostRegistryLoader: () => SSH_AND_HTTP, selfHostId: async () => "host-a",
        crossHostRun: async (entry, argv, opts) => { ran.push({ host: entry.id, argv, origin: opts?.originTriple });
          return reply ?? { ok: true, failedStep: "none", stdout: "{\"bindings\":[]}\n", stderr: "", remoteExitCode: 0 }; } },
    }).parseAsync(args, { from: "user" });
    await status(["status", "--json", "--host", "vm-a"]);
    expect(ran).toEqual([{ host: "vm-a", origin: "dev-core@fleet@host-a", argv: ["rig", "provider", "status", "--json"] }]);
    expect(captured.stdoutWrites.join("")).toContain('{"bindings":[]}');
    ran = [];
    await status(["status", "--refresh", "--provider", "claude", "--host", "vm-a"]);
    expect(ran[0]!.argv).toEqual(["rig", "provider", "status", "--refresh", "--provider", "claude"]);
    captured.stderrLines.length = 0;
    await status(["status", "--host", "vm-a"], { ok: false, failedStep: "ssh-unreachable", sshStderr: "ssh: connect to host: Connection refused" } as CrossHostResult);
    expect(captured.stderrLines.join("\n")).not.toContain("remote-outcome-unknown");
    expect(process.exitCode).toBe(1);
  });

  it("assign plans on that machine with the same options; a lost connection is a plain failure, since it changes nothing", async () => {
    ran = [];
    const plan = (args: string[], reply?: CrossHostResult) => providerCommand({ lifecycleDeps: { exists: () => false } as never, clientFactory: vi.fn() as never }, {
      env: { OPENRIG_SESSION_NAME: "dev-core@fleet" },
      host: { hostRegistryLoader: () => SSH_AND_HTTP, selfHostId: async () => "host-a",
        crossHostRun: async (entry, argv, opts) => { ran.push({ host: entry.id, argv, origin: opts?.originTriple });
          return reply ?? { ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }; } },
    }).parseAsync(args, { from: "user" });
    await plan(["assign", "fleet", "--provider", "codex", "--account", "team", "--include-overrides", "--account-home", "/prepared", "--json", "--host", "vm-a"]);
    expect(ran).toEqual([{ host: "vm-a", origin: "dev-core@fleet@host-a",
      argv: ["rig", "provider", "assign", "fleet", "--provider", "codex", "--account", "team", "--include-overrides", "--account-home", "/prepared", "--json"] }]);
    captured.stderrLines.length = 0;
    await plan(["assign", "fleet", "--provider", "claude", "--account", "max-2", "--host", "vm-a"],
      { ok: false, failedStep: "ssh-unreachable", sshStderr: "ssh: connect to host: Connection refused" } as CrossHostResult);
    expect(captured.stderrLines.join("\n")).not.toContain("remote-outcome-unknown");
    expect(process.exitCode).toBe(1);

    // Applying changes seats there: it forwards the digest, and a lost connection is an unknown outcome naming the plan,
    // which shows each seat's last result.
    ran = [];
    await plan(["assign", "fleet", "--provider", "claude", "--account", "max-2", "--apply", "--plan", "0123456789ab", "--host", "vm-a"]);
    expect(ran[0]!.argv).toEqual(["rig", "provider", "assign", "fleet", "--provider", "claude", "--account", "max-2", "--apply", "--plan", "0123456789ab"]);
    captured.stderrLines.length = 0;
    await plan(["assign", "fleet", "--provider", "claude", "--account", "max-2", "--apply", "--plan", "0123456789ab", "--host", "vm-a"],
      { ok: false, failedStep: "ssh-unreachable", sshStderr: "ssh: connect to host: Connection refused" } as CrossHostResult);
    expect(captured.stderrLines.join("\n")).toContain("remote-outcome-unknown");
    expect(captured.stderrLines.join("\n")).toContain("rig provider assign fleet --provider claude --account max-2 --host vm-a");
  });

  it("an HTTP entry can't run it, and a bad option is refused here; neither runs anything", async () => {
    await account(["list", "--host", "vm-http"]);
    expect(ran).toEqual([]);
    expect(captured.stderrLines.join("\n")).toContain("rig provider account list --host vm-http");
    await account(["add", "x", "--provider", "claude", "--host", "vm-a"]);
    expect(ran).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});
