import { expect, it, vi } from "vitest";
import { attentionLines, checkKernelAttention, checkSeatAttention, kernelSignInConfirmed, withKernelSignInRecovery, withoutContinueAdvice }
  from "../src/seat-attention.js";
import { claudeResumeSignInMessage } from "../../daemon/src/domain/native-resume-probe.js";

type Reply = { status: number; data: unknown } | Error;
function client(routes: Record<string, Reply>) {
  const get = vi.fn(async (url: string) => {
    const reply = routes[url];
    if (reply instanceof Error) throw reply;
    return reply ?? { status: 404, data: { error: "not found" } };
  });
  return { get, client: { get } as unknown as Parameters<typeof checkSeatAttention>[0] };
}

const LOGIN = "Startup requires attention: Login expired · Please run /login";
const nodes = [
  // A live question the daemon serves (needs-input), with its own reason.
  { canonicalSessionName: "question@r", needsAttention: true, arbitratedNeedsInput: true, startupStatus: "ready", latestError: null,
    activityState: { activity: "needs_input", display: "needs input", needsInput: { count: 1, reason: "selection_prompt" }, decidedBy: "pane" } },
  // Broad attention that isn't a question: a ready seat started without required guidance.
  { canonicalSessionName: "guidance@r", needsAttention: true, arbitratedNeedsInput: false, startupStatus: "ready", latestError: null,
    startedWithoutRequired: ["/seat/AGENTS.md"] },
  // A failed start: a readiness timeout, as a dialog the startup check doesn't recognise leaves it.
  { canonicalSessionName: "failed@r", needsAttention: true, startupStatus: "failed",
    latestError: "Readiness timeout after 30s — harness did not become interactive: unknown" },
  // An expired sign-in at startup.
  { canonicalSessionName: "login@r", needsAttention: true, startupStatus: "attention_required", latestError: LOGIN },
  { canonicalSessionName: "fine@r", needsAttention: false, startupStatus: "ready", latestError: null },
  // An older daemon that serves no attention evidence.
  { canonicalSessionName: "old@r", startupStatus: "ready", latestError: null },
];

it("honours the daemon's needs-input precedence: a served 'no' beats a stale hook; the hook counts only without an answer", async () => {
  const precedence = [
    // Broad attention (missing guidance), the arbitrated answer is no question, and a stale needs_input hook remains.
    { canonicalSessionName: "stale@r", needsAttention: true, arbitratedNeedsInput: false, startupStatus: "ready", latestError: null,
      startedWithoutRequired: ["/seat/AGENTS.md"], agentActivity: { state: "needs_input", reason: "permission_prompt" } },
    // The same stale hook as the only reason: its reason isn't revived either.
    { canonicalSessionName: "staleonly@r", needsAttention: true, arbitratedNeedsInput: false, startupStatus: "ready", latestError: null,
      agentActivity: { state: "needs_input", reason: "permission_prompt" } },
    // No arbitrated answer: the hook decides, with its reason.
    { canonicalSessionName: "hook@r", needsAttention: true, arbitratedNeedsInput: null, startupStatus: "ready", latestError: null,
      agentActivity: { state: "needs_input", reason: "permission_prompt" } },
  ];
  const { client: c } = client({ "/api/ps": { status: 200, data: [{ rigId: "r1", rigName: "r" }] }, "/api/rigs/r1/nodes": { status: 200, data: [...nodes, ...precedence] } });
  const check = await checkSeatAttention(c, ["stale@r", "staleonly@r", "hook@r", "question@r"]);
  expect(check.attention).toEqual([
    { seat: "question@r", reason: "selection_prompt", waitingOnPerson: true },
    { seat: "stale@r", reason: "missing required AGENTS.md", waitingOnPerson: false },
    { seat: "staleonly@r", reason: "reason unavailable", waitingOnPerson: false },
    { seat: "hook@r", reason: "permission_prompt", waitingOnPerson: true },
  ]);
});

it("labels only a served live question as waiting on a person; the broad flag reads 'needs attention' with its reason", async () => {
  const { client: c } = client({ "/api/ps": { status: 200, data: [{ rigId: "r1", rigName: "r" }] }, "/api/rigs/r1/nodes": { status: 200, data: nodes } });
  const check = await checkSeatAttention(c, ["question@r", "guidance@r", "failed@r", "login@r", "fine@r", "old@r"]);
  expect(check.attention).toEqual([
    { seat: "question@r", reason: "selection_prompt", waitingOnPerson: true },
    { seat: "guidance@r", reason: "missing required AGENTS.md", waitingOnPerson: false },
    { seat: "failed@r", reason: "Readiness timeout after 30s — harness did not become interactive: unknown", waitingOnPerson: false },
    { seat: "login@r", reason: LOGIN, waitingOnPerson: false },
  ]);
  expect(check.unknown).toEqual([{ seat: "old@r", why: "the daemon served no attention evidence for it" }]);
  expect(attentionLines(check, "tile")).toEqual([
    "question@r is waiting on a person: selection_prompt. Read it with: rig capture question@r. Only a prompt with no ask is answered in its tile: if its ask (qitem-runner-permission-…) is in your queue, answer that with rig seat decide-permission instead.",
    "guidance@r needs attention: missing required AGENTS.md. Look at it in its tile with: rig capture guidance@r",
    "failed@r needs attention: Readiness timeout after 30s — harness did not become interactive: unknown. Look at it in its tile with: rig capture failed@r",
    `login@r needs attention: ${LOGIN}. Look at it in its tile with: rig capture login@r`,
    "Couldn't check whether old@r needs attention: the daemon served no attention evidence for it.",
  ]);
});

it("an unreadable rig list leaves every seat unknown, not unflagged", async () => {
  const { client: c } = client({ "/api/ps": { status: 503, data: { error: "busy" } } });
  const check = await checkSeatAttention(c, ["a@r", "b@r"]);
  expect(check).toEqual({ attention: [], unknown: [
    { seat: "a@r", why: "the rig list couldn't be read (HTTP 503: busy)" },
    { seat: "b@r", why: "the rig list couldn't be read (HTTP 503: busy)" }] });
  expect(attentionLines(check, "pane")).toEqual(["Couldn't check whether a@r, b@r need attention: the rig list couldn't be read (HTTP 503: busy)."]);
});

it("one rig's failed read keeps the other rig's answers and leaves only its own seats unknown", async () => {
  const { client: c } = client({
    "/api/ps": { status: 200, data: [{ rigId: "a1", rigName: "a" }, { rigId: "b1", rigName: "b" }] },
    "/api/rigs/a1/nodes": { status: 200, data: [{ canonicalSessionName: "x@a", needsAttention: true, startupStatus: "attention_required", latestError: LOGIN }] },
    "/api/rigs/b1/nodes": new Error("socket hang up"),
  });
  const check = await checkSeatAttention(c, ["x@a", "y@b"]);
  expect(check.attention).toEqual([{ seat: "x@a", reason: LOGIN, waitingOnPerson: false }]);
  expect(check.unknown).toEqual([{ seat: "y@b", why: "b's seats couldn't be read (socket hang up)" }]);
});

it("a seat that isn't in this daemon's inventory is unknown, never 'fine'", async () => {
  const { client: c } = client({ "/api/ps": { status: 200, data: [{ rigId: "r1", rigName: "r" }] }, "/api/rigs/r1/nodes": { status: 200, data: [] } });
  const check = await checkSeatAttention(c, ["gone@r", "x@elsewhere"]);
  expect(check.unknown).toEqual([
    { seat: "gone@r", why: "not in r's seats on this daemon" },
    { seat: "x@elsewhere", why: "no rig named elsewhere on this daemon" }]);
});

it("finds attention for a seat whose rig name contains @", async () => {
  const { client: c } = client({
    "/api/ps": { status: 200, data: [{ rigId: "r1", rigName: "team@east" }] },
    "/api/rigs/r1/nodes": { status: 200, data: [
      { canonicalSessionName: "lead@team@east", needsAttention: true, startupStatus: "attention_required", latestError: LOGIN },
    ] },
  });
  expect(await checkSeatAttention(c, ["lead@team@east"])).toEqual({
    attention: [{ seat: "lead@team@east", reason: LOGIN, waitingOnPerson: false }], unknown: [],
  });
});

it("an unreadable kernel status is reported, not read as no held seat", async () => {
  const { client: c } = client({ "/api/kernel/status": { status: 503, data: { error: "kernel_boot_tracker_unavailable" } } });
  expect(await checkKernelAttention(c)).toEqual({ attention: [],
    unknown: [{ seat: "kernel", why: "the kernel status couldn't be read (HTTP 503: kernel_boot_tracker_unavailable)" }] });
});

it("keeps a long unknown list to one bounded line per reason", () => {
  const unknown = ["a", "b", "c", "d", "e", "f", "g"].map(name => ({ seat: `${name}@r`, why: "down" }));
  expect(attentionLines({ attention: [], unknown }, "pane"))
    .toEqual(["Couldn't check whether a@r, b@r, c@r, d@r, e@r and 2 more need attention: down."]);
});

it("a seat waiting on a person names its question, not an older recorded error; the needs-attention order is unchanged", async () => {
  const OLD = "Readiness timeout after 30s — harness did not become interactive: unknown";
  const seats = [
    // A live question, served by the arbitrated answer, on a seat that also carries an older startup error.
    { canonicalSessionName: "asked@r", needsAttention: true, arbitratedNeedsInput: true, startupStatus: "failed", latestError: OLD,
      activityState: { activity: "needs_input", display: "needs input", needsInput: { count: 1, reason: "permission_prompt" }, decidedBy: "hook" } },
    // A live question from the hook alone (no arbitrated answer), with the same older error.
    { canonicalSessionName: "hooked@r", needsAttention: true, arbitratedNeedsInput: null, startupStatus: "failed", latestError: OLD,
      agentActivity: { state: "needs_input", reason: "elicitation_dialog" } },
    // A live question whose reason isn't served: never the older error.
    { canonicalSessionName: "unsaid@r", needsAttention: true, arbitratedNeedsInput: true, startupStatus: "failed", latestError: OLD,
      activityState: { activity: "needs_input", display: "needs input", needsInput: { count: 1, reason: null }, decidedBy: "hook" } },
    // No question: the recorded error still leads.
    { canonicalSessionName: "broad@r", needsAttention: true, arbitratedNeedsInput: false, startupStatus: "failed", latestError: OLD,
      agentActivity: { state: "needs_input", reason: "permission_prompt" } },
  ];
  const { client: c } = client({ "/api/ps": { status: 200, data: [{ rigId: "r1", rigName: "r" }] }, "/api/rigs/r1/nodes": { status: 200, data: seats } });
  const check = await checkSeatAttention(c, ["asked@r", "hooked@r", "unsaid@r", "broad@r"]);
  expect(check.attention).toEqual([
    { seat: "asked@r", reason: "permission_prompt", waitingOnPerson: true },
    { seat: "hooked@r", reason: "elicitation_dialog", waitingOnPerson: true },
    { seat: "unsaid@r", reason: "reason unavailable", waitingOnPerson: true },
    { seat: "broad@r", reason: OLD, waitingOnPerson: false },
  ]);
  expect(attentionLines(check, "tile")[0]).toBe("asked@r is waiting on a person: permission_prompt. Read it with: rig capture asked@r. Only a prompt with no ask is answered in its tile: if its ask (qitem-runner-permission-…) is in your queue, answer that with rig seat decide-permission instead.");
  // `daemon start` and `status` print the same line for the terminal.
  expect(attentionLines(check, "pane")[0]).toBe("asked@r is waiting on a person: permission_prompt. Read it with: rig capture asked@r. Only a prompt with no ask is answered in its terminal: if its ask (qitem-runner-permission-…) is in your queue, answer that with rig seat decide-permission instead.");
});

it("#3571: names a Claude authentication or billing failure the daemon counted, never as a question", async () => {
  const failure = (seat: string, reason: string, rawSubtype: string | null, over: Record<string, unknown> = {}) => ({
    canonicalSessionName: seat, needsAttention: true, arbitratedNeedsInput: false, startupStatus: "ready", latestError: null,
    agentActivity: { state: "unknown", reason, rawEvent: "StopFailure", rawSubtype, stale: false, ...over } });
  const seats = [
    failure("auth@r", "provider_auth_error", "authentication_failed"),
    failure("billing@r", "provider_billing_error", "account_on_hold"),
    // A value that isn't a plain identifier is left out of the line; the typed reason stands alone.
    failure("odd@r", "provider_auth_error", "bad\u001b[31mvalue"),
    // Anything else, a generic provider error or a stale report included, isn't named as one.
    failure("generic@r", "provider_error", "server_error"),
    failure("stale@r", "provider_auth_error", "authentication_failed", { stale: true }),
  ];
  const { client: c } = client({ "/api/ps": { status: 200, data: [{ rigId: "r1", rigName: "r" }] }, "/api/rigs/r1/nodes": { status: 200, data: seats } });
  const check = await checkSeatAttention(c, ["auth@r", "billing@r", "odd@r", "generic@r", "stale@r"]);
  expect(check.attention).toEqual([
    { seat: "auth@r", reason: "provider_auth_error (authentication_failed)", waitingOnPerson: false },
    { seat: "billing@r", reason: "provider_billing_error (account_on_hold)", waitingOnPerson: false },
    { seat: "odd@r", reason: "provider_auth_error", waitingOnPerson: false },
    { seat: "generic@r", reason: "reason unavailable", waitingOnPerson: false },
    { seat: "stale@r", reason: "reason unavailable", waitingOnPerson: false },
  ]);
});

// #5275: the kernel started Claude while its sign-in check couldn't decide. A stored "ready" then says only that a seat started,
// so every Claude seat is read: a recorded sign-in failure needs attention, a finished turn (Stop) shows the sign-in works, and
// anything else stays unconfirmed. A started seat, a typed prompt or a missing attention flag never counts as signed in.
it("#5275: with Claude's sign-in unconfirmed, every Claude seat is checked even when stored ready, and only a finished turn confirms it", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  const hook = (rawEvent: string, over: Record<string, unknown> = {}) =>
    ({ state: rawEvent === "Stop" ? "idle" : "unknown", reason: rawEvent === "Stop" ? "turn_complete" : "provider_auth_error", evidenceSource: "runtime_hook",
      sampledAt: "2026-12-22T19:00:00Z", evidence: null, rawEvent, rawSubtype: rawEvent === "Stop" ? null : "authentication_failed", stale: false, ...over });
  const seat = (name: string, over: Record<string, unknown> = {}) =>
    ({ canonicalSessionName: name, runtime: "claude-code", needsAttention: false, startupStatus: "ready", latestError: null, ...over });
  const status = { kernel_state: "ready", sign_in_unconfirmed: note, agents: [
    { session_name: "advisor-lead@kernel", runtime: "claude-code", startup_status: "ready" },
    { session_name: "operator-agent@kernel", runtime: "claude-code", startup_status: "ready" },
    { session_name: "operator-human@kernel", runtime: "terminal", startup_status: "ready" },
    { session_name: "queue-worker@kernel", runtime: "claude-code", startup_status: "ready" },
    { session_name: "stale-lead@kernel", runtime: "claude-code", startup_status: "ready" },
    { session_name: "fallback-lead@kernel", runtime: "claude-code", startup_status: "ready" },
  ] };
  const { client: c } = client({
    "/api/kernel/status": { status: 200, data: status },
    "/api/ps": { status: 200, data: [{ rigId: "k1", rigName: "kernel" }] },
    "/api/rigs/k1/nodes": { status: 200, data: [
      // An Advisor whose startup prompt sat unsent: no turn ended and nothing flagged it.
      seat("advisor-lead@kernel"),
      // A turn that failed on its sign-in (StopFailure authentication_failed), which the daemon flags.
      seat("operator-agent@kernel", { needsAttention: true, agentActivity: hook("StopFailure") }),
      { canonicalSessionName: "operator-human@kernel", runtime: "terminal", needsAttention: false, startupStatus: "ready", latestError: null },
      // A finished turn: Claude answered it.
      seat("queue-worker@kernel", { agentActivity: hook("Stop") }),
      // A Stop that isn't the current occupant's, or isn't a hook's: no evidence.
      seat("stale-lead@kernel", { agentActivity: hook("Stop", { stale: true }) }),
      seat("fallback-lead@kernel", { agentActivity: hook("Stop", { fallback: true }) }),
    ] },
  });
  const check = await checkKernelAttention(c);
  expect(check.attention).toEqual([{ seat: "operator-agent@kernel", reason: "provider_auth_error (authentication_failed)", waitingOnPerson: false }]);
  expect(check.unknown).toEqual([]);
  expect(check.signIn).toEqual({ note,
    seats: ["advisor-lead@kernel", "operator-agent@kernel", "queue-worker@kernel", "stale-lead@kernel", "fallback-lead@kernel"],
    confirmed: ["queue-worker@kernel"], unconfirmed: ["advisor-lead@kernel", "stale-lead@kernel", "fallback-lead@kernel"],
    signedOut: ["operator-agent@kernel"] });
  expect(kernelSignInConfirmed(check.signIn)).toBe(false);
  expect(attentionLines(check, "pane")).toEqual([
    "operator-agent@kernel needs attention: provider_auth_error (authentication_failed). Look at it with: rig capture operator-agent@kernel",
    "advisor-lead@kernel: Claude sign-in not confirmed. It hasn't finished a turn and has no sign-in failure recorded, so OpenRig can't tell whether it can work. Look at it with: rig capture advisor-lead@kernel",
    "stale-lead@kernel: Claude sign-in not confirmed. It hasn't finished a turn and has no sign-in failure recorded, so OpenRig can't tell whether it can work. Look at it with: rig capture stale-lead@kernel",
    "fallback-lead@kernel: Claude sign-in not confirmed. It hasn't finished a turn and has no sign-in failure recorded, so OpenRig can't tell whether it can work. Look at it with: rig capture fallback-lead@kernel",
    "queue-worker@kernel finished a turn, so its Claude sign-in works.",
    // The fresh launch, for the Claude seat whose turn failed on its sign-in.
    "Claude sign-in failed for operator-agent@kernel. Once Claude's login is in place (a stored login, or CLAUDE_CODE_OAUTH_TOKEN exported in your shell's startup files), start it again in a new terminal. A token exported in your shell's startup files never reaches the old terminal, which rig seat continue, rig seat restart and a daemon restart keep.",
    '  rig seat launch operator-agent@kernel --fresh --stop --reason "Claude sign-in"',
  ]);
});

it("#5275: no recovery line when no Claude seat needs attention, or the kernel's sign-in was confirmed", () => {
  const signIn = { note: "n", seats: ["a@kernel"], confirmed: [], unconfirmed: ["a@kernel"], signedOut: [] };
  expect(attentionLines({ attention: [], unknown: [], signIn }, "pane").join("\n")).not.toContain("rig seat launch");
  // A seat needing attention with no sign-in question in play (the daemon confirmed it): the startup's own reason stands alone.
  expect(attentionLines({ attention: [{ seat: "a@kernel", reason: "held: x", waitingOnPerson: false }], unknown: [] }, "pane").join("\n"))
    .not.toContain("rig seat launch");
});

it("#5275: the sign-in reads confirmed only when every Claude seat finished a turn; a seat it couldn't read keeps it open", async () => {
  const note = "Claude's sign-in wasn't confirmed: `claude auth status` didn't answer within 5 s.";
  const done = (name: string) => ({ canonicalSessionName: name, runtime: "claude-code", needsAttention: false, startupStatus: "ready", latestError: null,
    agentActivity: { state: "idle", reason: "turn_complete", evidenceSource: "runtime_hook", sampledAt: "2026-12-22T19:00:00Z", evidence: null, rawEvent: "Stop", stale: false } });
  const agents = [{ session_name: "a@kernel", runtime: "claude-code", startup_status: "ready" }, { session_name: "b@kernel", runtime: "claude-code", startup_status: "ready" }];
  const all = client({ "/api/kernel/status": { status: 200, data: { kernel_state: "ready", sign_in_unconfirmed: note, agents } },
    "/api/ps": { status: 200, data: [{ rigId: "k1", rigName: "kernel" }] }, "/api/rigs/k1/nodes": { status: 200, data: [done("a@kernel"), done("b@kernel")] } });
  expect(kernelSignInConfirmed((await checkKernelAttention(all.client)).signIn)).toBe(true);
  const missing = client({ "/api/kernel/status": { status: 200, data: { kernel_state: "ready", sign_in_unconfirmed: note, agents } },
    "/api/ps": { status: 200, data: [{ rigId: "k1", rigName: "kernel" }] }, "/api/rigs/k1/nodes": { status: 200, data: [done("a@kernel")] } });
  const open = await checkKernelAttention(missing.client);
  expect(open.unknown).toEqual([{ seat: "b@kernel", why: "not in kernel's seats on this daemon" }]);
  expect(kernelSignInConfirmed(open.signIn)).toBe(false);
  // No Claude seat listed: nothing confirms it.
  const none = client({ "/api/kernel/status": { status: 200, data: { kernel_state: "ready", sign_in_unconfirmed: note, agents: [] } } });
  const empty = await checkKernelAttention(none.client);
  expect(empty).toEqual({ attention: [], unknown: [], signIn: { note, seats: [], confirmed: [], unconfirmed: [], signedOut: [] } });
  expect(kernelSignInConfirmed(empty.signIn)).toBe(false);
});

it("a ready kernel whose sign-in the daemon confirmed reads no seats", async () => {
  const { get, client: c } = client({ "/api/kernel/status": { status: 200, data: { kernel_state: "ready",
    agents: [{ session_name: "a@kernel", runtime: "claude-code", startup_status: "ready" }] } } });
  expect(await checkKernelAttention(c)).toEqual({ attention: [], unknown: [] });
  expect(get).toHaveBeenCalledTimes(1);
});

// #5275: a few minutes after a turn the Stop ages out and the row serves the pane's idle with no rawEvent. The
// daemon's finishedTurnAt keeps the finished turn as evidence, so a working kernel doesn't flip back to "can't tell".
it("#5275: a seat that idled after a signed-in turn stays confirmed by the daemon's finishedTurnAt; null or missing stays unconfirmed", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  const paneIdle = { state: "idle", reason: "idle_prompt", evidenceSource: "pane_heuristic", sampledAt: "2026-12-22T20:19:31Z", evidence: null };
  const seat = (name: string, over: Record<string, unknown>) =>
    ({ canonicalSessionName: name, runtime: "claude-code", needsAttention: false, startupStatus: "ready", latestError: null, agentActivity: paneIdle, ...over });
  const agents = ["idled", "never", "older"].map(name => ({ session_name: `${name}@kernel`, runtime: "claude-code", startup_status: "ready" }));
  const { client: c } = client({
    "/api/kernel/status": { status: 200, data: { kernel_state: "ready", sign_in_unconfirmed: note, agents } },
    "/api/ps": { status: 200, data: [{ rigId: "k1", rigName: "kernel" }] },
    "/api/rigs/k1/nodes": { status: 200, data: [
      seat("idled@kernel", { finishedTurnAt: "2026-12-22T20:16:02Z" }),
      // No finished turn the daemon could find (none yet, a later sign-in failure, or another occupant's).
      seat("never@kernel", { finishedTurnAt: null }),
      // An older daemon that serves no finishedTurnAt.
      seat("older@kernel", {}),
    ] },
  });
  const check = await checkKernelAttention(c);
  expect(check.signIn).toMatchObject({ confirmed: ["idled@kernel"], unconfirmed: ["never@kernel", "older@kernel"] });
  expect(kernelSignInConfirmed(check.signIn)).toBe(false);
});

// #5275: the fresh launch replaces a seat's conversation and recovers only a seat that started without a login, so it is offered only
// for a seat whose turn failed on its Claude sign-in. A question, a held message, a billing failure or a startup error keeps its own
// guidance, even while the kernel's sign-in is unconfirmed.
it("#5275: the fresh-launch command is offered only for a Claude seat whose turn failed on its sign-in", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  const failed = (error: string, reason: string) => ({ state: "unknown", reason, evidenceSource: "runtime_hook", sampledAt: "2026-12-22T19:00:00Z",
    evidence: null, rawEvent: "StopFailure", rawSubtype: error, stale: false });
  const seat = (name: string, over: Record<string, unknown>) =>
    ({ canonicalSessionName: name, runtime: "claude-code", needsAttention: true, startupStatus: "ready", latestError: null, ...over });
  const names = ["asked", "billing", "held", "startup", "signedout"].map(name => `${name}@kernel`);
  const { client: c } = client({
    "/api/kernel/status": { status: 200, data: { kernel_state: "ready", sign_in_unconfirmed: note,
      agents: names.map(session_name => ({ session_name, runtime: "claude-code", startup_status: "ready" })) } },
    "/api/ps": { status: 200, data: [{ rigId: "k1", rigName: "kernel" }] },
    "/api/rigs/k1/nodes": { status: 200, data: [
      seat("asked@kernel", { arbitratedNeedsInput: true,
        activityState: { activity: "needs_input", display: "needs input", needsInput: { count: 1, reason: "permission_prompt" }, decidedBy: "hook" } }),
      seat("billing@kernel", { agentActivity: failed("billing_error", "provider_billing_error") }),
      seat("held@kernel", { heldReason: "awaiting-decision" }),
      seat("startup@kernel", { startupStatus: "failed", latestError: "Readiness timeout after 30s — harness did not become interactive: unknown" }),
      seat("signedout@kernel", { agentActivity: failed("authentication_failed", "provider_auth_error") }),
    ] },
  });
  const check = await checkKernelAttention(c);
  expect(check.attention.map(({ seat }) => seat)).toEqual(names);
  // The behaviour first: one launch command, for the seat whose sign-in failed, and none for the other four.
  const launches = attentionLines(check, "pane").filter(line => line.includes("rig seat launch"));
  expect(launches).toEqual(['  rig seat launch signedout@kernel --fresh --stop --reason "Claude sign-in"']);
  expect(check.signIn?.signedOut).toEqual(["signedout@kernel"]);
  expect(attentionLines(check, "pane")).toContain("Claude sign-in failed for signedout@kernel. Once Claude's login is in place (a stored login, or CLAUDE_CODE_OAUTH_TOKEN exported in your shell's startup files), start it again in a new terminal. A token exported in your shell's startup files never reaches the old terminal, which rig seat continue, rig seat restart and a daemon restart keep.");
});

// #5275: a seat whose startup turn failed on its Claude sign-in carries the startup's own recorded error too, which says to continue
// the seat. Continuing keeps its old terminal, which a token exported in the shell's startup files since never reaches, so while the
// kernel's sign-in is unconfirmed that seat's
// reason is the sign-in failure and its one recovery is the fresh launch. A startup that stopped for another reason keeps its
// continue advice.
it("#5275: a seat whose sign-in failed gets only the fresh launch, not the startup's continue advice; another startup stop keeps it", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  const owed = (seat: string, why: string) =>
    `Startup requires attention: ${why}. The startup context is still owed.; After resolving it in ${seat}, run: rig seat continue '${seat}'`;
  const authFailure = { state: "unknown", reason: "provider_auth_error", evidenceSource: "runtime_hook", sampledAt: "2026-12-22T19:00:00Z",
    evidence: null, rawEvent: "StopFailure", rawSubtype: "authentication_failed", stale: false };
  const { client: c } = client({
    "/api/kernel/status": { status: 200, data: { kernel_state: "ready", sign_in_unconfirmed: note, agents: [
      { session_name: "worker@kernel", runtime: "claude-code", startup_status: "attention_required" },
      { session_name: "trust@kernel", runtime: "claude-code", startup_status: "attention_required" } ] } },
    "/api/ps": { status: 200, data: [{ rigId: "k1", rigName: "kernel" }] },
    "/api/rigs/k1/nodes": { status: 200, data: [
      { canonicalSessionName: "worker@kernel", runtime: "claude-code", needsAttention: true, startupStatus: "attention_required",
        latestError: owed("worker@kernel", "Not logged in · Please run /login"), agentActivity: authFailure },
      { canonicalSessionName: "trust@kernel", runtime: "claude-code", needsAttention: true, startupStatus: "attention_required",
        latestError: owed("trust@kernel", "the workspace trust dialog is open") },
    ] },
  });
  const check = await checkKernelAttention(c);
  // The structured result, as rig status --json and rig start --json carry it.
  expect(check.attention).toEqual([
    { seat: "worker@kernel", reason: "provider_auth_error (authentication_failed)", waitingOnPerson: false },
    { seat: "trust@kernel", reason: owed("trust@kernel", "the workspace trust dialog is open"), waitingOnPerson: false },
  ]);
  expect(check.signIn?.signedOut).toEqual(["worker@kernel"]);
  // The rendered advice: no continue instruction for the signed-out seat, the fresh launch for it alone.
  const lines = attentionLines(check, "pane");
  const text = lines.join("\n");
  expect(text).not.toContain("rig seat continue 'worker@kernel'");
  expect(text).toContain("rig seat continue 'trust@kernel'");
  expect(lines.filter(line => line.includes("rig seat launch"))).toEqual(['  rig seat launch worker@kernel --fresh --stop --reason "Claude sign-in"']);
});

// A kernel boot whose queue worker's startup turn failed on its Claude sign-in records this error, and the kernel's detail
// carries it too: its advice to continue the seat contradicts the seat's one recovery, the fresh launch.
const STARTUP_SIGN_IN_FAILED = "Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context. "
  + "Continuing delivers the whole startup again, the refused turn included.; "
  + "After resolving it in queue-worker@kernel, run: rig seat continue 'queue-worker@kernel'";

it("#5275: the kernel's error drops its continue advice for a seat whose sign-in failed, and keeps another seat's", () => {
  expect(withoutContinueAdvice(STARTUP_SIGN_IN_FAILED, ["queue-worker@kernel"]))
    .toBe("Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context.");
  // Another seat's startup stop keeps its own continue advice, and so the note on what continuing delivers.
  const trust = "After resolving it in trust@kernel, run: rig seat continue 'trust@kernel'";
  expect(withoutContinueAdvice(`${STARTUP_SIGN_IN_FAILED}; ${trust}`, ["queue-worker@kernel"])).toBe(
    "Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context. "
    + `Continuing delivers the whole startup again, the refused turn included.; ${trust}`);
  // With no seat whose sign-in failed, the error is unchanged.
  expect(withoutContinueAdvice(STARTUP_SIGN_IN_FAILED, [])).toBe(STARTUP_SIGN_IN_FAILED);
});

it("#5275: rig ps shows a kernel seat whose sign-in failed with that failure and its fresh launch, only while the sign-in is unconfirmed", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  const authFailure = { state: "unknown", reason: "provider_auth_error", evidenceSource: "runtime_hook", sampledAt: "2026-12-22T23:00:00Z",
    evidence: null, rawEvent: "StopFailure", rawSubtype: "authentication_failed", stale: false };
  const worker = { canonicalSessionName: "queue-worker@kernel", rigName: "kernel", runtime: "claude-code", needsAttention: true,
    startupStatus: "attention_required", latestError: STARTUP_SIGN_IN_FAILED, agentActivity: authFailure };
  // A seat in another rig with the same failure and advice isn't the kernel's, so it keeps its recorded error.
  const elsewhere = { ...worker, canonicalSessionName: "builder@work", rigName: "work",
    latestError: STARTUP_SIGN_IN_FAILED.replaceAll("queue-worker@kernel", "builder@work") };
  const status = (data: Record<string, unknown>) => ({ "/api/kernel/status": { status: 200, data: { kernel_state: "bootstrap_failed", agents: [
    { session_name: "queue-worker@kernel", runtime: "claude-code", startup_status: "attention_required" },
    { session_name: "operator-human@kernel", runtime: "terminal", startup_status: "ready" } ], ...data } } });

  const { client: unconfirmed } = client(status({ sign_in_unconfirmed: note }));
  const shown = await withKernelSignInRecovery(unconfirmed, [worker, elsewhere] as never);
  expect([...shown.signedOut]).toEqual(["queue-worker@kernel"]);
  expect(shown.nodes[0]!.latestError).toBe("provider_auth_error (authentication_failed). Claude sign-in failed for queue-worker@kernel. "
    + "Once Claude's login is in place (a stored login, or CLAUDE_CODE_OAUTH_TOKEN exported in your shell's startup files), start it again "
    + "in a new terminal. A token exported in your shell's startup files never reaches the old terminal, which rig seat continue, rig seat restart and a daemon restart keep. "
    + 'Start it with: rig seat launch queue-worker@kernel --fresh --stop --reason "Claude sign-in"');
  expect(shown.nodes[1]).toBe(elsewhere);

  // A kernel whose sign-in was confirmed, or a status that can't be read, leaves every seat as recorded.
  for (const routes of [status({}), { "/api/kernel/status": { status: 503, data: { error: "busy" } } }, { "/api/kernel/status": new Error("socket hang up") }]) {
    const { client: c } = client(routes as Record<string, Reply>);
    const kept = await withKernelSignInRecovery(c, [worker] as never);
    expect(kept.nodes[0]).toBe(worker);
    expect(kept.signedOut.size).toBe(0);
  }

  // With no listed seat it could apply to (a live question keeps its own reason), the kernel's status isn't read.
  const { get, client: quiet } = client(status({ sign_in_unconfirmed: note }));
  const asking = { ...worker, arbitratedNeedsInput: true,
    activityState: { activity: "needs_input", display: "needs input", needsInput: { count: 1, reason: "selection_prompt" }, decidedBy: "pane" } };
  await withKernelSignInRecovery(quiet, [asking, { ...worker, latestError: "Readiness timeout after 30s" }] as never);
  expect(get).not.toHaveBeenCalled();
});

it("#5275: a check whose caller passed no sign-in reads the kernel's itself, so a seat whose sign-in failed gets only the fresh launch", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  const worker = { canonicalSessionName: "queue-worker@kernel", runtime: "claude-code", needsAttention: true, startupStatus: "attention_required",
    latestError: STARTUP_SIGN_IN_FAILED, agentActivity: { state: "unknown", reason: "provider_auth_error", evidenceSource: "runtime_hook",
      sampledAt: "2026-12-22T23:00:00Z", evidence: null, rawEvent: "StopFailure", rawSubtype: "authentication_failed", stale: false } };
  const trustError = "Startup requires attention: the workspace trust dialog is open.; After resolving it in trust@kernel, run: rig seat continue 'trust@kernel'";
  const trust = { canonicalSessionName: "trust@kernel", runtime: "claude-code", needsAttention: true, startupStatus: "attention_required", latestError: trustError };
  const agents = [{ session_name: "queue-worker@kernel", runtime: "claude-code", startup_status: "attention_required" },
    { session_name: "trust@kernel", runtime: "claude-code", startup_status: "attention_required" }];
  const routes = (status: Reply) => ({ "/api/ps": { status: 200, data: [{ rigId: "k1", rigName: "kernel" }] },
    "/api/rigs/k1/nodes": { status: 200, data: [worker, trust] }, "/api/kernel/status": status });

  // As rig terminal open asks: no sign-in passed, and the kernel's sign-in is unconfirmed.
  const { get, client: c } = client(routes({ status: 200, data: { kernel_state: "bootstrap_failed", sign_in_unconfirmed: note, agents } }));
  const check = await checkSeatAttention(c, ["queue-worker@kernel", "trust@kernel"]);
  expect(check.attention).toEqual([
    { seat: "queue-worker@kernel", reason: "provider_auth_error (authentication_failed)", waitingOnPerson: false },
    { seat: "trust@kernel", reason: trustError, waitingOnPerson: false },
  ]);
  // Only the sign-in failure is sorted: the caller didn't ask which seats are confirmed.
  expect(check.signIn).toEqual({ note, seats: ["queue-worker@kernel", "trust@kernel"], confirmed: [], unconfirmed: [], signedOut: ["queue-worker@kernel"] });
  const text = attentionLines(check, "tile").join("\n");
  expect(text).not.toContain("rig seat continue 'queue-worker@kernel'");
  expect(text).toContain("rig seat continue 'trust@kernel'");
  expect(text).toContain('rig seat launch queue-worker@kernel --fresh --stop --reason "Claude sign-in"');
  expect(get.mock.calls.filter(([url]) => url === "/api/kernel/status")).toHaveLength(1);

  // A kernel whose sign-in was confirmed: the recorded error and its continue advice stay, and nothing is offered.
  const { client: confirmed } = client(routes({ status: 200, data: { kernel_state: "bootstrap_failed", agents } }));
  const kept = await checkSeatAttention(confirmed, ["queue-worker@kernel"]);
  expect(kept.attention).toEqual([{ seat: "queue-worker@kernel", reason: STARTUP_SIGN_IN_FAILED, waitingOnPerson: false }]);
  expect(kept.signIn).toBeUndefined();

  // The kernel's own check, which has read the status already, doesn't read it again for its seats.
  const { get: once, client: kernel } = client(routes({ status: 200, data: { kernel_state: "partial_ready", agents } }));
  expect((await checkKernelAttention(kernel)).attention[0]!.reason).toBe(STARTUP_SIGN_IN_FAILED);
  expect(once.mock.calls.filter(([url]) => url === "/api/kernel/status")).toHaveLength(1);
});

// #5275: after a reboot, the kernel's restore resumes each Claude seat's conversation in a new terminal. A seat whose resumed
// conversation's latest reply is Claude's login refusal records the error below (as a restored kernel served it), which says to run
// /login in the seat. While the kernel's sign-in is unconfirmed, that seat gets the first boot's recovery, the fresh launch, instead.
// The error is the daemon's own message, so a change to its wording shows here.
const RESUMED_REFUSAL = `Harness launch requires attention: ${claudeResumeSignInMessage({ loginRefusal: { message: "Not logged in · Please run /login", row: "response" } })}`;
const REFUSAL = "The resumed Claude conversation's latest reply is Claude's login refusal (\"Not logged in · Please run /login\")";
const restored = (name: string, over: Record<string, unknown> = {}) => ({ canonicalSessionName: name, rigName: "kernel", runtime: "claude-code",
  needsAttention: true, startupStatus: "attention_required", latestError: RESUMED_REFUSAL, finishedTurnAt: null,
  agentActivity: { state: "unknown", reason: "session_start_observed", evidenceSource: "runtime_hook", rawEvent: "SessionStart", stale: false }, ...over });
const restoredKernel = (data: Record<string, unknown>, nodes: unknown[]) => ({
  "/api/kernel/status": { status: 200, data: { kernel_state: "partial_ready", existing_restore: "finished", agents: [
    { session_name: "queue-worker@kernel", runtime: "claude-code", startup_status: "attention_required" },
    { session_name: "advisor-lead@kernel", runtime: "claude-code", startup_status: "attention_required" },
    { session_name: "operator-human@kernel", runtime: "terminal", startup_status: "ready" } ], ...data } },
  "/api/ps": { status: 200, data: [{ rigId: "k1", rigName: "kernel" }] },
  "/api/rigs/k1/nodes": { status: 200, data: nodes },
});

it("#5275: a restored seat whose resumed conversation ends in Claude's login refusal gets the fresh launch, not /login in the seat", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  // A seat that answered a turn since its resume: the refusal is old, so it keeps its recorded error and gets no fresh launch.
  const answered = restored("advisor-lead@kernel", { finishedTurnAt: "2026-12-24T10:20:00Z" });
  const { client: c } = client(restoredKernel({ sign_in_unconfirmed: note }, [restored("queue-worker@kernel"), answered]));
  const check = await checkKernelAttention(c);
  expect(check.attention).toEqual([
    { seat: "queue-worker@kernel", reason: REFUSAL, waitingOnPerson: false },
    { seat: "advisor-lead@kernel", reason: RESUMED_REFUSAL, waitingOnPerson: false },
  ]);
  expect(check.signIn?.signedOut).toEqual(["queue-worker@kernel"]);
  const lines = attentionLines(check, "pane");
  expect(lines.filter(line => line.includes("rig seat launch"))).toEqual(['  rig seat launch queue-worker@kernel --fresh --stop --reason "Claude sign-in"']);
  expect(lines[0]).toBe(`queue-worker@kernel needs attention: ${REFUSAL}. Look at it with: rig capture queue-worker@kernel`);
  expect(lines).toContain("Claude sign-in failed for queue-worker@kernel. Once Claude's login is in place (a stored login, or CLAUDE_CODE_OAUTH_TOKEN exported in your shell's startup files), start it again in a new terminal. A token exported in your shell's startup files never reaches the old terminal, which rig seat continue, rig seat restart and a daemon restart keep.");

  // A kernel whose sign-in was confirmed: the seat keeps its recorded error and its /login step, and nothing is offered.
  const { client: confirmed } = client(restoredKernel({}, [restored("queue-worker@kernel")]));
  const kept = await checkKernelAttention(confirmed);
  expect(kept.attention).toEqual([{ seat: "queue-worker@kernel", reason: RESUMED_REFUSAL, waitingOnPerson: false }]);
  expect(attentionLines(kept, "pane").join("\n")).not.toContain("rig seat launch");
});

it("#5275: rig ps shows a restored seat's login refusal with the fresh launch while the kernel's sign-in is unconfirmed, and as recorded otherwise", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  const worker = restored("queue-worker@kernel");
  const { client: c } = client(restoredKernel({ sign_in_unconfirmed: note }, []));
  const shown = await withKernelSignInRecovery(c, [worker] as never);
  expect([...shown.signedOut]).toEqual(["queue-worker@kernel"]);
  expect(shown.nodes[0]!.latestError).toBe(`${REFUSAL}. Claude sign-in failed for queue-worker@kernel. `
    + "Once Claude's login is in place (a stored login, or CLAUDE_CODE_OAUTH_TOKEN exported in your shell's startup files), start it again "
    + "in a new terminal. A token exported in your shell's startup files never reaches the old terminal, which rig seat continue, rig seat restart and a daemon restart keep. "
    + 'Start it with: rig seat launch queue-worker@kernel --fresh --stop --reason "Claude sign-in"');
  expect(shown.nodes[0]!.latestError).not.toContain("run /login there");

  const { client: confirmed } = client(restoredKernel({}, []));
  const kept = await withKernelSignInRecovery(confirmed, [worker] as never);
  expect(kept.nodes[0]).toBe(worker);
  expect(kept.signedOut.size).toBe(0);
});
