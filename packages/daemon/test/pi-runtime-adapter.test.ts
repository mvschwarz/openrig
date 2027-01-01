// OPR.0.4.6.PI1 — hermetic tests for the Pi runtime adapter, the resume
// adapter, and the runner protocol builders. No live Pi: launch/resume/fork
// COMMAND CONSTRUCTION, sidecar-driven token capture, trust-flag posture, and
// the deny-by-default env allowlist (BR-3) are all pure/fake-backed. The live
// legs are the VM proof contract.

import nodePath from "node:path";
import { describe, it, expect, vi } from "vitest";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { PiRuntimeAdapter, type PiAdapterFsOps } from "../src/adapters/pi-runtime-adapter.js";
import { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import { OmpResumeAdapter } from "../src/adapters/omp-resume.js";
import { OmpRuntimeAdapter } from "../src/adapters/omp-runtime-adapter.js";
import {
  piSeatPaths, buildPiRunnerCommand, buildPiChildArgs, buildPiChildEnv,
  PI_ENV_BASELINE_VARS,
  providerFromModel, parsePiRunnerState, buildPendingRunnerState, PI_RUNNER_READY_MARKER, piRunnerInterpreter,
} from "../src/adapters/pi-runner-protocol.js";
import { shellWord } from "../src/adapters/shell-quote.js";
import { SEAT_ENV_KEYS_VAR, SEAT_PROXY_CA_ENV_VARS } from "../src/domain/seat-env.js";

const STATE_ROOT = "/openrig-home/state/pi";
const RUNNER = "/daemon-dist/adapters/pi-runner.js";
const SESSION = "devpi-a@some-rig";
const SESSION_FILE = `${STATE_ROOT}/${SESSION}/sessions/2026-07-06T10-00-00_0197a2f0.jsonl`;
const PI_FLOOR_EFFECT = {
  runtime: "pi",
  axis: "resource_trust",
  state: "observed",
  value: "no-approve",
} as const;

function mockTmux(overrides?: {
  sendText?: (target: string, text: string) => Promise<TmuxResult>;
  sendShellCommand?: (target: string, text: string) => Promise<TmuxResult>;
  sendKeys?: (target: string, keys: string[]) => Promise<TmuxResult>;
  capturePaneContent?: (target: string, lines?: number, opts?: { joinWrappedLines?: boolean }) => Promise<string | null>;
  hasSession?: (target: string) => Promise<boolean>;
  getPaneCommand?: (target: string) => Promise<string | null>;
}) {
  return {
    sendText: overrides?.sendText ?? vi.fn(async () => ({ ok: true as const })),
    sendShellCommand: overrides?.sendShellCommand ?? vi.fn(async () => ({ ok: true as const })),
    sendKeys: overrides?.sendKeys ?? vi.fn(async () => ({ ok: true as const })),
    capturePaneContent: overrides?.capturePaneContent ?? vi.fn(async () => ""),
    hasSession: overrides?.hasSession ?? vi.fn(async () => true),
    getPaneCommand: overrides?.getPaneCommand ?? vi.fn(async () => "node"),
    getSessionEnv: async (_session: string, key: string) => key === "OPENRIG_NODE_ID" ? "node-pi" : undefined,
    createSession: async () => ({ ok: true as const }),
    killSession: async () => ({ ok: true as const }),
    listSessions: async () => [],
  } as unknown as TmuxAdapter;
}

/** Extract the --launch-id value the adapter typed into the pane (the runner
 *  would stamp this into its sidecar writes). */
function launchIdFrom(cmd: string): string {
  const m = /--launch-id '([^']+)'/.exec(cmd);
  if (!m) throw new Error("typed command carries no --launch-id");
  return m[1]!;
}

/** In-memory fs. `files` maps absolute path -> content. */
function memFs(files: Record<string, string> = {}): PiAdapterFsOps & { files: Record<string, string>; dirs: Set<string> } {
  const dirs = new Set<string>();
  return {
    files,
    dirs,
    readFile: (p) => {
      if (!(p in files)) throw new Error(`ENOENT: ${p}`);
      return files[p]!;
    },
    writeFile: (p, c) => { files[p] = c; },
    exists: (p) => p in files || dirs.has(p),
    mkdirp: (p) => { dirs.add(p); },
    listFiles: () => [],
  };
}

function readyState(sessionFile: string = SESSION_FILE, launchId?: string): string {
  return JSON.stringify({ ready: true, launchId, sessionFile, sessionId: "0197a2f0", updatedAt: "2026-07-06T10:00:01Z" });
}

function adapterWith(fs: PiAdapterFsOps, tmux: TmuxAdapter, trust?: "approve" | "no-approve") {
  return new PiRuntimeAdapter({
    tmux, fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER,
    trustPosture: trust, sleep: async () => {},
  });
}

// ── protocol builders ─────────────────────────────────────────────────────────

describe("pi-runner-protocol", () => {
  it("derives the seat state layout from stateRoot + sessionName", () => {
    const p = piSeatPaths(STATE_ROOT, SESSION);
    expect(p.agentDir).toBe(nodePath.join(STATE_ROOT, SESSION, "agent"));
    expect(p.sessionsDir).toBe(nodePath.join(STATE_ROOT, SESSION, "sessions"));
    expect(p.runnerStatePath).toBe(nodePath.join(STATE_ROOT, SESSION, "runner-state.json"));
  });

  // A daemon whose interpreter path holds a space: the command quotes it, and the assertions above read it the same way.
  it("quotes an interpreter path that holds a space", () => {
    const original = Object.getOwnPropertyDescriptor(process, "execPath")!;
    Object.defineProperty(process, "execPath", { ...original, value: "/opt/Node Dist/bin/node" });
    try {
      const cmd = buildPiRunnerCommand({ runnerEntryPath: RUNNER, sessionName: SESSION, stateRoot: STATE_ROOT, cwd: "/work", trust: "no-approve", launchId: "launch-1" });
      expect(cmd.startsWith(`'/opt/Node Dist/bin/node' '${RUNNER}'`)).toBe(true);
      expect(cmd).toContain(`${shellWord(piRunnerInterpreter())} '${RUNNER}'`);
    } finally { Object.defineProperty(process, "execPath", original); }
  });

  it("builds the pane command with an EXPLICIT trust flag (BR-5) and no @file args", () => {
    const cmd = buildPiRunnerCommand({
      runnerEntryPath: RUNNER, sessionName: SESSION, stateRoot: STATE_ROOT,
      cwd: "/work", trust: "no-approve", model: "zai/glm-5.2", launchId: "launch-1",
    });
    // The interpreter is written as the builder writes it, quoted for the shell when its path needs quoting.
    expect(cmd).toContain(`${shellWord(piRunnerInterpreter())} '${RUNNER}'`);
    expect(cmd).toContain("--launch-id 'launch-1'");
    expect(cmd).toContain("--no-approve");
    expect(cmd).toContain("--model 'zai/glm-5.2'");
    // No ARG starts with "@" (Pi's @file form). "@" INSIDE a value is fine —
    // the canonical session name (pod-member@rig) always carries one.
    expect(cmd).not.toMatch(/ '@| @/);
  });

  it("passes --session for resume and --fork for fork, never both", () => {
    const resume = buildPiRunnerCommand({
      runnerEntryPath: RUNNER, sessionName: SESSION, stateRoot: STATE_ROOT,
      cwd: "/work", trust: "approve", sessionFile: SESSION_FILE, launchId: "launch-1",
    });
    expect(resume).toContain(`--session '${SESSION_FILE}'`);
    expect(resume).not.toContain("--fork");
    expect(resume).not.toContain("--resume"); // the picker is forbidden in managed paths

    const fork = buildPiRunnerCommand({
      runnerEntryPath: RUNNER, sessionName: SESSION, stateRoot: STATE_ROOT,
      cwd: "/work", trust: "approve", forkRef: SESSION_FILE, launchId: "launch-1",
    });
    expect(fork).toContain(`--fork '${SESSION_FILE}'`);
    expect(fork).not.toContain("--session ");
  });

  it("builds pi child argv with rpc mode, explicit --session-dir, --name, and trust", () => {
    const args = buildPiChildArgs({
      sessionsDir: "/seat/sessions", sessionName: SESSION, trust: "no-approve", model: "kimi-coding/k2p7",
    });
    expect(args).toEqual([
      "--mode", "rpc",
      "--session-dir", "/seat/sessions",
      "--name", SESSION,
      "--no-approve",
      "--model", "kimi-coding/k2p7",
    ]);
  });

  it("prefers --session over --fork in child argv (mutual exclusion upstream)", () => {
    const args = buildPiChildArgs({
      sessionsDir: "/s", sessionName: SESSION, trust: "approve",
      sessionFile: "/a.jsonl", forkRef: "/b.jsonl",
    });
    expect(args).toContain("--session");
    expect(args).not.toContain("--fork");
  });

  it("parses provider from provider/id model declarations", () => {
    expect(providerFromModel("zai/glm-5.2")).toBe("zai");
    expect(providerFromModel("kimi-coding/k2p7")).toBe("kimi-coding");
    expect(providerFromModel("glm-5.2")).toBeNull();
    expect(providerFromModel(undefined)).toBeNull();
  });

  it("rejects malformed runner-state JSON honestly", () => {
    expect(parsePiRunnerState("not json")).toBeNull();
    expect(parsePiRunnerState("[]")).toBeNull();
    expect(parsePiRunnerState(JSON.stringify({ ready: "yes", updatedAt: "t" }))).toBeNull();
    expect(parsePiRunnerState(readyState())).toMatchObject({ ready: true, sessionFile: SESSION_FILE });
  });
});

describe("buildPiChildEnv — deny-by-default allowlist (BR-3)", () => {
  const source = {
    PATH: "/usr/bin", HOME: "/home/seat", TERM: "xterm",
    AWS_SECRET_ACCESS_KEY: "leak-me", OPENRIG_ACTIVITY_HOOK_TOKEN: "secret",
    GITHUB_TOKEN: "leak-me-too", ZAI_API_KEY: "zai-key", KIMI_API_KEY: "kimi-key",
    OPENROUTER_API_KEY: "or-key", MINIMAX_API_KEY: "minimax-key",
  };

  it("preserves managed identity and instance/context provenance, not ambient OpenRig settings", () => {
    const managed = {
      OPENRIG_NODE_ID: "node-17", OPENRIG_SESSION_NAME: SESSION,
      OPENRIG_HOME: "/private/instance", OPENRIG_URL: "http://127.0.0.1:17433",
      OPENRIG_HOST: "127.0.0.1", OPENRIG_PORT: "17433",
      OPENRIG_RUNTIME: "pi", OPENRIG_OCCUPANT_GENERATION: "generation-current",
      OPENRIG_SHARED_DOCS_ROOT: "/private/context",
    };
    const env = buildPiChildEnv({
      ...source, ...managed, OPENRIG_UNREVIEWED_SETTING: "exclude",
      OPENRIG_TERMINAL_BEARER_TOKEN: "exclude", OPENAI_API_KEY: "exclude",
      BASH_ENV: "/untrusted/startup", ENV: "/untrusted/startup", NODE_OPTIONS: "--inspect",
      TMUX: "/some/socket", TMUX_PANE: "%7", RIGGED_SESSION_NAME: "stale@other",
    }, { agentDir: "/seat/agent", sessionsDir: "/seat/sessions", model: "openrouter/example" });
    expect(env).toMatchObject(managed);
    expect(env.OPENROUTER_API_KEY).toBe("or-key");
    for (const name of ["OPENRIG_UNREVIEWED_SETTING", "OPENRIG_TERMINAL_BEARER_TOKEN",
      "OPENRIG_ACTIVITY_HOOK_TOKEN", "OPENAI_API_KEY", "ZAI_API_KEY", "KIMI_API_KEY",
      "MINIMAX_API_KEY",
      "BASH_ENV", "ENV", "NODE_OPTIONS", "TMUX", "TMUX_PANE", "RIGGED_SESSION_NAME"]) {
      expect(env).not.toHaveProperty(name);
    }
  });

  it("does not invent missing or empty managed identity", () => {
    const opts = { agentDir: "/seat/agent", sessionsDir: "/seat/sessions" };
    expect(buildPiChildEnv({}, opts)).not.toHaveProperty("OPENRIG_SESSION_NAME");
    expect(buildPiChildEnv({}, opts)).not.toHaveProperty("OPENRIG_NODE_ID");
    expect(buildPiChildEnv({ OPENRIG_SESSION_NAME: "" }, opts).OPENRIG_SESSION_NAME).toBe("");
  });

  it("passes baseline vars + seat isolation roots, and NOTHING else", () => {
    const env = buildPiChildEnv(source, { agentDir: "/seat/agent", sessionsDir: "/seat/sessions" });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.PI_CODING_AGENT_DIR).toBe("/seat/agent");
    expect(env.PI_CODING_AGENT_SESSION_DIR).toBe("/seat/sessions");
    expect(env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(env).not.toHaveProperty("OPENRIG_ACTIVITY_HOOK_TOKEN");
    // No declared provider — neither key crosses the boundary.
    expect(env).not.toHaveProperty("ZAI_API_KEY");
    expect(env).not.toHaveProperty("KIMI_API_KEY");
  });

  it("passes ONLY the declared provider's key var", () => {
    const env = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "zai/glm-5.2" });
    expect(env.ZAI_API_KEY).toBe("zai-key");
    expect(env).not.toHaveProperty("KIMI_API_KEY");
    expect(env).not.toHaveProperty("OPENROUTER_API_KEY");
    expect(env).not.toHaveProperty("MINIMAX_API_KEY");

    const kimi = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "kimi-coding/k2p7" });
    expect(kimi.KIMI_API_KEY).toBe("kimi-key");
    expect(kimi).not.toHaveProperty("ZAI_API_KEY");
    expect(kimi).not.toHaveProperty("MINIMAX_API_KEY");

    const minimax = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "minimax/MiniMax-M3" });
    expect(minimax.MINIMAX_API_KEY).toBe("minimax-key");
    expect(minimax).not.toHaveProperty("ZAI_API_KEY");
    expect(minimax).not.toHaveProperty("KIMI_API_KEY");
    expect(minimax).not.toHaveProperty("OPENROUTER_API_KEY");
  });

  it("openrouter passes only OPENROUTER_API_KEY", () => {
    const env = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "openrouter/z-ai/glm-4.6" });
    expect(env.OPENROUTER_API_KEY).toBe("or-key");
    expect(env).not.toHaveProperty("ZAI_API_KEY");
    expect(env).not.toHaveProperty("KIMI_API_KEY");
  });

  it("minimax passes only MINIMAX_API_KEY", () => {
    const env = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "minimax/MiniMax-M3" });
    expect(env.MINIMAX_API_KEY).toBe("minimax-key");
    expect(env).not.toHaveProperty("ZAI_API_KEY");
    expect(env).not.toHaveProperty("KIMI_API_KEY");
    expect(env).not.toHaveProperty("OPENROUTER_API_KEY");
  });

  it("unknown/custom providers get no ambient key passthrough (models.json is their path)", () => {
    const env = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "ollama/qwen2.5-coder" });
    expect(env).not.toHaveProperty("ZAI_API_KEY");
    expect(env).not.toHaveProperty("KIMI_API_KEY");
  });

  it("forwards proxy and CA baseline env vars when set, and omits them when unset", () => {
    const proxyCaEnv = Object.fromEntries(SEAT_PROXY_CA_ENV_VARS.map((name, i) => [name, `proxy-ca-${i}`]));
    const withVars = buildPiChildEnv({ ...source, ...proxyCaEnv }, { agentDir: "/a", sessionsDir: "/s" });
    const withoutVars = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s" });
    for (const name of SEAT_PROXY_CA_ENV_VARS) {
      expect(PI_ENV_BASELINE_VARS).toContain(name);
      expect(withVars[name]).toBe(proxyCaEnv[name]);
      expect(withoutVars).not.toHaveProperty(name);
    }
  });

  it("forwards valid declared seat env keys from OPENRIG_SEAT_ENV_KEYS without overriding isolation or leaking reserved vars", () => {
    const env = buildPiChildEnv({
      ...source,
      [SEAT_ENV_KEYS_VAR]: "CUSTOM_VAR,DECLARED_UNSET,PI_CODING_AGENT_DIR,PI_CODING_AGENT_SESSION_DIR,OPENRIG_ACTIVITY_HOOK_TOKEN,TMUX,TMUX_PANE,bad-key",
      CUSTOM_VAR: "seat-value",
      PI_CODING_AGENT_DIR: "/override/agent",
      PI_CODING_AGENT_SESSION_DIR: "/override/sessions",
      TMUX: "/some/socket",
      TMUX_PANE: "%1",
      UNDECLARED_VAR: "stay-out",
    }, { agentDir: "/seat/agent", sessionsDir: "/seat/sessions" });
    expect(env.CUSTOM_VAR).toBe("seat-value");
    expect(env.PI_CODING_AGENT_DIR).toBe("/seat/agent");
    expect(env.PI_CODING_AGENT_SESSION_DIR).toBe("/seat/sessions");
    for (const absent of ["DECLARED_UNSET", "UNDECLARED_VAR", "OPENRIG_ACTIVITY_HOOK_TOKEN", "TMUX", "TMUX_PANE", SEAT_ENV_KEYS_VAR]) {
      expect(env).not.toHaveProperty(absent);
    }
  });
});

// ── PiRuntimeAdapter ─────────────────────────────────────────────────────────

describe("PiRuntimeAdapter.launchHarness", () => {
  const binding = { tmuxSession: SESSION, cwd: "/work", model: "zai/glm-5.2" } as never;

  it("fresh launch: types the runner command, then captures the session file from the sidecar", async () => {
    const fs = memFs();
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      // The runner "starts" and writes its launch-stamped sidecar before the
      // adapter polls; Pi has written its first message.
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
      fs.files[SESSION_FILE] = "first message";
      expect(text).toContain("--no-approve"); // default trust posture, explicit
      expect(text).toContain("--model 'zai/glm-5.2'");
      return { ok: true as const };
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));

    const result = await adapter.launchHarness(binding, { name: SESSION });
    expect(result).toEqual({ ok: true, resumeToken: SESSION_FILE, resumeType: "pi_session_file", appliedLaunch: PI_FLOOR_EFFECT });
    // Seat isolation dirs were created.
    expect(fs.dirs.has(piSeatPaths(STATE_ROOT, SESSION).agentDir)).toBe(true);
    expect(fs.dirs.has(piSeatPaths(STATE_ROOT, SESSION).sessionsDir)).toBe(true);
  });

  it("reports a ready fresh seat without claiming the session file Pi hasn't written yet (#5224)", async () => {
    // Pi reports its session file at ready but writes it at the first user message: a refused or unsent first
    // prompt leaves no conversation to resume after a reboot.
    const fs = memFs();
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true as const };
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: SESSION });
    expect(result).toEqual({ ok: true, appliedLaunch: PI_FLOOR_EFFECT });
    expect(adapter.readSessionFile(SESSION)).toEqual({ ok: false, reason: "missing_sidecar" });
    fs.writeFile(SESSION_FILE, "first message");
    expect(adapter.readSessionFile(SESSION)).toEqual({ ok: true, sessionFile: SESSION_FILE });
  });

  it("passes the seat's effort as --thinking for Pi and OMP only when selected", async () => {
    const run = async (Adapter: typeof PiRuntimeAdapter, effort?: string) => {
      const fs = memFs();
      const sendShellCommand = vi.fn(async (_t: string, text: string) => {
        fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
        return { ok: true as const };
      });
      const adapter = new Adapter({ tmux: mockTmux({ sendShellCommand }), fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER, sleep: async () => {} });
      expect((await adapter.launchHarness({ ...(binding as object), effort } as never, { name: SESSION })).ok).toBe(true);
      return sendShellCommand.mock.calls[0]![1] as string;
    };
    expect(await run(PiRuntimeAdapter, "high")).toContain("--model 'zai/glm-5.2' --thinking 'high'");
    expect(await run(PiRuntimeAdapter)).not.toContain("--thinking");
    expect(await run(OmpRuntimeAdapter as never, "medium")).toContain("--thinking 'medium'");
    expect(await run(OmpRuntimeAdapter as never)).not.toContain("--thinking");
  });

  it("OPR.0.7.0.2: --usage-facts only while usage.pi_cost_facts is on, read at each launch; off by default", async () => {
    let enabled = false;
    const commands: string[] = [];
    for (const deps of [{}, { usageFactsEnabled: () => enabled }, { usageFactsEnabled: () => enabled }]) {
      const fs = memFs();
      const sendShellCommand = vi.fn(async (_t: string, text: string) => {
        fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
        commands.push(text);
        return { ok: true as const };
      });
      const adapter = new PiRuntimeAdapter({ tmux: mockTmux({ sendShellCommand }), fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER, sleep: async () => {}, ...deps });
      expect((await adapter.launchHarness(binding, { name: SESSION })).ok).toBe(true);
      enabled = commands.length >= 2; // switched on before the third launch, which reads it again
    }
    expect(commands.map((c) => c.includes("--usage-facts"))).toEqual([false, false, true]);
  });

  it("OPR.0.7.0.2 K4: --openrouter-charge only with usage facts on too, read at each launch; off by default", async () => {
    const settings = [{ facts: false, charge: true }, { facts: true, charge: false }, { facts: true, charge: true }];
    const commands: string[] = [];
    for (const deps of [{}, ...settings.map((x) => ({ usageFactsEnabled: () => x.facts, openRouterChargeEnabled: () => x.charge }))]) {
      const fs = memFs();
      const sendShellCommand = vi.fn(async (_t: string, text: string) => {
        fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
        commands.push(text);
        return { ok: true as const };
      });
      const adapter = new PiRuntimeAdapter({ tmux: mockTmux({ sendShellCommand }), fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER, sleep: async () => {}, ...deps });
      expect((await adapter.launchHarness(binding, { name: SESSION })).ok).toBe(true);
    }
    expect(commands.map((c) => c.includes("--openrouter-charge"))).toEqual([false, false, false, true]);
  });

  it("explicit approve posture is honored end-to-end", async () => {
    const fs = memFs();
    let cmd = "";
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      cmd = text;
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true as const };
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }), "approve");
    const result = await adapter.launchHarness(binding, { name: SESSION });
    expect(result.ok).toBe(true);
    expect(cmd).toContain("--approve");
    expect(cmd).not.toContain("--no-approve");
  });

  it("refuses resumeToken + forkSource together", async () => {
    const adapter = adapterWith(memFs(), mockTmux());
    const result = await adapter.launchHarness(binding, {
      name: SESSION, resumeToken: SESSION_FILE, forkSource: { kind: "native_id", value: "/x.jsonl" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/mutually exclusive/);
  });

  it("resume: validates the token shape, requires the file to exist, and returns the SAME token", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      expect(text).toContain(`--session '${SESSION_FILE}'`);
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true as const };
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: SESSION, resumeToken: SESSION_FILE });
    expect(result).toEqual({ ok: true, resumeToken: SESSION_FILE, resumeType: "pi_session_file", appliedLaunch: PI_FLOOR_EFFECT });
    expect(sendShellCommand).toHaveBeenCalledOnce();
  });

  it("resume with a malformed token fails validation BEFORE touching the pane", async () => {
    const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const adapter = adapterWith(memFs(), mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: SESSION, resumeToken: "relative/path.jsonl" });
    expect(result.ok).toBe(false);
    expect(sendShellCommand).not.toHaveBeenCalled();
  });

  it("resume with a missing session file returns retry_fresh (the awaiting-decision path)", async () => {
    const adapter = adapterWith(memFs(), mockTmux());
    const result = await adapter.launchHarness(binding, { name: SESSION, resumeToken: SESSION_FILE });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.recovery).toBe("retry_fresh");
  });

  it("fork: uses --fork and returns the NEW child session file, never the parent", async () => {
    const parent = "/somewhere/parent_0196.jsonl";
    const child = `${STATE_ROOT}/${SESSION}/sessions/child_0197.jsonl`;
    const fs = memFs();
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      expect(text).toContain(`--fork '${parent}'`);
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(child, launchIdFrom(text));
      // Pi writes a fork's child file with the parent's history before the session starts.
      fs.files[child] = "forked history";
      return { ok: true as const };
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, {
      name: SESSION, forkSource: { kind: "native_id", value: parent },
    });
    expect(result).toEqual({ ok: true, resumeToken: child, resumeType: "pi_session_file", appliedLaunch: PI_FLOOR_EFFECT });
  });

  it("fork FAILS if the runner reports the parent file as the session (post-fork token rule)", async () => {
    const parent = `${STATE_ROOT}/${SESSION}/sessions/parent_0196.jsonl`;
    const fs = memFs();
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(parent, launchIdFrom(text));
      return { ok: true as const };
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, {
      name: SESSION, forkSource: { kind: "native_id", value: parent },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/parent session file/);
  });

  it("fork refuses non-native_id ref kinds in v1", async () => {
    const adapter = adapterWith(memFs(), mockTmux());
    const result = await adapter.launchHarness(binding, {
      name: SESSION, forkSource: { kind: "artifact_path", value: "/x" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/native_id/);
  });

  it("types nothing when the pending record can't replace an earlier unused final (#5224)", async () => {
    const statePath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;
    const before = JSON.stringify({ ready: false, launchId: "old", updatedAt: "t",
      final: { launchId: "old", generation: "g", origin: "fresh", outcome: "unused", signal: "SIGTERM", runnerPid: 1, at: "t" } });
    const fsOps = memFs({ [statePath]: before });
    fsOps.writeFile = () => { throw new Error("EROFS"); };
    const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const result = await adapterWith(fsOps, mockTmux({ sendShellCommand, sendText }))
      .launchHarness({ tmuxSession: SESSION, cwd: "/work" } as never, { name: SESSION })
      .catch((error: Error) => ({ ok: false as const, error: error.message }));
    expect(result).toMatchObject({ ok: false });
    expect(sendShellCommand).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it("reports attention_required with pane evidence when the runner exits before ready", async () => {
    const fs = memFs();
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = JSON.stringify({
        ready: false, launchId: launchIdFrom(text), updatedAt: "t", exited: { code: 1, at: "t" },
      });
      return { ok: true as const };
    });
    const capturePaneContent = vi.fn(async () => "[pi-runner] ERROR pi exited: bad provider config");
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand, capturePaneContent }));
    const result = await adapter.launchHarness(binding, { name: SESSION });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.evidence).toContain("bad provider config");
    }
  });

  // The exit evidence is masked as every launch error's pane text is: a key whose BEGIN line scrolled above the capture,
  // written with escaped line breaks (a JSON log line), doesn't reach the result. Built at run time: no key literal in source.
  it("masks a truncated private key, with escaped line breaks, in the runner's exit evidence", async () => {
    const fs = memFs();
    const chunk = (i: number) => `MIIEv${String.fromCharCode(65 + i)}${"Q".repeat(58)}`;
    const end = ["-----END", "PRIVATE", "KEY-----"].join(" ");
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = JSON.stringify({
        ready: false, launchId: launchIdFrom(text), updatedAt: "t", exited: { code: 1, at: "t" },
      });
      return { ok: true as const };
    });
    const capturePaneContent = vi.fn(async () => `[pi-runner] ERROR {"out":"${chunk(0)}\\n${chunk(1)}\\n${end}\\n"}`);
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand, capturePaneContent }));
    const result = await adapter.launchHarness(binding, { name: SESSION });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.evidence).toContain("[REDACTED]");
      for (const i of [0, 1]) expect(result.evidence).not.toContain(chunk(i).slice(0, 20));
    }
  });

  it("#5222: a runner that never reports ready says what the pane printed, not only that it timed out", async () => {
    // The launch is typed, but the pane's shell can't find `node`: the runner never starts, so it writes nothing for this
    // launch and only the adapter's own pending record is there.
    const fs = memFs();
    const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const capturePaneContent = vi.fn(async () => "$ /bin/sh '/tmp/launch'\nenv: 'node': No such file or directory\n$ \n");
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand, capturePaneContent }));
    const result = await adapter.launchHarness({ tmuxSession: SESSION, tmuxPane: "%4", cwd: "/work" } as never, { name: SESSION });
    expect(sendShellCommand).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: false, recovery: "attention_required",
      error: "pi launch: timed out waiting for the runner to report ready. "
        + `The pane's last lines: "$ /bin/sh '/tmp/launch'" / "env: 'node': No such file or directory" / "$".` });
    // The pane the launch was typed into, with lines the pane wrapped joined.
    expect(capturePaneContent).toHaveBeenCalledWith("%4", 40, { joinWrappedLines: true });
  });

  it("#5222: a credential the pane printed is masked in that error, and the failure still shows", async () => {
    // Built at run time, so no credential-shaped literal sits in the source.
    const token = ["ghp", "A".repeat(36)].join("_");
    const fs = memFs();
    const capturePaneContent = vi.fn(async () => `export GITHUB_TOKEN=${token}\nenv: 'node': No such file or directory\n$ \n`);
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand: vi.fn(async () => ({ ok: true as const })), capturePaneContent }));
    const result = await adapter.launchHarness({ tmuxSession: SESSION, tmuxPane: "%4", cwd: "/work" } as never, { name: SESSION });
    expect(result).toEqual({ ok: false, recovery: "attention_required",
      error: "pi launch: timed out waiting for the runner to report ready. "
        + `The pane's last lines: "export GITHUB_TOKEN=[REDACTED]" / "env: 'node': No such file or directory" / "$".` });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("#5222: a credential the pane wrapped at its edge is masked whole, with no piece of it in the error", async () => {
    const token = ["ghp", "B".repeat(36)].join("_");
    const line = `export GITHUB_TOKEN=${token}`;
    // As tmux captures a line wider than a 30-column pane: one row per 30 columns, or the whole line with -J.
    const rows = line.match(/.{1,30}/g)!;
    const capturePaneContent = vi.fn(async (_target: string, _lines?: number, opts?: { joinWrappedLines?: boolean }) =>
      `${opts?.joinWrappedLines ? line : rows.join("\n")}\nenv: 'node': No such file or directory\n$ \n`);
    const adapter = adapterWith(memFs(), mockTmux({ sendShellCommand: vi.fn(async () => ({ ok: true as const })), capturePaneContent }));
    const result = await adapter.launchHarness({ tmuxSession: SESSION, tmuxPane: "%4", cwd: "/work" } as never, { name: SESSION });
    expect(result).toEqual({ ok: false, recovery: "attention_required",
      error: "pi launch: timed out waiting for the runner to report ready. "
        + `The pane's last lines: "export GITHUB_TOKEN=[REDACTED]" / "env: 'node': No such file or directory" / "$".` });
    for (const piece of ["ghp_", "B".repeat(16)]) expect(JSON.stringify(result)).not.toContain(piece);
  });
});

describe("PiRuntimeAdapter.checkReady / readSessionFile", () => {
  const binding = { tmuxSession: SESSION, cwd: "/work" } as never;

  it("ready when the sidecar says ready", async () => {
    const fs = memFs({ [piSeatPaths(STATE_ROOT, SESSION).runnerStatePath]: readyState() });
    const adapter = adapterWith(fs, mockTmux());
    expect(await adapter.checkReady(binding)).toEqual({ ready: true });
  });

  it("ready via the runner's own pane marker when the sidecar is absent", async () => {
    const capturePaneContent = vi.fn(async () => `banner\n${PI_RUNNER_READY_MARKER} session=x\n`);
    const adapter = adapterWith(memFs(), mockTmux({ capturePaneContent }));
    expect((await adapter.checkReady(binding)).ready).toBe(true);
  });

  it("not ready + runner_exited when the sidecar records an exit", async () => {
    const fs = memFs({
      [piSeatPaths(STATE_ROOT, SESSION).runnerStatePath]: JSON.stringify({ ready: false, updatedAt: "t", exited: { code: 2, at: "t" } }),
    });
    const adapter = adapterWith(fs, mockTmux());
    const result = await adapter.checkReady(binding);
    expect(result.ready).toBe(false);
    expect(result.code).toBe("runner_exited");
  });

  it("exposes the sidecar as the resume-token capture store (piRunnerStateStore shape)", () => {
    const fs = memFs({ [piSeatPaths(STATE_ROOT, SESSION).runnerStatePath]: readyState(), [SESSION_FILE]: "history" });
    const adapter = adapterWith(fs, mockTmux());
    expect(adapter.readSessionFile(SESSION)).toEqual({ ok: true, sessionFile: SESSION_FILE });
    expect(adapter.readSessionFile("missing@rig")).toEqual({ ok: false, reason: "missing_sidecar" });
  });

  it("reports parse_error for a corrupt sidecar", () => {
    const fs = memFs({ [piSeatPaths(STATE_ROOT, SESSION).runnerStatePath]: "corrupt{" });
    const adapter = adapterWith(fs, mockTmux());
    expect(adapter.readSessionFile(SESSION)).toEqual({ ok: false, reason: "parse_error" });
  });
});

// ── PiResumeAdapter ──────────────────────────────────────────────────────────

describe("PiResumeAdapter", () => {
  function resumeAdapter(fs: ReturnType<typeof memFs>, tmux: TmuxAdapter) {
    return new PiResumeAdapter(tmux, fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, {
      pollMs: 1, maxWaitMs: 5, sleep: async () => {},
    });
  }

  it("canResume: pi_session_file + token only", () => {
    const a = resumeAdapter(memFs(), mockTmux());
    expect(a.canResume("pi_session_file", SESSION_FILE)).toBe(true);
    expect(a.canResume("pi_session_file", null)).toBe(false);
    expect(a.canResume("codex_id", SESSION_FILE)).toBe(false);
  });

  it("missing session file -> retry_fresh (maps to awaiting-decision, never silent fresh)", async () => {
    const a = resumeAdapter(memFs(), mockTmux());
    const result = await a.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("retry_fresh");
  });

  it("resumes: types the runner --session command and confirms via the sidecar", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      expect(text).toContain(`--session '${SESSION_FILE}'`);
      expect(text).not.toContain("--resume");
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true as const };
    });
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand }));
    const result = await a.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result).toEqual({ ok: true, appliedLaunch: PI_FLOOR_EFFECT });
  });

  it("resume passes effort as --thinking for Pi and OMP only when selected", async () => {
    const run = async (make: (fs: ReturnType<typeof memFs>, tmux: TmuxAdapter) => PiResumeAdapter, type: string, effort?: string | null) => {
      const fs = memFs({ [SESSION_FILE]: "jsonl" });
      const sendShellCommand = vi.fn(async (_t: string, text: string) => {
        fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
        return { ok: true as const };
      });
      const result = await make(fs, mockTmux({ sendShellCommand })).resume(SESSION, type, SESSION_FILE, "/work", "zai/glm", undefined, effort);
      expect(result.ok).toBe(true);
      return sendShellCommand.mock.calls[0]![1] as string;
    };
    const omp = (fs: ReturnType<typeof memFs>, tmux: TmuxAdapter) =>
      new OmpResumeAdapter(tmux, fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, { pollMs: 1, maxWaitMs: 5, sleep: async () => {} });
    expect(await run(resumeAdapter, "pi_session_file", "high")).toContain("--model 'zai/glm' --thinking 'high' --session");
    expect(await run(resumeAdapter, "pi_session_file")).not.toContain("--thinking");
    expect(await run(resumeAdapter, "pi_session_file", null)).not.toContain("--thinking");
    expect(await run(omp, "omp_session_file", "medium")).toContain("--thinking 'medium' --session");
    expect(await run(omp, "omp_session_file")).not.toContain("--thinking");
  });

  it("fails honestly when the runner reports a DIFFERENT session file than requested", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState("/other/file.jsonl", launchIdFrom(text));
      return { ok: true as const };
    });
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand }));
    const result = await a.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/does not report the requested session file/);
  });

  it("surfaces a staged launch failure without sending another submit", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const sendShellCommand = vi.fn(async (): Promise<TmuxResult> =>
      ({ ok: false, code: "send_failed", message: "enter failed" }));
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand, sendKeys }));
    const result = await a.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result).toMatchObject({ ok: false, message: "enter failed" });
    expect(sendKeys).not.toHaveBeenCalled();
  });
});

// ── stale-artifact scoping (guard fold, code-review qitem-20260707011908) ────
// Durable runner-state.json and pane READY/EXIT scrollback survive stop/crash;
// launch/resume/readiness must never consume a PRIOR instance's artifacts.

describe("launch-attempt scoping — stale artifacts never count", () => {
  const binding = { tmuxSession: SESSION, cwd: "/work" } as never;
  const OLD_FILE = `${STATE_ROOT}/${SESSION}/sessions/OLD_0100.jsonl`;
  const NEW_FILE = `${STATE_ROOT}/${SESSION}/sessions/NEW_0200.jsonl`;
  const statePath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;

  it("fresh launch ignores a PRE-EXISTING ready sidecar and returns the NEW launch's token", async () => {
    const fs = memFs({ [statePath]: readyState(OLD_FILE, "stale-launch") });
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      // Pre-launch reset must already have replaced the stale record with a
      // pending one stamped for THIS attempt.
      const pending = JSON.parse(fs.files[statePath]!);
      expect(pending).toMatchObject({ ready: false, launchId: launchIdFrom(text) });
      // Then the "runner" reports ready for THIS attempt with the NEW file, which Pi has written.
      fs.files[statePath] = readyState(NEW_FILE, launchIdFrom(text));
      fs.files[NEW_FILE] = "first message";
      return { ok: true as const };
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: SESSION });
    expect(result).toEqual({ ok: true, resumeToken: NEW_FILE, resumeType: "pi_session_file", appliedLaunch: PI_FLOOR_EFFECT });
  });

  it("fresh launch ignores a PRE-EXISTING exited sidecar (no instant attention_required)", async () => {
    const fs = memFs({
      [statePath]: JSON.stringify({ ready: false, launchId: "stale-launch", updatedAt: "t", exited: { code: 1, at: "t" } }),
    });
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      fs.files[statePath] = readyState(NEW_FILE, launchIdFrom(text));
      return { ok: true as const };
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: SESSION });
    expect(result.ok).toBe(true);
  });

  it("a ready sidecar WITHOUT this attempt's launchId never completes the launch", async () => {
    // The "runner" writes a ready record stamped with a DIFFERENT launch id
    // (e.g. a racing older instance) — the poll must time out, not accept it.
    const fs = memFs();
    const sendShellCommand = vi.fn(async () => {
      fs.files[statePath] = readyState(OLD_FILE, "some-other-launch");
      return { ok: true as const };
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: SESSION });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/timed out/);
  });

  it("checkReady: stale ready sidecar + pane back at a shell -> runner_exited, never ready", async () => {
    const fs = memFs({ [statePath]: readyState(SESSION_FILE, "stale-launch") });
    const adapter = adapterWith(fs, mockTmux({ getPaneCommand: vi.fn(async () => "zsh") }));
    const result = await adapter.checkReady(binding);
    expect(result.ready).toBe(false);
    expect(result.code).toBe("runner_exited");
  });

  it("checkReady: stale READY scrollback + pane at a shell -> runner_exited, never ready", async () => {
    const adapter = adapterWith(memFs(), mockTmux({
      getPaneCommand: vi.fn(async () => "zsh"),
      capturePaneContent: vi.fn(async () => `old output\n${PI_RUNNER_READY_MARKER} session=${SESSION_FILE}\n$ `),
    }));
    const result = await adapter.checkReady(binding);
    expect(result.ready).toBe(false);
    expect(result.code).toBe("runner_exited");
  });
});

describe("PiResumeAdapter — stale-artifact scoping", () => {
  const statePath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;

  function resumeAdapter(fs: ReturnType<typeof memFs>, tmux: TmuxAdapter) {
    return new PiResumeAdapter(tmux, fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, {
      pollMs: 1, maxWaitMs: 5, sleep: async () => {},
    });
  }

  it("a PRE-EXISTING ready sidecar (even naming the requested file) never false-greens resume", async () => {
    // Stale record from the seat's PREVIOUS run of the SAME session file.
    const fs = memFs({ [SESSION_FILE]: "jsonl", [statePath]: readyState(SESSION_FILE, "stale-launch") });
    const sendShellCommand = vi.fn(async () => ({ ok: true as const })); // new runner never reports
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand }));
    const result = await a.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/timed out/);
    // And the stale record was overwritten with a pending one before typing.
    expect(sendShellCommand).toHaveBeenCalledOnce();
  });

  it("a stale READY pane marker (same file) is never consulted", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const capturePaneContent = vi.fn(async () => `${PI_RUNNER_READY_MARKER} session=${SESSION_FILE}`);
    const a = resumeAdapter(fs, mockTmux({ capturePaneContent }));
    const result = await a.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(false);
  });

  it("resumes only when THIS attempt's sidecar is ready AND names the requested file", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      fs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true as const };
    });
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand }));
    const result = await a.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result).toEqual({ ok: true, appliedLaunch: PI_FLOOR_EFFECT });
  });

  it("this attempt's sidecar ready WITHOUT a sessionFile is not proof (no optional match)", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      fs.files[statePath] = JSON.stringify({ ready: true, launchId: launchIdFrom(text), updatedAt: "t" });
      return { ok: true as const };
    });
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand }));
    const result = await a.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/does not report the requested session file/);
  });
});

// ── FR-5 durable cursor survives the launch-scoped reset (guard re-verdict,
// qitem-20260707013815) ──────────────────────────────────────────────────────

describe("durable catch-up cursor survives launch-attempt resets", () => {
  const statePath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;
  const priorWithCursor = JSON.stringify({
    ready: true, launchId: "stale-launch", sessionFile: SESSION_FILE,
    lastEntryId: "entry-42", updatedAt: "t",
  });

  it("buildPendingRunnerState carries ONLY the cursor forward (everything else reset)", () => {
    const prior = parsePiRunnerState(priorWithCursor)!;
    const pending = buildPendingRunnerState("launch-2", "t2", prior);
    expect(pending).toEqual({ ready: false, launchId: "launch-2", lastEntryId: "entry-42", updatedAt: "t2" });
    expect(buildPendingRunnerState("launch-2", "t2", null).lastEntryId).toBeUndefined();
  });

  it("adapter resume pre-write preserves lastEntryId through the pending reset", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl", [statePath]: priorWithCursor });
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      const pending = JSON.parse(fs.files[statePath]!);
      expect(pending).toMatchObject({ ready: false, launchId: launchIdFrom(text), lastEntryId: "entry-42" });
      fs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true as const };
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(
      { tmuxSession: SESSION, cwd: "/work" } as never,
      { name: SESSION, resumeToken: SESSION_FILE },
    );
    expect(result.ok).toBe(true);
    expect(sendShellCommand).toHaveBeenCalledOnce();
  });

  it("PiResumeAdapter pre-write preserves lastEntryId through the pending reset", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl", [statePath]: priorWithCursor });
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      const pending = JSON.parse(fs.files[statePath]!);
      expect(pending).toMatchObject({ ready: false, launchId: launchIdFrom(text), lastEntryId: "entry-42" });
      fs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true as const };
    });
    const a = new PiResumeAdapter(mockTmux({ sendShellCommand }), fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, {
      pollMs: 1, maxWaitMs: 5, sleep: async () => {},
    });
    const result = await a.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result).toEqual({ ok: true, appliedLaunch: PI_FLOOR_EFFECT });
    expect(sendShellCommand).toHaveBeenCalledOnce();
  });

  // OPR.0.4.8.2: Pi RESTORE resource-trust posture (RESOURCE TRUST, NOT a permission policy). Direct
  // PiResumeAdapter call-site pin so pi-resume.ts cannot regress while the pure piTrust helper stays
  // green. OFF keeps the configured/no-approve trust; YOLO ON forces --approve.
  it("PiResumeAdapter restore trust: OFF -> --no-approve; ON (YOLO) -> --approve", async () => {
    async function resumeCmd(): Promise<string> {
      const fs = memFs({ [SESSION_FILE]: "jsonl" });
      let cmd = "";
      const sendShellCommand = vi.fn(async (_t: string, text: string) => {
        cmd = text;
        fs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
        return { ok: true as const };
      });
      const a = new PiResumeAdapter(mockTmux({ sendShellCommand }), fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, {
        pollMs: 1, maxWaitMs: 5, sleep: async () => {},
      });
      await a.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
      return cmd;
    }
    try {
      delete process.env.OPENRIG_YOLO;
      const off = await resumeCmd();
      expect(off).toContain("--no-approve");
      expect(off).not.toContain("--approve"); // "--no-approve" does not contain the "--approve" token

      process.env.OPENRIG_YOLO = "1";
      const on = await resumeCmd();
      expect(on).toContain("--approve");
      expect(on).not.toContain("--no-approve");
    } finally {
      delete process.env.OPENRIG_YOLO;
    }
  });
});

// #875 direction 2: Pi loads its agent folder's AGENTS.md before the repository's (Quality's native run on Pi 1.0.1), so a
// Pi seat's managed guidance goes there and the person's tracked repository AGENTS.md is never written.
describe("a Pi seat's managed guidance goes to its own agent folder (#875)", () => {
  const AGENT_FILE = nodePath.join(piSeatPaths(STATE_ROOT, SESSION).agentDir, "AGENTS.md");
  const seat = { tmuxSession: SESSION, cwd: "/work" } as never;

  it("chooses the seat's agent-folder AGENTS.md, and nothing without a session", () => {
    const adapter = adapterWith(memFs(), mockTmux());
    expect(adapter.guidanceFileFor(seat)).toEqual({ file: AGENT_FILE });
    expect(adapter.guidanceFileFor({ tmuxSession: null, cwd: "/work" } as never)).toEqual({ file: null });
  });

  it.each([
    ["the agent AGENTS.md is a symlink", AGENT_FILE, { link: true, nlink: 1 }],
    ["the agent AGENTS.md is a hard link", AGENT_FILE, { link: false, nlink: 2 }],
    ["the agent folder is a symlink", piSeatPaths(STATE_ROOT, SESSION).agentDir, { link: true, nlink: 1 }],
  ])("keeps the repository file when %s, which other sessions could read, and says so", (_case, linked, info) => {
    const fs = { ...memFs(), linkInfo: (p: string) => (p === linked ? info : null) };
    const chosen = adapterWith(fs, mockTmux()).guidanceFileFor(seat);
    expect(chosen.file).toBeNull();
    expect(chosen.note).toMatch(/repository AGENTS\.md/);
  });

  it("merges startup guidance and projected guidance into the chosen file, creating its folder, and never the repository AGENTS.md", async () => {
    const fs = memFs({ "/spec/SOP.md": "How work flows here.", "/spec/culture.md": "Team culture." });
    const adapter = adapterWith(fs, mockTmux());
    const binding = { tmuxSession: SESSION, cwd: "/work", guidanceFile: AGENT_FILE } as never;
    const delivered = await adapter.deliverStartup([{ path: "SOP.md", absolutePath: "/spec/SOP.md", ownerRoot: "/spec",
      deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }], binding);
    expect(delivered.failed).toEqual([]);
    const projected = await adapter.project({ runtime: "pi", cwd: "/work", entries: [{ effectiveId: "culture", category: "guidance",
      mergeStrategy: "managed_block", absolutePath: "/spec/culture.md", classification: "safe_projection" }],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] } as never, binding);
    expect(projected.failed).toEqual([]);
    expect(fs.files[AGENT_FILE]).toContain("How work flows here.");
    expect(fs.files[AGENT_FILE]).toContain("Team culture.");
    expect(fs.dirs.has(nodePath.dirname(AGENT_FILE))).toBe(true);
    expect("/work/AGENTS.md" in fs.files).toBe(false);
  });

  it("a binding with no chosen file (a restore from an older snapshot) still merges into the repository AGENTS.md", async () => {
    const fs = memFs({ "/spec/SOP.md": "How work flows here." });
    await adapterWith(fs, mockTmux()).deliverStartup([{ path: "SOP.md", absolutePath: "/spec/SOP.md", ownerRoot: "/spec",
      deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }], { tmuxSession: SESSION, cwd: "/work", guidanceFile: null } as never);
    expect(fs.files["/work/AGENTS.md"]).toContain("How work flows here.");
    expect(AGENT_FILE in fs.files).toBe(false);
  });

  // #5030: OMP RPC loads PI_CODING_AGENT_DIR/AGENTS.md beside the repository's, so it takes Pi's resolution unchanged.
  const ompWith = (fs: PiAdapterFsOps) =>
    new OmpRuntimeAdapter({ tmux: mockTmux(), fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER });

  it("an OMP seat takes Pi's resolution: its agent-folder AGENTS.md, and nothing without a session", () => {
    const omp = ompWith(memFs());
    expect(omp.guidanceFileFor(seat)).toEqual({ file: AGENT_FILE });
    expect(omp.guidanceFileFor({ tmuxSession: null, cwd: "/work" } as never)).toEqual({ file: null });
  });

  it.each([
    ["the agent AGENTS.md is a symlink", AGENT_FILE],
    ["the agent folder is a symlink", piSeatPaths(STATE_ROOT, SESSION).agentDir],
  ])("an OMP seat keeps the repository file when %s, and says so", (_case, linked) => {
    const chosen = ompWith({ ...memFs(), linkInfo: (p: string) => (p === linked ? { link: true, nlink: 1 } : null) }).guidanceFileFor(seat);
    expect(chosen.file).toBeNull();
    expect(chosen.note).toMatch(/^omp: .* repository AGENTS\.md/);
  });
});

// #2432 X-F2: a restore's recorded agent file that became a link after its launch gets nothing written through it.
describe("a Pi seat's recorded guidance file that has since become a link (#2432)", () => {
  const AGENT_FILE = nodePath.join(piSeatPaths(STATE_ROOT, SESSION).agentDir, "AGENTS.md");
  it("writes no guidance through it or into the repository AGENTS.md, and says why", async () => {
    const fs = { ...memFs({ "/spec/SOP.md": "How work flows here." }), linkInfo: (p: string) => (p === AGENT_FILE ? { link: true, nlink: 1 } : null) };
    const result = await adapterWith(fs, mockTmux()).deliverStartup([{ path: "SOP.md", absolutePath: "/spec/SOP.md", ownerRoot: "/spec",
      deliveryHint: "guidance_merge", required: true, appliesOn: ["restore"] }], { tmuxSession: SESSION, cwd: "/work", guidanceFile: AGENT_FILE } as never);
    expect(AGENT_FILE in fs.files).toBe(false);
    expect("/work/AGENTS.md" in fs.files).toBe(false);
    expect(result.warnings?.join("\n")).toMatch(/now a link/);
  });
});

describe("PiRuntimeAdapter and PiResumeAdapter launch_wrapper", () => {
  const statePath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;

  it.each(["fresh", "resume", "fork"] as const)("PiRuntimeAdapter %s resolves launchWrapper on seatLaunchEnvironment, passes --launch-wrapper-arg tokens to runner, and omits launchWrapper from shell command()", async mode => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const commandCalls: Array<{ session: string; cmd: string; target: unknown }> = [];
    const resolveLaunchWrapper = vi.fn((w: readonly string[]) => [`/resolved/bin/${w[0]}`, ...w.slice(1)]);
    const seatLaunchEnvironment = {
      accountHome: () => undefined,
      resolveLaunchWrapper,
      command: vi.fn(async (session: string, cmd: string, target: unknown) => {
        commandCalls.push({ session, cmd, target });
        return `/usr/bin/env 'OPENRIG_RUNTIME=pi' ${cmd}`;
      }),
    } as never;
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      const childFile = mode === "fork" ? `${STATE_ROOT}/${SESSION}/sessions/forked_child.jsonl` : SESSION_FILE;
      fs.files[statePath] = readyState(childFile, launchIdFrom(text));
      return { ok: true as const };
    });
    const adapter = new PiRuntimeAdapter({
      tmux: mockTmux({ sendShellCommand }),
      seatLaunchEnvironment,
      fsOps: fs,
      stateRoot: STATE_ROOT,
      runnerEntryPath: RUNNER,
      sleep: async () => {},
    });
    const wrapper = ["my-wrapper", "arg 1", "--leading", "", "--"];
    const result = await adapter.launchHarness(
      { tmuxSession: SESSION, nodeId: "node-pi", launchGeneration: "gen-1", cwd: "/work", model: "zai/glm-5.2", launchWrapper: wrapper } as never,
      {
        name: SESSION,
        ...(mode === "resume" ? { resumeToken: SESSION_FILE } : {}),
        ...(mode === "fork" ? { forkSource: { kind: "native_id", value: SESSION_FILE } } : {}),
      },
    );
    expect(result.ok).toBe(true);
    expect(resolveLaunchWrapper).toHaveBeenCalledWith(wrapper);
    expect(commandCalls).toHaveLength(1);
    expect(commandCalls[0]!.target).toEqual({
      nodeId: "node-pi",
      generation: "gen-1",
      runtime: "pi",
    });
    expect(sendShellCommand.mock.calls[0]![1]).toContain(
      `${shellWord(piRunnerInterpreter())} '/daemon-dist/adapters/pi-runner.js'`,
    );
    expect(sendShellCommand.mock.calls[0]![1]).toContain(
      "--launch-wrapper-arg '/resolved/bin/my-wrapper' --launch-wrapper-arg 'arg 1' --launch-wrapper-arg '--leading' --launch-wrapper-arg '' --launch-wrapper-arg '--'",
    );
  });

  it("PiRuntimeAdapter refuses selected launchWrapper when seatLaunchEnvironment is absent, runtime is omp, or resolveLaunchWrapper fails (before writing pending sidecar)", async () => {
    const fs = memFs();
    const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const piWithoutEnv = new PiRuntimeAdapter({
      tmux: mockTmux({ sendShellCommand }),
      fsOps: fs,
      stateRoot: STATE_ROOT,
      runnerEntryPath: RUNNER,
      sleep: async () => {},
    });
    const res1 = await piWithoutEnv.launchHarness(
      { tmuxSession: SESSION, cwd: "/work", launchWrapper: ["my-wrapper", "--"] } as never,
      { name: SESSION },
    );
    expect(res1).toEqual({ ok: false, error: "launch_wrapper support unavailable; no agent started." });
    expect(sendShellCommand).not.toHaveBeenCalled();
    expect(statePath in fs.files).toBe(false);

    const ompWithEnv = new OmpRuntimeAdapter({
      tmux: mockTmux({ sendShellCommand }),
      seatLaunchEnvironment: {
        resolveLaunchWrapper: vi.fn((w: readonly string[]) => [...w]),
        command: vi.fn(async (_s: string, cmd: string) => cmd),
      } as never,
      fsOps: fs,
      stateRoot: STATE_ROOT,
      runnerEntryPath: RUNNER,
      sleep: async () => {},
    });
    const res2 = await ompWithEnv.launchHarness(
      { tmuxSession: SESSION, cwd: "/work", launchWrapper: ["my-wrapper", "--"] } as never,
      { name: SESSION },
    );
    expect(res2).toEqual({ ok: false, error: "launch_wrapper support unavailable; no agent started." });
    expect(sendShellCommand).not.toHaveBeenCalled();
    expect(statePath in fs.files).toBe(false);

    const failingCommand = vi.fn(async (_s: string, cmd: string) => cmd);
    const piWithFailingResolve = new PiRuntimeAdapter({
      tmux: mockTmux({ sendShellCommand }),
      seatLaunchEnvironment: {
        resolveLaunchWrapper: vi.fn(() => { throw new Error("PATH=/secret/token missing wrapper"); }),
        command: failingCommand,
      } as never,
      fsOps: fs,
      stateRoot: STATE_ROOT,
      runnerEntryPath: RUNNER,
      sleep: async () => {},
    });
    const res3 = await piWithFailingResolve.launchHarness(
      { tmuxSession: SESSION, cwd: "/work", launchWrapper: ["missing-wrapper", "--"] } as never,
      { name: SESSION },
    );
    expect(res3).toEqual({ ok: false, error: "launch_wrapper unavailable; no agent started." });
    expect(JSON.stringify(res3)).not.toContain("/secret/token");
    expect(failingCommand).not.toHaveBeenCalled();
    expect(sendShellCommand).not.toHaveBeenCalled();
    expect(statePath in fs.files).toBe(false);
  });

  it("PiRuntimeAdapter retains launch_path_too_long bare runner retry when wrapped because the raw runner command carries the exact same --launch-wrapper-arg flags", async () => {
    const seatLaunchEnvironment = {
      accountHome: () => undefined,
      resolveLaunchWrapper: vi.fn((w: readonly string[]) => [`/abs/bin/${w[0]}`, ...w.slice(1)]),
      command: vi.fn(async (_s: string, cmd: string) => `/usr/bin/env 'OPENRIG_RUNTIME=pi' ${cmd}`),
    } as never;

    const fs = memFs();
    let wrappedCalls = 0;
    const wrappedSend = vi.fn(async (_t: string, text: string): Promise<TmuxResult> => {
      if (++wrappedCalls === 1) return { ok: false, code: "launch_path_too_long", message: "staged script path too long" };
      fs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true };
    });
    const wrappedAdapter = new PiRuntimeAdapter({
      tmux: mockTmux({ sendShellCommand: wrappedSend }),
      seatLaunchEnvironment,
      fsOps: fs,
      stateRoot: STATE_ROOT,
      runnerEntryPath: RUNNER,
      sleep: async () => {},
    });
    const wrappedRes = await wrappedAdapter.launchHarness(
      { tmuxSession: SESSION, cwd: "/work", launchWrapper: ["wrapper", "--flag", "--"] } as never,
      { name: SESSION },
    );
    expect(wrappedRes.ok).toBe(true);
    expect(wrappedSend).toHaveBeenCalledTimes(2);
    const expectedFlags = "--launch-wrapper-arg '/abs/bin/wrapper' --launch-wrapper-arg '--flag' --launch-wrapper-arg '--'";
    expect(wrappedSend.mock.calls[0]![1]).toContain(expectedFlags);
    expect(wrappedSend.mock.calls[1]![1].startsWith(`${shellWord(piRunnerInterpreter())} '`)).toBe(true);
    expect(wrappedSend.mock.calls[1]![1]).toContain(expectedFlags);

    // Unwrapped (including empty array []): still retries bare cmd on launch_path_too_long without wrapper flags
    const unwrappedFs = memFs();
    let calls = 0;
    const unwrappedSend = vi.fn(async (_t: string, text: string): Promise<TmuxResult> => {
      if (++calls === 1) return { ok: false, code: "launch_path_too_long", message: "staged script path too long" };
      unwrappedFs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true };
    });
    const unwrappedAdapter = new PiRuntimeAdapter({
      tmux: mockTmux({ sendShellCommand: unwrappedSend }),
      seatLaunchEnvironment,
      fsOps: unwrappedFs,
      stateRoot: STATE_ROOT,
      runnerEntryPath: RUNNER,
      sleep: async () => {},
    });
    const unwrappedRes = await unwrappedAdapter.launchHarness(
      { tmuxSession: SESSION, cwd: "/work", launchWrapper: [] } as never,
      { name: SESSION },
    );
    expect(unwrappedRes.ok).toBe(true);
    expect(unwrappedSend).toHaveBeenCalledTimes(2);
    expect(unwrappedSend.mock.calls[1]![1].startsWith(`${shellWord(piRunnerInterpreter())} '`)).toBe(true);
    expect(unwrappedSend.mock.calls[1]![1]).not.toContain("--launch-wrapper-arg");
  });

  it("PiResumeAdapter resolves launchWrapper before pending sidecar write, passes --launch-wrapper-arg tokens to runner without passing launchWrapper to command(), and retains launch_path_too_long retry with identical flags", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const commandCalls: Array<{ session: string; cmd: string; target: unknown }> = [];
    const resolveLaunchWrapper = vi.fn((w: readonly string[]) => [`/abs/bin/${w[0]}`, ...w.slice(1)]);
    const seatLaunchEnvironment = {
      accountHome: () => undefined,
      resolveLaunchWrapper,
      command: vi.fn(async (session: string, cmd: string, target: unknown) => {
        commandCalls.push({ session, cmd, target });
        return `/usr/bin/env ${cmd}`;
      }),
    } as never;
    const sendShellCommand = vi.fn(async (_t: string, text: string) => {
      fs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true as const };
    });
    const resumeAdapter = new PiResumeAdapter(
      mockTmux({ sendShellCommand }),
      fs,
      { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER },
      { seatLaunchEnvironment, pollMs: 1, maxWaitMs: 5, sleep: async () => {} },
    );

    const wrapper = ["my-wrapper", "--opt", "--"];
    const okRes = await resumeAdapter.resume(SESSION, "pi_session_file", SESSION_FILE, "/work", "zai/glm-5.2", "full_bypass", "high", wrapper);
    expect(okRes.ok).toBe(true);
    expect(resolveLaunchWrapper).toHaveBeenCalledWith(wrapper);
    expect(commandCalls).toEqual([{
      session: SESSION,
      cmd: expect.stringContaining("--approve --model 'zai/glm-5.2' --thinking 'high' --session"),
      target: { runtime: "pi", nodeId: "node-pi", accountHome: undefined },
    }]);
    const expectedFlags = "--launch-wrapper-arg '/abs/bin/my-wrapper' --launch-wrapper-arg '--opt' --launch-wrapper-arg '--'";
    expect(sendShellCommand.mock.calls[0]![1]).toContain(`${shellWord(piRunnerInterpreter())} '/daemon-dist/adapters/pi-runner.js'`);
    expect(sendShellCommand.mock.calls[0]![1]).toContain(expectedFlags);

    // Without seatLaunchEnvironment -> refused before sendShellCommand or sidecar write
    const noEnvFs = memFs({ [SESSION_FILE]: "jsonl" });
    const noEnvSend = vi.fn(async () => ({ ok: true as const }));
    const noEnvAdapter = new PiResumeAdapter(
      mockTmux({ sendShellCommand: noEnvSend }),
      noEnvFs,
      { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER },
      { pollMs: 1, maxWaitMs: 5, sleep: async () => {} },
    );
    const noEnvRes = await noEnvAdapter.resume(SESSION, "pi_session_file", SESSION_FILE, "/work", undefined, undefined, undefined, wrapper);
    expect(noEnvRes).toEqual({ ok: false, code: "resume_failed", message: "launch_wrapper support unavailable; no agent started." });
    expect(noEnvSend).not.toHaveBeenCalled();
    expect(statePath in noEnvFs).toBe(false);

    // resolveLaunchWrapper throwing -> sanitized refusal before pending sidecar write
    const failResolveFs = memFs({ [SESSION_FILE]: "jsonl" });
    const failResolveSend = vi.fn(async () => ({ ok: true as const }));
    const failResolveAdapter = new PiResumeAdapter(
      mockTmux({ sendShellCommand: failResolveSend }),
      failResolveFs,
      { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER },
      {
        seatLaunchEnvironment: {
          resolveLaunchWrapper: vi.fn(() => { throw new Error("secret-path-value"); }),
          command: vi.fn(async (_s: string, cmd: string) => cmd),
        } as never,
        pollMs: 1, maxWaitMs: 5, sleep: async () => {},
      },
    );
    const failResolveRes = await failResolveAdapter.resume(SESSION, "pi_session_file", SESSION_FILE, "/work", undefined, undefined, undefined, wrapper);
    expect(failResolveRes).toEqual({ ok: false, code: "resume_failed", message: "launch_wrapper unavailable; no agent started." });
    expect(failResolveSend).not.toHaveBeenCalled();
    expect(statePath in failResolveFs.files).toBe(false);

    // launch_path_too_long when wrapped -> retries raw runner command with exact same wrapper flags
    const tooLongFs = memFs({ [SESSION_FILE]: "jsonl" });
    let tooLongCalls = 0;
    const tooLongSend = vi.fn(async (_t: string, text: string): Promise<TmuxResult> => {
      if (++tooLongCalls === 1) return { ok: false, code: "launch_path_too_long", message: "too long" };
      tooLongFs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return { ok: true };
    });
    const tooLongAdapter = new PiResumeAdapter(
      mockTmux({ sendShellCommand: tooLongSend }),
      tooLongFs,
      { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER },
      { seatLaunchEnvironment, pollMs: 1, maxWaitMs: 5, sleep: async () => {} },
    );
    const tooLongRes = await tooLongAdapter.resume(SESSION, "pi_session_file", SESSION_FILE, "/work", undefined, undefined, undefined, wrapper);
    expect(tooLongRes.ok).toBe(true);
    expect(tooLongSend).toHaveBeenCalledTimes(2);
    expect(tooLongSend.mock.calls[0]![1]).toContain(expectedFlags);
    expect(tooLongSend.mock.calls[1]![1].startsWith(`${shellWord(piRunnerInterpreter())} '`)).toBe(true);
    expect(tooLongSend.mock.calls[1]![1]).toContain(expectedFlags);
  });
});

it.each(["selected", "cleared"])("does not bypass a %s Pi account when a wrapped launch cannot be staged", async selection => {
  const fs = memFs();
  const accountHome = selection === "cleared" ? null : "/accounts/pi";
  const sendShellCommand = vi.fn(async (): Promise<TmuxResult> => ({ ok: false, code: "launch_path_too_long", message: "fixture bound" }));
  const command = vi.fn(async (_session: string, cmd: string) => `/usr/bin/env ${cmd}`);
  const adapter = new PiRuntimeAdapter({
    tmux: mockTmux({ sendShellCommand }), fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER,
    seatLaunchEnvironment: {
      accountHome: () => "/accounts/previous", resolveLaunchWrapper: () => ["/wrapper", "--"], command,
    } as never,
  });
  const result = await adapter.launchHarness({ tmuxSession: SESSION, nodeId: "node-pi", cwd: "/work", accountHome, launchWrapper: ["wrapper", "--"] } as never, { name: SESSION });
  expect(result.ok).toBe(false);
  expect(command.mock.calls[0]).toEqual([SESSION, expect.stringContaining("--launch-wrapper-arg '/wrapper'"), expect.objectContaining({ accountHome })]);
  expect(sendShellCommand).toHaveBeenCalledTimes(1);
});

it("stages a Pi account successor with canonical identity and a separate state directory", async () => {
  const fs = memFs();
  const predecessorPath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;
  fs.files[predecessorPath] = readyState(SESSION_FILE, "old-launch");
  const stagedRoot = `${STATE_ROOT}/account-switches/new-generation`;
  const stagedPath = piSeatPaths(stagedRoot, SESSION).runnerStatePath;
  const token = `${stagedRoot}/${SESSION}/sessions/new.jsonl`;
  const sendShellCommand = vi.fn(async (target: string, text: string) => {
    expect(target).toBe("staging-pane");
    expect(text).toContain(`--session-name '${SESSION}' --state-root '${stagedRoot}'`);
    fs.files[stagedPath] = readyState(token, launchIdFrom(text));
    fs.files[token] = "first message";
    return { ok: true as const };
  });
  const adapter = new PiRuntimeAdapter({ tmux: mockTmux({ sendShellCommand }), fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER });
  const binding = { tmuxSession: "staging-pane", launchGeneration: "new-generation", cwd: "/work", runtimeSwitchFrom: { runtime: "pi", session: SESSION, pane: "%0", generation: "old-generation" } } as never;
  expect(await adapter.launchHarness(binding, { name: SESSION })).toMatchObject({ ok: true, resumeToken: token });
  expect(await adapter.checkReady(binding)).toMatchObject({ ready: true });
  expect(fs.files[predecessorPath]).toBe(readyState(SESSION_FILE, "old-launch"));
});

describe("run grant at the actual Pi dispatch", () => {
  it.each([true, false])("uses the actual attempt, activates at dispatch, and finalizes readiness=%s", async ready => {
    const fs = memFs();
    const statePath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;
    const calls: string[] = [];
    const finish = vi.fn(async (ok: boolean) => { calls.push(`finish:${ok}`); });
    const runnerGrants = vi.fn(async (_binding, runtime, runId, runner) => {
      expect([runtime, runId, runner]).toEqual(["pi", "attempt-bound", 0]);
      calls.push("issued");
      return { grantId: "test-grant", generation: "generation", wrap: (command: string) => `private-wrapper ${command}`, dispatched: () => { calls.push("dispatched"); }, finish };
    });
    const sendShellCommand = vi.fn(async (_target: string, command: string) => {
      expect(command).toContain("private-wrapper");
      expect(command).toContain("--launch-id 'attempt-bound'");
      if (ready) fs.files[statePath] = readyState(SESSION_FILE, "attempt-bound");
      return { ok: true as const };
    });
    const adapter = new PiRuntimeAdapter({ tmux: mockTmux({ sendShellCommand }), fsOps: fs, stateRoot: STATE_ROOT,
      runnerEntryPath: RUNNER, runnerGrants, newLaunchId: () => "attempt-bound", sleep: async () => {} });
    const result = await adapter.launchHarness({ tmuxSession: SESSION, cwd: "/work" } as never, { name: SESSION });
    expect(result.ok).toBe(ready);
    expect(calls).toEqual(["issued", "dispatched", `finish:${ready}`]);
    expect(runnerGrants).toHaveBeenCalledOnce();
  });
});

it("keeps the run grant and its private transfer keys out of native Pi/tools", () => {
  const child = buildPiChildEnv({ PATH: "/bin", OPENRIG_ACTIVITY_HOOK_TOKEN: "oag_private",
    OPENRIG_RUN_ID: "actual-run", OPENRIG_RUN_GRANT_TEST: "oag_private", OPENRIG_NODE_ID: "seat" },
    { agentDir: "/agent", sessionsDir: "/sessions" });
  expect(child.OPENRIG_NODE_ID).toBe("seat");
  expect(JSON.stringify(child)).not.toContain("oag_private");
  expect(child).not.toHaveProperty("OPENRIG_RUN_ID");
});

describe("direct Pi resume run authority", () => {
  it("resumes unbound when Core cannot resolve the restored grant binding", async () => {
    const fs = memFs({ [SESSION_FILE]: "history" });
    const sendShellCommand = vi.fn(async () => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, "restored");
      return { ok: true as const };
    });
    const adapter = new PiResumeAdapter(mockTmux({ sendShellCommand }), fs,
      { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, { runnerGrant: async () => { throw new Error("no Core binding"); },
        newLaunchId: () => "restored", sleep: async () => {}, maxWaitMs: 1 });
    expect(await adapter.resume(SESSION, "pi_session_file", SESSION_FILE, "/work")).toMatchObject({ ok: true });
    expect(sendShellCommand).toHaveBeenCalledOnce();
  });

  it.each([true, false])("uses its actual new attempt and finishes exact authority, ready=%s", async ready => {
    const fs = memFs({ [SESSION_FILE]: "history" });
    const statePath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;
    const dispatched = vi.fn(), finish = vi.fn(async (_ok: boolean) => {});
    const runnerGrant = vi.fn(async (_session: string, _runId: string, _cwd: string) => ({ grantId: "resume-grant", generation: "generation",
      wrap: (command: string) => `private-resume ${command}`, dispatched, finish }));
    const sendShellCommand = vi.fn(async () => {
      if (ready) fs.files[statePath] = readyState(SESSION_FILE, "resume-attempt");
      return { ok: true as const };
    });
    const adapter = new PiResumeAdapter(mockTmux({ sendShellCommand }), fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER },
      { runnerGrant, newLaunchId: () => "resume-attempt", maxWaitMs: 1, pollMs: 1, sleep: async () => {} });
    const result = await adapter.resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(ready);
    expect(runnerGrant).toHaveBeenCalledWith(SESSION, "resume-attempt", "/work");
    expect(sendShellCommand.mock.calls[0]?.[1]).toContain("private-resume");
    expect(dispatched).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledWith(ready);
  });
});



describe("optional run authority preserves existing native dispatch", () => {
  it.each(["launch", "resume"] as const)("%s continues unbound when grant setup fails", async owner => {
    const fs = memFs({ [SESSION_FILE]: "history" });
    const sendShellCommand = vi.fn(async (_target: string, command: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, "maintainer-attempt");
      return { ok: true as const };
    });
    const issue = async () => { throw new Error("missing anchor, PID, generation or restore binding"); };
    const tmux = mockTmux({ sendShellCommand });
    const result = owner === "launch"
      ? await new PiRuntimeAdapter({ tmux, fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER, runnerGrants: issue, newLaunchId: () => "maintainer-attempt", sleep: async () => {} }).launchHarness({ tmuxSession: SESSION, cwd: "/work" } as never, { name: SESSION })
      : await new PiResumeAdapter(tmux, fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, { runnerGrant: issue, newLaunchId: () => "maintainer-attempt", sleep: async () => {}, maxWaitMs: 1, pollMs: 1 }).resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(true);
    expect(sendShellCommand).toHaveBeenCalledOnce();
    expect(sendShellCommand.mock.calls[0]![1]).not.toContain("OPENRIG_RUN_ID=");
    expect(result).not.toHaveProperty("activityGrantId");
  });

  it.each([["launch", false, true], ["resume", false, true], ["launch", true, true], ["resume", true, true], ["launch", false, false], ["resume", false, false]] as const)("%s preserves dispatch truth when optional activation fails, cleanup failure=%s, ready=%s", async (owner, cleanupFails, ready) => {
    const fs = memFs({ [SESSION_FILE]: "history" });
    const finish = vi.fn(async () => { if (cleanupFails) throw new Error("cleanup unreadable"); });
    const issue = async () => ({ grantId: "failed-activation", generation: "g", wrap: (s: string) => s,
      dispatched: () => { throw new Error("activation unreadable after send"); }, finish });
    const sendShellCommand = vi.fn(async (_target: string, command: string) => {
      if (ready) fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, "maintainer-attempt");
      return { ok: true as const };
    });
    const tmux = mockTmux({ sendShellCommand });
    const result = owner === "launch"
      ? await new PiRuntimeAdapter({ tmux, fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER, runnerGrants: issue, newLaunchId: () => "maintainer-attempt", sleep: async () => {} }).launchHarness({ tmuxSession: SESSION, cwd: "/work" } as never, { name: SESSION })
      : await new PiResumeAdapter(tmux, fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, { runnerGrant: issue, newLaunchId: () => "maintainer-attempt", sleep: async () => {}, maxWaitMs: 1, pollMs: 1 }).resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(ready);
    expect(sendShellCommand).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledWith(false);
    expect(result).not.toHaveProperty("activityGrantId");
  });

  it.each(["launch", "resume"] as const)("%s retains a no-effect long-command retry without run authority", async owner => {
    const fs = memFs({ [SESSION_FILE]: "history" });
    const finish = vi.fn(async () => {}), dispatched = vi.fn();
    const issue = async () => ({ grantId: "too-long", generation: "g", wrap: (s: string) => `private-wrapper ${s}`, dispatched, finish });
    const sendShellCommand = vi.fn(async (_target: string, command: string) => {
      if (command.startsWith("private-wrapper")) return { ok: false as const, code: "launch_path_too_long", message: "not dispatched" };
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, "maintainer-attempt");
      return { ok: true as const };
    });
    const tmux = mockTmux({ sendShellCommand });
    const result = owner === "launch"
      ? await new PiRuntimeAdapter({ tmux, fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER, runnerGrants: issue, newLaunchId: () => "maintainer-attempt", sleep: async () => {} }).launchHarness({ tmuxSession: SESSION, cwd: "/work" } as never, { name: SESSION })
      : await new PiResumeAdapter(tmux, fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, { runnerGrant: issue, newLaunchId: () => "maintainer-attempt", sleep: async () => {}, maxWaitMs: 1, pollMs: 1 }).resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(true);
    expect(sendShellCommand).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenCalledWith(false);
    expect(dispatched).not.toHaveBeenCalled();
  });

  it.each(["launch", "resume"] as const)("%s preserves the selected account command when only the optional wrapper is too long", async owner => {
    const fs = memFs({ [SESSION_FILE]: "history" }), finish = vi.fn(async () => {});
    const issue = async () => ({ grantId: "own", generation: "g", wrap: (s: string) => `private-wrapper ${s}`, dispatched: vi.fn(), finish });
    const sendShellCommand = vi.fn(async (_session: string, command: string) => {
      if (command.startsWith("private-wrapper")) return { ok: false as const, code: "launch_path_too_long", message: "not dispatched" };
      expect(command).toContain("ACCOUNT_GUARD=selected");
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, "selected");
      return { ok: true as const };
    });
    const seatLaunchEnvironment = { accountHome: () => "/selected", command: async (_session: string, command: string) => `/usr/bin/env ACCOUNT_GUARD=selected ${command}` } as never;
    const tmux = mockTmux({ sendShellCommand });
    const result = owner === "launch"
      ? await new PiRuntimeAdapter({ tmux, fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER, runnerGrants: issue,
        seatLaunchEnvironment, newLaunchId: () => "selected", sleep: async () => {} }).launchHarness({ tmuxSession: SESSION, cwd: "/work", nodeId: "node-pi" } as never, { name: SESSION })
      : await new PiResumeAdapter(tmux, fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, { runnerGrant: issue, seatLaunchEnvironment,
        accountHomeForSession: () => "/selected", newLaunchId: () => "selected", sleep: async () => {}, maxWaitMs: 1 }).resume(SESSION, "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(true);
    expect(sendShellCommand).toHaveBeenCalledTimes(2);
    expect(sendShellCommand.mock.calls[0]![1]).toBe(`private-wrapper ${sendShellCommand.mock.calls[1]![1]}`);
    expect(finish).toHaveBeenCalledWith(false);
  });

  it("rechecks the selected launch before a known-no-effect long-command retry", async () => {
    const finish = vi.fn(async () => {}), callback = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const sendShellCommand = vi.fn(async () => ({ ok: false as const, code: "launch_path_too_long", message: "not dispatched" }));
    const adapter = new PiRuntimeAdapter({ tmux: mockTmux({ sendShellCommand }), fsOps: memFs(), stateRoot: STATE_ROOT,
      runnerEntryPath: RUNNER, runnerGrants: async () => ({ grantId: "own", generation: "g", wrap: s => `wrapped ${s}`, dispatched: () => {}, finish }) });
    expect(await adapter.launchHarness({ tmuxSession: SESSION, cwd: "/work" } as never,
      { name: SESSION, beforeNativeDispatch: callback })).toMatchObject({ ok: false, error: expect.stringContaining("selection changed") });
    expect(sendShellCommand).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenCalledWith(false);
  });

  it("still honors invalidated selection when optional grant setup fails", async () => {
    const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const adapter = new PiRuntimeAdapter({ tmux: mockTmux({ sendShellCommand }), fsOps: memFs(), stateRoot: STATE_ROOT,
      runnerEntryPath: RUNNER, runnerGrants: async () => { throw new Error("optional grant unavailable"); } });
    expect(await adapter.launchHarness({ tmuxSession: SESSION, cwd: "/work" } as never,
      { name: SESSION, beforeNativeDispatch: () => false })).toMatchObject({ ok: false, error: expect.stringContaining("selection changed") });
    expect(sendShellCommand).not.toHaveBeenCalled();
  });
});

// The startup check runs before each file Pi types into its runner: a file it holds gets neither its text nor its Enter.
describe("Pi startup files typed into the runner", () => {
  it("awaits the startup check before each send_text file, and types nothing for a file it holds", async () => {
    const tmux = mockTmux();
    const file = (name: string) => ({ path: name, absolutePath: `/spec/${name}`, ownerRoot: "/spec",
      deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const] });
    const beforeTyping = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("held: the agent exited"));
    const result = await adapterWith(memFs({ "/spec/first.md": "first", "/spec/second.md": "second" }), tmux as never)
      .deliverStartup([file("first.md"), file("second.md")], { tmuxSession: SESSION, cwd: "/work" } as never, undefined, beforeTyping);
    expect(beforeTyping).toHaveBeenCalledTimes(2);
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
    expect(tmux.sendText).toHaveBeenCalledWith(SESSION, "first");
    expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(result.failed).toEqual([{ path: "second.md", error: "held: the agent exited" }]);
  });
});
