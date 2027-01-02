// Slice 16: `rig seat set-runtime`, as the person or agent sees it. The daemon is a fake; what's checked is what the
// command sends and what it prints.
import { describe, it, expect, vi, afterEach } from "vitest";
import { Command } from "commander";
import { seatCommand } from "../src/commands/seat.js";
import { DaemonTimeoutError } from "../src/client.js";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function lifecycleDeps(): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => p === STATE_FILE
      ? JSON.stringify({ pid: 123, port: 7433, db: "test.sqlite", startedAt: "2026-04-20T00:00:00Z" } as DaemonState) : null),
    writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn((p: string) => p === STATE_FILE), mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
  };
}

type Call = { path: string; body: unknown; options?: { timeoutMs?: number } };
type Answer = { status: number; data: unknown };
// What the fake daemon saw: every POST and every GET. It is kept outside run, so a rejected run still shows it.
type Seen = { calls: Call[]; gets: string[] };
function deps(answer: Answer | Error, seen: Seen, statusAnswer?: Answer | Error): StatusDeps {
  return {
    lifecycleDeps: lifecycleDeps(),
    clientFactory: () => ({
      get: vi.fn(async (path: string) => {
        seen.gets.push(path);
        if (statusAnswer instanceof Error) throw statusAnswer;
        return statusAnswer ?? { status: 200, data: {} };
      }),
      post: vi.fn(async (path: string, body: unknown, options?: { timeoutMs?: number }) => {
        seen.calls.push({ path, body, options });
        if (answer instanceof Error) throw answer;
        return answer;
      }),
    }) as unknown as ReturnType<StatusDeps["clientFactory"]>,
  };
}

async function run(answer: Answer | Error, args: string[], statusAnswer?: Answer | Error, seen: Seen = { calls: [], gets: [] }) {
  const { calls, gets } = seen;
  const logs: string[] = [];
  const errors: string[] = [];
  const program = new Command();
  program.addCommand(seatCommand(deps(answer, seen, statusAnswer)));
  program.exitOverride();
  for (const sub of program.commands) { sub.exitOverride(); for (const leaf of sub.commands) leaf.exitOverride(); }
  const before = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation((...a) => { logs.push(a.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...a) => { errors.push(a.join(" ")); });
  vi.spyOn(console, "warn").mockImplementation((...a) => { errors.push(a.join(" ")); });
  let exitCode: typeof process.exitCode;
  try {
    await program.parseAsync(["node", "rig", "seat", "set-runtime", ...args]);
    exitCode = process.exitCode;
  } finally {
    vi.restoreAllMocks();
    process.exitCode = before;
  }
  return { calls, gets, logs, errors, exitCode };
}

const plan = {
  ok: true, dryRun: true, changed: true, seat: { ref: "dev.impl@my-rig" }, from: "codex", to: "claude-code",
  settings: { model: { value: "claude-opus-5-5", source: "agent_spec" }, effort: { value: null, source: "native_default" },
    advisor: { value: null, source: "native_default" }, codexConfigProfile: { value: null, source: "native_default" } },
  permission: { mode: "inherit", source: "member_or_rig_policy" },
  dropped: [{ setting: "model", value: "gpt-5.5" }, { setting: "codex config profile", value: "fast" }],
  costs: ["A new conversation: native history isn't converted; only the handover carries over."],
  notRun: [], warnings: [],
};

describe("rig seat set-runtime", () => {
  afterEach(() => vi.restoreAllMocks());

  it("passes a Pi target and its selected account through the existing dry-run workflow", async () => {
    const { calls, exitCode } = await run({ status: 200, data: { ...plan, to: "pi", accountHome: "/accounts/pi" } },
      ["dev.impl@my-rig", "--runtime", "pi", "--account-home", "/accounts/pi", "--reason", "Change runtime", "--dry-run"]);
    expect(calls[0]!.body).toMatchObject({ runtime: "pi", accountHome: "/accounts/pi", reason: "Change runtime", dryRun: true });
    expect(exitCode).toBeFalsy();
  });

  it("an older daemon cannot silently ignore the chosen home and execute a switch", async () => {
    const { calls, exitCode } = await run({ status: 200, data: plan }, ["dev.impl@my-rig", "--runtime", "claude-code",
      "--account-home", "/accounts/claude-api", "--reason", "Plan limit", "--json"]);
    expect(exitCode).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({ dryRun: true });
  });

  it("selects the successor's account home in the same runtime-switch request", async () => {
    const { calls, exitCode } = await run({ status: 200, data: { ...plan, accountHome: "/accounts/claude-api" } }, ["dev.impl@my-rig", "--runtime", "claude-code",
      "--account-home", "/accounts/claude-api", "--reason", "Use API budget", "--json", "--dry-run"]);
    expect(calls[0]!.body).toMatchObject({ runtime: "claude-code", accountHome: "/accounts/claude-api", reason: "Use API budget", dryRun: true });
    expect(exitCode).toBeFalsy();
  });

  it("requires an explicit null-home acknowledgement before clearing the account selection", async () => {
    const args = ["dev.impl@my-rig", "--runtime", "claude-code", "--clear-account-home", "--reason", "Plan reset", "--json", "--dry-run"];
    const old = await run({ status: 200, data: plan }, args);
    expect(old.exitCode).toBe(1);
    expect(old.calls).toHaveLength(1);
    const accepted = await run({ status: 200, data: { ...plan, accountHome: null } }, args);
    expect(accepted.exitCode).toBeFalsy();
    expect(accepted.calls[0]!.body).toMatchObject({ clearAccountHome: true, dryRun: true });
    expect(JSON.parse(accepted.logs[0]!)).toMatchObject({ accountHome: null });
  });

  it("a human dry run identifies the selected account home and token reference without reading credentials", async () => {
    const selected = { ...plan, accountHome: "/accounts/claude-plan",
      accountToken: { label: "work-plan", tokenFile: "/tokens/work-plan" } };
    const { calls, logs, exitCode } = await run({ status: 200, data: selected }, ["dev.impl@my-rig", "--runtime", "claude-code",
      "--account-home", "/accounts/claude-plan", "--token-file", "/tokens/work-plan", "--account-label", "work-plan",
      "--reason", "Use plan", "--dry-run"]);
    expect(logs).toContain("Selected account home: /accounts/claude-plan");
    expect(logs).toContain("Claude token reference: work-plan, read from /tokens/work-plan at launch");
    expect(logs.join("\n")).toContain("Nothing changes until you run it without --dry-run.");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({ dryRun: true });
    expect(exitCode).toBeFalsy();
  });

  it("an account move's dry run says which settings the seat keeps and clears nothing", async () => {
    const move = { ...plan, from: "claude-code", to: "claude-code", accountHome: "/accounts/claude-plan",
      settings: { model: { value: "claude-sonnet-5-5", source: "kept" }, effort: { value: "high", source: "kept" }, advisor: { value: null, source: "native_default" } },
      permission: { mode: "manual", source: "kept" }, dropped: [] };
    const { logs, exitCode } = await run({ status: 200, data: move }, ["dev.impl@my-rig", "--runtime", "claude-code",
      "--account-home", "/accounts/claude-plan", "--reason", "Use plan", "--dry-run"]);
    expect(logs).toContain("  model: claude-sonnet-5-5 (the seat's own choice, kept)");
    expect(logs).toContain("  effort: high (the seat's own choice, kept)");
    expect(logs).toContain("  permissions: manual (the seat's own choice, kept)");
    expect(logs.join("\n")).not.toContain("Cleared from");
    expect(exitCode).toBeFalsy();
  });

  it("a dry run shows the target's settings and where each comes from, what is cleared, and the costs", async () => {
    const { calls, logs, exitCode } = await run({ status: 200, data: plan }, ["dev.impl@my-rig", "--runtime", "claude-code", "--reason", "Codex limit", "--dry-run"]);
    expect(calls[0]).toMatchObject({ path: "/api/seat/set-runtime/dev.impl%40my-rig", body: { runtime: "claude-code", reason: "Codex limit", dryRun: true } });
    expect(logs).toContain("Runtime switch plan for dev.impl@my-rig: codex -> claude-code. Nothing changes until you run it without --dry-run.");
    expect(logs).toContain("  model: claude-opus-5-5 (from the seat's agent spec)");
    expect(logs).toContain("  effort: none (the runtime's default)");
    expect(logs).toContain("  permissions: the seat's member and rig policy");
    expect(logs).toContain("Cleared from codex: model gpt-5.5; codex config profile fast.");
    expect(logs).toContain("  - A new conversation: native history isn't converted; only the handover carries over.");
    expect(exitCode).toBeFalsy();
  });

  it.each([
    { children: [{ pid: 42, name: "build" }], text: "  - build (PID 42)" },
    { children: [], text: "No child processes were observed under the verified occupant." },
    { children: null, text: "Child processes could not be verified. Retiring the old occupant can stop running work." },
  ])("shows the retiring occupant's child process observation", async ({ children, text }) => {
    const args = ["dev.impl@my-rig", "--runtime", "claude-code", "--reason", "Switch runtime", "--dry-run"];
    const answer = { status: 200, data: { ...plan, retiringChildProcesses: children } };
    const { logs, exitCode } = await run(answer, args);
    expect(logs).toContain(text);
    if (children?.length) expect(logs).toContain("Retiring the old occupant can stop these child processes:");
    expect(exitCode).toBeFalsy();
    const json = await run(answer, [...args, "--json"]);
    expect(JSON.parse(json.logs.join("\n")).retiringChildProcesses).toEqual(children);
  });

  it.each([
    { status: "offered", line: "The installed Claude offers permission mode 'default'." },
    { status: "not_offered", blocker: { code: "claude_permission_mode_not_offered",
      message: "Claude permission mode 'default' is not supported by the installed harness." } },
    { status: "unverified", blocker: { code: "claude_permission_mode_unverified",
      message: "Could not verify whether the successor's installed Claude offers permission mode 'default'." } },
  ])("shows Claude permission support as $status in both dry-run formats and succeeds", async ({ status, line, blocker }) => {
    const permissionCheck = { mode: "default", status, ...(blocker ? { blocker } : {}) };
    const answer = { status: 200, data: { ...plan, permission: { mode: "default", source: "explicit" }, permissionCheck } };
    const args = ["dev.impl@my-rig", "--runtime", "claude-code", "--permission-mode", "default", "--reason", "Switch runtime", "--dry-run"];
    const human = await run(answer, args);
    expect(human.logs[0]).toContain("Runtime switch plan");
    expect(human.logs).toContain("  permissions: default (as given)");
    expect(human.logs).toContain(blocker ? `Blocker (${blocker.code}). ${blocker.message}` : line);
    expect(human.exitCode).toBeFalsy();
    const json = await run(answer, [...args, "--json"]);
    expect(JSON.parse(json.logs.join("\n"))).toEqual(answer.data);
    expect(json.exitCode).toBe(0);
  });

  it("describes kept automatic Auto and its unavailable-support fallback without calling it the person's choice", async () => {
    const fallback = "Native Auto default unavailable for the successor; its launch will keep the prior team defaults if support is still unavailable.";
    const answer = { status: 200, data: { ...plan, from: "claude-code", to: "claude-code", accountHome: "/accounts/next", permission: { mode: "auto", source: "kept", automaticDefault: true },
      permissionCheck: { mode: "auto", status: "unverified", fallback } } };
    const human = await run(answer, ["dev.impl@my-rig", "--runtime", "claude-code", "--account-home", "/accounts/next", "--reason", "Move account", "--dry-run"]);
    expect(human.logs).toContain("  permissions: OpenRig's automatic Auto default, kept; member and rig policies still take precedence");
    expect(human.logs).toContain(fallback);
    expect(human.logs.join("\n")).not.toContain("Blocker");
    expect(human.logs.join("\n")).not.toContain("auto (the seat's own choice");
    expect(human.exitCode).toBeFalsy();
  });

  it("a completed switch says the successor confirmed, and what happened to the seat's queue", async () => {
    const done = { ...plan, dryRun: false, switchId: "01SW", confirmation: { note: "picking up the review", at: "x" }, openRows: 3, claimsMoved: 1, recoveryPending: false };
    const { calls, logs, exitCode } = await run({ status: 200, data: done }, ["dev.impl@my-rig", "--runtime", "claude-code", "--reason", "Codex limit", "--confirm-timeout", "120"]);
    expect(calls[0]!.body).toMatchObject({ dryRun: false, confirmTimeoutSeconds: 120 });
    // The CLI waits long enough for the successor to start and confirm.
    expect(calls[0]!.options?.timeoutMs).toBe(240_000);
    expect(logs).toContain("Switched dev.impl@my-rig from codex to claude-code (switch 01SW).");
    expect(logs).toContain('The successor confirmed the handover: "picking up the review"');
    expect(logs).toContain("Queue: 3 open rows stay addressed to the seat; 1 claims moved to the successor.");
    expect(exitCode).toBeFalsy();
  });

  it("reports pending recovery without presenting the runtime switch as complete", async () => {
    const pending = { ...plan, dryRun: false, switchId: "01SW", recoveryPending: true,
      warnings: ["Run rig seat set-runtime dev.impl@my-rig --recover before trying again."] };
    const args = ["dev.impl@my-rig", "--runtime", "claude-code", "--reason", "Plan limit"];
    const { logs, errors, exitCode } = await run({ status: 200, data: pending }, args);
    expect(logs.join("\n")).not.toContain("Switched dev.impl@my-rig");
    expect(logs.join("\n")).toContain("Recovery is still pending");
    expect(errors.join("\n")).toContain("rig seat set-runtime dev.impl@my-rig --recover");
    expect(exitCode).toBe(1);
    const json = await run({ status: 200, data: pending }, [...args, "--json"]);
    expect(JSON.parse(json.logs.join("\n"))).toEqual(pending);
    expect(json.exitCode).toBe(1);
  });

  it("prints the adapter fallback warning when successor readiness fails", async () => {
    const warning = "Native Auto default unavailable; the earlier permission defaults were used.";
    const refusal = { ok: false, code: "runtime_switch_failed", message: "Successor readiness failed.", warnings: [warning] };
    const { errors, exitCode } = await run({ status: 409, data: refusal },
      ["dev.impl@my-rig", "--runtime", "claude-code", "--reason", "Select account"]);
    expect(errors.filter(line => line === "Warning: " + warning)).toEqual(["Warning: " + warning]);
    expect(exitCode).toBe(1);
  });

  it.each([false, true])("prints warnings while an account move waits on a person, without claiming completion (fallback=%s)", async fallback => {
    const warnings = fallback ? ["Native Auto default unavailable; the earlier permission defaults were used."] : [];
    const waiting = { ok: true, waiting: true, switchId: "01SW", seat: { ref: "dev.impl@my-rig" },
      to: "claude-code", ask: { id: "ask1", askedOf: "person@external", answerBy: null },
      message: "Waiting on a person: the successor asked a permission question (ask1).", warnings };
    const args = ["dev.impl@my-rig", "--runtime", "claude-code", "--reason", "Select account"];
    const { logs, errors, exitCode } = await run({ status: 202, data: waiting }, args);
    expect(logs).toEqual([waiting.message]);
    expect(errors).toEqual(warnings.map(warning => "Warning: " + warning));
    expect(exitCode).toBeFalsy();
    const json = await run({ status: 202, data: waiting }, [...args, "--json"]);
    expect(JSON.parse(json.logs.join("\n"))).toEqual(waiting);
    expect(json.errors).toEqual([]);
    expect(json.exitCode).toBeFalsy();
  });

  it("a switch that didn't happen says why and what's unchanged, and exits 1", async () => {
    const refusal = { ok: false, code: "runtime_switch_failed", committed: false,
      message: "The claude-code successor didn't confirm the handover within 180 s, so it isn't shown able to carry on.",
      guidance: "dev.impl@my-rig is unchanged on codex. Correct the cause and try again." };
    const { errors, exitCode } = await run({ status: 409, data: refusal }, ["dev.impl@my-rig", "--runtime", "claude-code", "--reason", "Codex limit"]);
    expect(errors.join("\n")).toMatch(/didn't confirm the handover within 180 s/);
    expect(errors.join("\n")).toMatch(/unchanged on codex/);
    expect(exitCode).toBe(1);
  });

  it("the staged successor confirms with a note saying what it'll do first", async () => {
    const { calls, logs } = await run({ status: 200, data: { ok: true, switchId: "01SW", message: "Confirmed. OpenRig is moving dev-impl@my-rig to you now." } },
      ["dev.impl@my-rig", "--confirm", "01SW", "--note", "picking up the review"]);
    expect(calls[0]).toMatchObject({ path: "/api/seat/set-runtime/dev.impl%40my-rig/confirm", body: { switchId: "01SW", note: "picking up the review" } });
    expect(logs).toContain("Confirmed. OpenRig is moving dev-impl@my-rig to you now.");
  });

  it("an interrupted switch is finished with --recover", async () => {
    const { calls, logs } = await run({ status: 200, data: { ok: true, outcome: "committed: finished; the seat runs claude-code", switchId: "01SW" } },
      ["dev.impl@my-rig", "--recover"]);
    expect(calls[0]!.path).toBe("/api/seat/set-runtime/dev.impl%40my-rig/recover");
    expect(logs).toContain("committed: finished; the seat runs claude-code");
  });

  it("when the CLI stops waiting, it says the outcome is unknown and how to check, rather than guessing", async () => {
    const { errors, exitCode } = await run(new DaemonTimeoutError("Request to /api/seat/set-runtime timed out after 300000ms"),
      ["dev.impl@my-rig", "--runtime", "claude-code", "--reason", "Codex limit"]);
    expect(errors.join("\n")).toMatch(/the daemon may still be switching the seat/);
    expect(errors.join("\n")).toMatch(/rig seat status 'dev\.impl@my-rig'/);
    expect(exitCode).toBe(1);
  });

  it.each([
    [["dev.impl@my-rig"], /exactly one of --runtime/],
    [["dev.impl@my-rig", "--runtime", "codex", "--recover"], /exactly one of --runtime/],
    [["dev.impl@my-rig", "--runtime", "codex"], /Pass --reason with --runtime/],
    [["dev.impl@my-rig", "--confirm", "01SW"], /Pass --note with --confirm/],
    [["dev.impl@my-rig", "--runtime", "codex", "--reason", "x", "--confirm-timeout", "5"], /from 10 to 3600/],
  ])("%j is refused before anything is sent", async (args, message) => {
    const { calls, errors, exitCode } = await run({ status: 200, data: {} }, args);
    expect(calls).toEqual([]);
    expect(errors.join("\n")).toMatch(message);
    expect(exitCode).toBe(1);
  });
});

// Issue 5018: --dry-run with --recover or --confirm reads the seat's status, as `rig seat status` does, and sends no switch action.
describe("rig seat set-runtime --recover and --confirm with --dry-run", () => {
  afterEach(() => vi.restoreAllMocks());

  const seat = "dev.impl@my-rig";
  const statusPath = "/api/seat/status/dev.impl%40my-rig";
  const note = "picking up the review";
  const noAction = "No switch action was requested.";
  const open = { id: "01SW", phase: "preparing", from: "codex", to: "claude-code", committed: false,
    startedAt: "2027-01-01T00:00:00.000Z", attention: null, outcome: null };
  const statusOf = (runtimeSwitch?: Record<string, unknown>) => ({ status: 200, data: { seat_ref: seat, ...(runtimeSwitch ? { runtimeSwitch } : {}) } });
  // A daemon that would act if the command asked it to. The previews must never reach it.
  const actionAnswer = { status: 200, data: { ok: true, message: "ACTION WAS SENT", outcome: "ACTION WAS SENT", switchId: "01SW" } };
  const beforeCommit = ["keep or restore the codex occupant", "retire the staged claude-code successor"];
  const actions = [
    { action: "recover", args: [seat, "--recover", "--dry-run"] },
    { action: "confirm", args: [seat, "--confirm", "01SW", "--note", note, "--dry-run"] },
  ];

  it.each([
    { name: "a switch open before commit", sw: open, state: "would_recover",
      words: ["Switch 01SW (codex -> claude-code, phase preparing) is open and not committed.", ...beforeCommit] },
    { name: "a confirmed switch that has not committed", sw: { ...open, phase: "confirmed" }, state: "would_recover",
      words: ["Switch 01SW (codex -> claude-code, phase confirmed) is open and not committed.", ...beforeCommit] },
    { name: "a committed switch", sw: { ...open, phase: "committed", committed: true }, state: "would_recover",
      words: ["Switch 01SW (codex -> claude-code, phase committed) is open and committed.", "finish the change to the claude-code successor"], absent: "keep or restore" },
    { name: "an interrupted switch that holds attention", sw: { ...open, phase: "abandoned", attention: "The staged successor couldn't be retired.", outcome: "abandoned before commit" },
      state: "would_recover", words: ["Switch 01SW (codex -> claude-code, phase abandoned) is open and not committed.", ...beforeCommit,
        "Needs attention: The staged successor couldn't be retired.", "Outcome: abandoned before commit"] },
    { name: "a finished switch", sw: { ...open, phase: "finished", committed: true, outcome: "committed: finished; the seat runs claude-code" },
      state: "nothing_to_recover", words: ["No runtime switch needs recovery for dev.impl@my-rig."], absent: "would ask the daemon" },
    { name: "an abandoned switch with nothing left to settle", sw: { ...open, phase: "abandoned", outcome: "abandoned before commit" },
      state: "nothing_to_recover", words: ["No runtime switch needs recovery for dev.impl@my-rig."], absent: "would ask the daemon" },
    { name: "a seat that never switched", sw: undefined, state: "nothing_to_recover",
      words: ["No runtime switch needs recovery for dev.impl@my-rig."], absent: "would ask the daemon" },
  ])("--recover --dry-run previews $name and sends no recovery", async ({ sw, state, words, absent }) => {
    const args = [seat, "--recover", "--dry-run"];
    const human = await run(actionAnswer, args, statusOf(sw));
    expect(human.calls).toEqual([]);
    expect(human.gets).toEqual([statusPath]);
    const text = human.logs.join("\n");
    for (const word of words) expect(text).toContain(word);
    if (absent) expect(text).not.toContain(absent);
    expect(text).toContain(noAction);
    expect(text).not.toContain("ACTION WAS SENT");
    expect(human.errors).toEqual([]);
    expect(human.exitCode).toBeFalsy();
    const json = await run(actionAnswer, [...args, "--json"], statusOf(sw));
    expect(json.calls).toEqual([]);
    expect(json.gets).toEqual([statusPath]);
    const out = JSON.parse(json.logs.join("\n"));
    expect(out).toMatchObject({ ok: true, dryRun: true, action: "recover", switchRequested: false, state, switch: state === "would_recover" ? sw : null });
    expect(out.message).toContain(noAction);
    expect(json.exitCode).toBeFalsy();
  });

  it.each([
    { name: "the open switch waiting for its confirmation", asked: "01SW", sw: open, state: "would_confirm",
      words: ["Switch 01SW (codex -> claude-code, phase preparing) is waiting for a confirmation.", `with the note "${note}"`,
        "only from the staged successor of dev.impl@my-rig", "does not check who is asking"] },
    { name: "an id that is not the open switch", asked: "01OTHER", sw: open, state: "switch_id_mismatch",
      words: ["Asked to confirm switch \"01OTHER\"", "is 01SW (codex -> claude-code, phase preparing)", "The ids do not match."] },
    { name: "a wrong id on a switch that is past its confirmation", asked: "01OTHER", sw: { ...open, phase: "confirmed" }, state: "switch_id_mismatch",
      words: ["Asked to confirm switch \"01OTHER\"", "is 01SW (codex -> claude-code, phase confirmed)", "The ids do not match."], absent: "not waiting for a confirmation" },
    { name: "a seat with no switch", asked: "01SW", sw: undefined, state: "no_open_switch",
      words: ["dev.impl@my-rig has no open runtime switch", "(asked for switch \"01SW\")"] },
    { name: "a finished switch with the asked id", asked: "01SW", sw: { ...open, phase: "finished", committed: true }, state: "no_open_switch",
      words: ["dev.impl@my-rig has no open runtime switch", "(asked for switch \"01SW\")"] },
    { name: "a switch that is already confirmed", asked: "01SW", sw: { ...open, phase: "confirmed" }, state: "not_awaiting_confirmation",
      words: ["Switch 01SW (codex -> claude-code, phase confirmed) is open but not waiting for a confirmation", "the daemon would refuse the confirmation"] },
    { name: "a committed switch", asked: "01SW", sw: { ...open, phase: "committed", committed: true }, state: "not_awaiting_confirmation",
      words: ["Switch 01SW (codex -> claude-code, phase committed) is open but not waiting for a confirmation", "the daemon would refuse the confirmation"] },
  ])("--confirm --dry-run previews $name and sends no confirmation", async ({ asked, sw, state, words, absent }) => {
    const args = [seat, "--confirm", asked, "--note", note, "--dry-run"];
    const human = await run(actionAnswer, args, statusOf(sw));
    expect(human.calls).toEqual([]);
    expect(human.gets).toEqual([statusPath]);
    const text = human.logs.join("\n");
    for (const word of words) expect(text).toContain(word);
    if (absent) expect(text).not.toContain(absent);
    expect(text).toContain(noAction);
    expect(text).not.toContain("ACTION WAS SENT");
    expect(human.errors).toEqual([]);
    expect(human.exitCode).toBeFalsy();
    const json = await run(actionAnswer, [...args, "--json"], statusOf(sw));
    expect(json.calls).toEqual([]);
    expect(json.gets).toEqual([statusPath]);
    const out = JSON.parse(json.logs.join("\n"));
    expect(out).toMatchObject({ ok: true, dryRun: true, action: "confirm", switchRequested: false, state, requestedSwitchId: asked, note,
      switch: state === "no_open_switch" ? null : sw });
    expect(out.message).toContain(noAction);
    expect(json.exitCode).toBeFalsy();
  });

  it.each(actions)("$action --dry-run reports an unreadable seat as a failure with the server's words, not as no switch", async ({ action, args }) => {
    const unreadable = { status: 404, data: { ok: false, code: "seat_not_found", message: "No seat matches dev.impl@my-rig." } };
    const human = await run(actionAnswer, args, unreadable);
    expect(human.calls).toEqual([]);
    expect(human.gets).toEqual([statusPath]);
    expect(human.errors).toContain("No seat matches dev.impl@my-rig.");
    expect(human.errors).toContain(noAction);
    expect(human.errors.join("\n")).not.toContain("Seat status failed");
    expect(human.logs).toEqual([]);
    expect(human.exitCode).toBe(1);
    const json = await run(actionAnswer, [...args, "--json"], unreadable);
    expect(json.calls).toEqual([]);
    expect(json.gets).toEqual([statusPath]);
    const out = JSON.parse(json.logs.join("\n"));
    expect(out).toMatchObject({ ok: false, code: "seat_not_found", message: "No seat matches dev.impl@my-rig.",
      dryRun: true, action, switchRequested: false, httpStatus: 404, notice: noAction });
    expect(out).not.toHaveProperty("state");
    expect(out).not.toHaveProperty("switch");
    expect(json.exitCode).toBe(1);
  });

  it.each(actions)("$action --dry-run names a status failure that has no message, and exits 2 for a server error", async ({ action, args }) => {
    const broken = { status: 500, data: {} };
    const human = await run(actionAnswer, args, broken);
    expect(human.calls).toEqual([]);
    expect(human.gets).toEqual([statusPath]);
    expect(human.errors).toContain("Seat status failed (HTTP 500)");
    expect(human.errors).toContain(noAction);
    expect(human.logs).toEqual([]);
    expect(human.exitCode).toBe(2);
    const json = await run(actionAnswer, [...args, "--json"], broken);
    expect(json.calls).toEqual([]);
    expect(json.gets).toEqual([statusPath]);
    const out = JSON.parse(json.logs.join("\n"));
    expect(out).toMatchObject({ ok: false, dryRun: true, action, switchRequested: false, httpStatus: 500, notice: noAction });
    expect(out).not.toHaveProperty("state");
    expect(out).not.toHaveProperty("switch");
    expect(json.exitCode).toBe(2);
  });

  it.each(actions)("$action --dry-run passes on only the error fields of a status failure, never a preview state, switch or request field", async ({ action, args }) => {
    const carrying = { status: 409, data: { ok: false, code: "seat_ambiguous", message: "Several seats match dev.impl.", guidance: "Name the rig.",
      matches: [{ rig_name: "my-rig", logical_id: "dev.impl", current_occupant: "dev-impl@my-rig" }],
      state: "would_recover", switch: open, requestedSwitchId: "01SW", dryRun: false, switchRequested: true, extra: "not an error field" } };
    const human = await run(actionAnswer, args, carrying);
    expect(human.calls).toEqual([]);
    expect(human.gets).toEqual([statusPath]);
    expect(human.errors).toEqual(["Several seats match dev.impl.", "Name the rig.", "  dev.impl@my-rig (dev-impl@my-rig)", noAction]);
    expect(human.logs).toEqual([]);
    expect(human.exitCode).toBe(1);
    const json = await run(actionAnswer, [...args, "--json"], carrying);
    expect(json.calls).toEqual([]);
    expect(json.gets).toEqual([statusPath]);
    expect(JSON.parse(json.logs.join("\n"))).toEqual({ ok: false, code: "seat_ambiguous", message: "Several seats match dev.impl.", guidance: "Name the rig.",
      matches: [{ rig_name: "my-rig", logical_id: "dev.impl", current_occupant: "dev-impl@my-rig" }],
      dryRun: true, action, switchRequested: false, httpStatus: 409, notice: noAction });
    expect(json.exitCode).toBe(1);
  });

  it("--confirm --dry-run quotes a note with quotes, a line break and terminal control characters in its text, and keeps the original note in JSON", async () => {
    const tricky = 'done "first"\nthen \u001b[31mred\u001b[0m \u0085 \u{202e}';
    const rawControl = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u{202e}]/u;
    const args = [seat, "--confirm", "01SW", "--note", tricky, "--dry-run"];
    const human = await run(actionAnswer, args, statusOf(open));
    expect(human.calls).toEqual([]);
    expect(human.gets).toEqual([statusPath]);
    const line = human.logs.find(entry => entry.includes("with the note"));
    expect(line).toContain('with the note "done \\"first\\"\\nthen \\u001b[31mred\\u001b[0m \\u0085 \\u202e".');
    expect(human.logs.join("\n")).not.toMatch(rawControl);
    expect(human.errors).toEqual([]);
    expect(human.exitCode).toBeFalsy();
    const json = await run(actionAnswer, [...args, "--json"], statusOf(open));
    expect(json.calls).toEqual([]);
    expect(json.gets).toEqual([statusPath]);
    expect(JSON.parse(json.logs.join("\n"))).toMatchObject({ ok: true, dryRun: true, action: "confirm", switchRequested: false, state: "would_confirm",
      requestedSwitchId: "01SW", note: tricky });
    expect(json.logs.join("\n")).not.toMatch(rawControl);
    expect(json.exitCode).toBeFalsy();
  });

  it.each([
    { name: "no open switch", sw: undefined, state: "no_open_switch",
      lead: "dev.impl@my-rig has no open runtime switch, so there is nothing to confirm (asked for switch " },
    { name: "an open switch with another id", sw: open, state: "switch_id_mismatch", lead: "Asked to confirm switch " },
  ])("--confirm --dry-run quotes a requested switch id with a quote, a line break and terminal control characters when it finds $name, and keeps the original id in JSON", async ({ sw, state, lead }) => {
    const tricky = 'id"x\ny\u001b[31m\u0085\u{202e}';
    const escaped = '"id\\"x\\ny\\u001b[31m\\u0085\\u202e"';
    const rawControl = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u{202e}]/u;
    const args = [seat, "--confirm", tricky, "--note", note, "--dry-run"];
    const human = await run(actionAnswer, args, statusOf(sw));
    expect(human.calls).toEqual([]);
    expect(human.gets).toEqual([statusPath]);
    const line = human.logs.find(entry => entry.includes(lead + escaped));
    expect(line).toBeDefined();
    expect(line).not.toContain("\n");
    expect(human.logs.join("\n")).not.toMatch(rawControl);
    expect(human.logs.join("\n")).toContain(noAction);
    expect(human.errors).toEqual([]);
    expect(human.exitCode).toBeFalsy();
    const json = await run(actionAnswer, [...args, "--json"], statusOf(sw));
    expect(json.calls).toEqual([]);
    expect(json.gets).toEqual([statusPath]);
    const out = JSON.parse(json.logs.join("\n"));
    expect(out).toMatchObject({ ok: true, dryRun: true, action: "confirm", switchRequested: false, state, requestedSwitchId: tricky, note });
    expect(out.message).toContain(lead + escaped);
    expect(json.logs.join("\n")).not.toMatch(rawControl);
    expect(json.exitCode).toBeFalsy();
  });

  it.each(actions.flatMap(entry => [
    { ...entry, failure: new Error("connect ECONNREFUSED 127.0.0.1:7433"), words: "connect ECONNREFUSED" },
    { ...entry, failure: new DaemonTimeoutError("Request to /api/seat/status timed out after 30000ms"), words: "timed out after 30000ms" },
  ]))("$action --dry-run lets a failed status request surface ($words) and sends nothing", async ({ args, failure }) => {
    const seen: Seen = { calls: [], gets: [] };
    const incoming = process.exitCode;
    const outcome = await run(actionAnswer, args, failure, seen).then(() => "the command finished", (error: unknown) => error);
    expect(seen.calls).toEqual([]);
    expect(seen.gets).toEqual([statusPath]);
    expect(outcome).toHaveProperty("message", failure.message);
    expect(process.exitCode).toBe(incoming);
  });

  it("controls: a --runtime dry run still posts its plan request and reads no status", async () => {
    const { calls, gets, exitCode } = await run({ status: 200, data: plan }, [seat, "--runtime", "claude-code", "--reason", "Codex limit", "--dry-run"], statusOf(open));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: "/api/seat/set-runtime/dev.impl%40my-rig", body: { runtime: "claude-code", reason: "Codex limit", dryRun: true } });
    expect(gets).toEqual([]);
    expect(exitCode).toBeFalsy();
  });

  it("controls: --recover without --dry-run still posts the recovery and reads no status", async () => {
    const done = { status: 200, data: { ok: true, outcome: "committed: finished; the seat runs claude-code", switchId: "01SW" } };
    const { calls, gets, logs } = await run(done, [seat, "--recover"], statusOf(open));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: "/api/seat/set-runtime/dev.impl%40my-rig/recover", body: {} });
    expect(gets).toEqual([]);
    expect(logs).toContain("committed: finished; the seat runs claude-code");
  });

  it("controls: --confirm without --dry-run still posts the confirmation and reads no status", async () => {
    const done = { status: 200, data: { ok: true, switchId: "01SW", message: "Confirmed. OpenRig is moving dev-impl@my-rig to you now." } };
    const { calls, gets, logs } = await run(done, [seat, "--confirm", "01SW", "--note", note], statusOf(open));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: "/api/seat/set-runtime/dev.impl%40my-rig/confirm", body: { switchId: "01SW", note } });
    expect(gets).toEqual([]);
    expect(logs).toContain("Confirmed. OpenRig is moving dev-impl@my-rig to you now.");
  });

  it.each([
    [[seat, "--confirm", "01SW", "--dry-run"], /Pass --note with --confirm/],
    [[seat, "--runtime", "codex", "--recover", "--dry-run"], /exactly one of --runtime/],
    [[seat, "--recover", "--confirm", "01SW", "--note", "x", "--dry-run"], /exactly one of --runtime/],
  ])("controls: %j is still refused before anything is read or sent", async (args, message) => {
    const { calls, gets, errors, exitCode } = await run(actionAnswer, args, statusOf(open));
    expect(calls).toEqual([]);
    expect(gets).toEqual([]);
    expect(errors.join("\n")).toMatch(message);
    expect(exitCode).toBe(1);
  });
});
