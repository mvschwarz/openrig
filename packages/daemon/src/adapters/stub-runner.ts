// OPR.0.5.1.1 — the pane-hosted stub-runner (A5 / ContextMonitor settlement).
//
// A Pi-shaped node-script runner: the stub adapter types `node <thisEntry> …` into
// the seat's tmux pane; this process persists the readiness sidecar the daemon polls
// and prints the READY marker, then idles as the pane's live foreground process (so
// the adapter's hasSession/atShell liveness cross-checks see a running seat). A
// self-invocation guard keeps the module import-safe: nothing runs unless this file
// is the process entry.
//
// Step-4 scope: come up + persist readiness + honest exit. The four seeded behaviors
// {compaction, slow_output, mid_turn_death, restore} and the ctx% context sidecar are
// later increments (A5 items 5-8) — deliberately NOT simulated here yet.

import nodeFs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatDaemonHostForUrl } from "./daemon-url.js";
import { resolveRunnerHome } from "./runner-home.js";
import {
  stubSeatSidecarPath,
  stubSeatScriptPath,
  STUB_RUNNER_READY_MARKER,
  STUB_RUNNER_EXIT_MARKER,
  STUB_RUNNER_ERROR_MARKER,
  type StubRunnerState,
} from "./stub-runner-protocol.js";
import { parseStubScript, DEFAULT_STUB_SCRIPT, type StubScript } from "./stub-script.js";
import { fireCompaction, type CompactionResult } from "./stub-compaction.js";
import { fireRefocus, type StubRefocusResult } from "./stub-refocus.js";
import { fireRestore, type RestoreResult } from "./stub-restore.js";

export interface StubRunnerArgs {
  sessionName: string;
  cwd: string;
  launchId: string;
  posture: "floor" | "full_bypass" | "auto";
  resumeToken?: string;
}

/** Parse the runner argv (the flags buildStubRunnerCommand emits). Pure. */
export function parseStubRunnerArgs(argv: string[]): StubRunnerArgs {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };
  const sessionName = get("--session-name");
  const cwd = get("--cwd");
  const launchId = get("--launch-id");
  const postureRaw = get("--posture");
  if (!sessionName) throw new Error("stub-runner: --session-name is required");
  if (!cwd) throw new Error("stub-runner: --cwd is required");
  if (!launchId) throw new Error("stub-runner: --launch-id is required");
  const posture = postureRaw === "full_bypass" ? "full_bypass" : "floor";
  return { sessionName, cwd, launchId, posture, resumeToken: get("--session") };
}

function writeSidecar(cwd: string, state: StubRunnerState): void {
  const sidecarPath = stubSeatSidecarPath(cwd);
  nodeFs.mkdirSync(nodePath.dirname(sidecarPath), { recursive: true });
  // Atomic replace: write a temp sibling then rename, so a poller never reads a
  // half-written sidecar (a torn read would misreport readiness).
  const tmp = `${sidecarPath}.${process.pid}.tmp`;
  nodeFs.writeFileSync(tmp, JSON.stringify(state), "utf-8");
  nodeFs.renameSync(tmp, sidecarPath);
}

// ── Script-execution seam (mirror pi-runner's RunnerIo) ─────────────────────
// The runner drives a script against injected effects so the dispatch loop unit-
// tests hermetically. R1 wires the compaction behavior; postActivity (the event
// POST) is a later increment (R2). now() honors the same injected clock (PRD §5).

export interface StubRunnerIO {
  /** Print one line to the seat's pane. */
  mirrorLine(line: string): void;
  /** Fire the REAL precompact seam (arch R3: TRIGGER, never fabricate) and return
   *  the seat-keyed restore-pending marker it wrote. */
  fireCompaction(): CompactionResult;
  /** Fire the REAL restore reader (compaction-restore-bridge.cjs) — arch R3: TRIGGER,
   *  never fabricate — and return the injected restore directive it delivered (or a
   *  delivered=false no-op when there is no pending marker to deliver). */
  fireRestore(): RestoreResult;
  fireRefocus?(): StubRefocusResult;
  /** Fire-and-forget POST of a canonical activity event to /api/activity/hooks. */
  postActivity(payload: Record<string, unknown>): void;
  /** Kill the seat MID-TURN (mid_turn_death): record the exited sidecar + EXIT marker,
   *  then terminate the process. The real runner never returns from this. */
  die(code: number): void;
  /** Injectable clock (OPENRIG_TEST_CLOCK_NOW when set, real wall-clock otherwise). */
  now(): string;
}

/** mid_turn_death's exit code — 128+SIGKILL(9), the conventional "process killed" code,
 *  evoking a seat struck down mid-turn. Deterministic + distinct from the error paths. */
export const STUB_MID_TURN_DEATH_EXIT_CODE = 137;

/** The seat's activity identity (mirror pi-runner). runtime is always "stub". */
export interface StubActivityIdentity {
  sessionName: string;
  nodeId?: string;
}

/** Build a canonical /api/activity/hooks payload — the SAME field shape the real
 *  runtimes POST ({runtime, sessionName, nodeId, hookEvent, subtype?, occurredAt}),
 *  so the stub's events drive agent-activity-store state identically. */
export function stubActivityPayload(
  identity: StubActivityIdentity,
  hookEvent: string,
  subtype: string | null,
  occurredAt: string,
): Record<string, unknown> {
  return {
    sessionName: identity.sessionName,
    nodeId: identity.nodeId ?? null,
    runtime: "stub",
    hookEvent,
    subtype,
    occurredAt,
  };
}

/** slow_output's fixed chunk count — the "scripted rate" as a deterministic multi-part
 *  pane sequence (no wall-clock, no new leak-vector pacer var). */
export const SLOW_OUTPUT_CHUNKS = 3;

/** Execute a stub behavior script step-by-step against the injected IO seam. Pure
 *  dispatch — no filesystem/clock of its own — so a fake IO drives it hermetically.
 *  A script is ONE turn: it opens with a UserPromptSubmit activity (running) and
 *  closes with Stop (idle) — the observable state transition the 51-02 scenario
 *  harness reads. `say` mirrors its text; `emit compaction` fires the real seam; a
 *  not-yet-wired behavior mirrors an HONEST deferral (never a silent no-op). */
export function executeStubScript(script: StubScript, io: StubRunnerIO, identity: StubActivityIdentity): void {
  io.postActivity(stubActivityPayload(identity, "UserPromptSubmit", null, io.now()));
  for (const step of script.steps) {
    if (step.kind === "say") {
      io.mirrorLine(step.text);
      continue;
    }
    // step.kind === "emit"
    if (step.behavior === "compaction") {
      const { markerPath } = io.fireCompaction();
      io.mirrorLine(`[stub] compaction fired — restore-pending marker ${markerPath}`);
      continue;
    }
    if (step.behavior === "slow_output") {
      // "paced output at the scripted rate" (PRD §4.2) realized DETERMINISTICALLY as a
      // fixed multi-part chunk sequence — no wall-clock/real delay (§5), no new leak-vector
      // pacer var. The scenario verb set (match/contains/equals) has no temporal assertion,
      // so chunked multi-part pane output IS the assertable "paced" observable (orch ruling
      // 2026-08-06). Real temporal pacing would return only as a future grammar extension.
      for (let i = 1; i <= SLOW_OUTPUT_CHUNKS; i++) {
        io.mirrorLine(`[stub] slow_output chunk ${i}/${SLOW_OUTPUT_CHUNKS}`);
      }
      continue;
    }
    if (step.behavior === "mid_turn_death") {
      // The seat dies MID-TURN: emit a partial-turn line, then die. `return` halts the
      // loop BEFORE the trailing Stop — so hooks CEASE (UserPromptSubmit fired, no Stop),
      // the production-identical signature of a turn that never completed. The real
      // runner's die() exits the process here, so nothing after this runs either way.
      io.mirrorLine("[stub] mid_turn_death — dying mid-turn; hooks cease");
      io.die(STUB_MID_TURN_DEATH_EXIT_CODE);
      return;
    }
    if (step.behavior === "restore") {
      // Fire the REAL restore reader (compaction-restore-bridge.cjs): it reads THIS seat's
      // keyed restore-pending marker (written by a prior `emit compaction`), injects ONE
      // additionalContext restore directive, and stamps the marker deliveredAt/deliveryCount
      // (one-shot). The runner mirrors the delivered directive verbatim (observable + honest
      // — the real injected context, never a fabricated one). A restore with no pending
      // marker legitimately no-ops; the runner says so out loud rather than silently drop it.
      const { additionalContext, delivered } = io.fireRestore();
      if (delivered && additionalContext) {
        io.mirrorLine("[stub] restore delivered — injected restore directive:");
        io.mirrorLine(additionalContext);
      } else {
        io.mirrorLine("[stub] restore fired — no pending restore marker to deliver");
      }
      continue;
    }
    if (step.behavior === "refocus") {
      if (!io.fireRefocus) throw new Error("stub refocus IO is not bound");
      io.mirrorLine(io.fireRefocus().additionalContext);
      continue;
    }
    // All declared behaviors are wired above; step.behavior is `never` here. A value
    // outside the closed STUB_BEHAVIORS union can only reach the executor by bypassing
    // parseStubScript — a programming error. Fail LOUDLY, never a silent no-op.
    throw new Error(
      `[stub] unknown behavior '${(step as { behavior: string }).behavior}' — not in the stub repertoire`,
    );
  }
  io.postActivity(stubActivityPayload(identity, "Stop", null, io.now()));
}

/** Model only the recorded submitted-line distinction, not Claude's editor or a universal threshold. */
export function submitStubInput(line: string, io: Pick<StubRunnerIO, "mirrorLine"> & {
  fireCompaction(instruction: string): CompactionResult;
}, pasteCollapseChars: number): "compaction" | "message" {
  if (/^\/compact(?:\s|$)/.test(line) && line.length <= pasteCollapseChars) {
    io.fireCompaction(line.slice("/compact".length).trim());
    return "compaction";
  }
  io.mirrorLine(line.length > pasteCollapseChars ? "[Pasted text #1 +1 lines]" : line);
  return "message";
}

/** Resolve the seat's behavior script: the scenario-resolved script at
 *  <cwd>/.openrig/stub/script.json when present, else the built-in default. A
 *  malformed scenario script fails LOUDLY (parseStubScript throws) — never a silent
 *  fallback to the default that would mask a broken scenario. */
export function resolveStubScript(
  cwd: string,
  fsLike: { readFile(p: string): string; exists(p: string): boolean },
): StubScript {
  const scriptPath = stubSeatScriptPath(cwd);
  if (!fsLike.exists(scriptPath)) return DEFAULT_STUB_SCRIPT;
  return parseStubScript(fsLike.readFile(scriptPath));
}

/** Build the stub seat's OWN session transcript (a real JSONL) from its script. The
 *  compaction seam MUST compact this, never a foreign transcript: restore-from-jsonl's
 *  findLatestJsonl falls back to ~/.claude/projects, so without an explicit own
 *  transcript the stub would non-deterministically compact whatever latest transcript
 *  exists on the box. Authoring + passing this is what makes the compaction honest
 *  (the stub compacts its scripted conversation) and deterministic. */
export function buildStubTranscript(
  script: StubScript,
  ctx: { sessionName: string; cwd: string; sessionId: string },
): string {
  const lines: string[] = [];
  const push = (role: "user" | "assistant", content: string) =>
    lines.push(JSON.stringify({
      sessionId: ctx.sessionId, sessionName: ctx.sessionName, cwd: ctx.cwd, message: { role, content },
    }));
  push("user", `[stub] scenario prompt for ${ctx.sessionName}`);
  for (const step of script.steps) {
    if (step.kind === "say") push("assistant", step.text);
  }
  // Guarantee ≥1 assistant turn (analyze needs content) even for an emit-only script.
  if (lines.length <= 1) push("assistant", "[stub] scripted reply");
  return `${lines.join("\n")}\n`;
}

/** Resolve the shipped precompact-hook.mjs the compaction behavior fires. An env
 *  override (OPENRIG_STUB_PRECOMPACT_HOOK) wins for hermetic tests; otherwise the
 *  packaged asset relative to this entry — the SAME relative path from src/adapters
 *  (tsx) and dist/adapters (compiled), matching the daemon's asset-resolution idiom. */
export function resolveStubHookScriptPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OPENRIG_STUB_PRECOMPACT_HOOK;
  if (typeof override === "string" && override.trim().length > 0) return override;
  return nodePath.resolve(
    import.meta.dirname,
    "../../assets/plugins/openrig-core/skills/claude-compaction-restore/scripts/precompact-hook.mjs",
  );
}

/** Resolve the shipped compaction-restore-bridge.cjs the restore behavior fires. An env
 *  override (OPENRIG_STUB_RESTORE_BRIDGE) wins for hermetic tests; otherwise the packaged
 *  asset relative to this entry — the SAME relative path from src/adapters (tsx) and
 *  dist/adapters (compiled), matching the daemon's asset-resolution idiom. */
export function resolveStubRestoreBridgePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OPENRIG_STUB_RESTORE_BRIDGE;
  if (typeof override === "string" && override.trim().length > 0) return override;
  return nodePath.resolve(
    import.meta.dirname,
    "../../assets/plugins/openrig-core/hooks/scripts/compaction-restore-bridge.cjs",
  );
}

/** Resolve the daemon's activity endpoint (mirror pi-runner): env first
 *  (OPENRIG_URL + OPENRIG_ACTIVITY_HOOK_TOKEN, or OPENRIG_HOST:OPENRIG_PORT), then
 *  the <OPENRIG_HOME>/activity-endpoint.json fallback. Returns null when neither is
 *  available — activity POSTs then no-op (the sidecar + pane still work). */
export function resolveStubActivityEndpoint(env: NodeJS.ProcessEnv): { baseUrl: string; token: string } | null {
  let baseUrl = env.OPENRIG_URL?.trim() || null;
  let token = env.OPENRIG_ACTIVITY_HOOK_TOKEN?.trim() || null;
  if (!baseUrl && env.OPENRIG_PORT) {
    const rawHost = env.OPENRIG_HOST?.trim() || "127.0.0.1";
    baseUrl = `http://${formatDaemonHostForUrl(rawHost)}:${env.OPENRIG_PORT.trim()}`;
  }
  if (!baseUrl || !token) {
    try {
      const home = resolveRunnerHome(env);
      const parsed = JSON.parse(nodeFs.readFileSync(nodePath.join(home, "activity-endpoint.json"), "utf8"));
      if (!baseUrl && typeof parsed.baseUrl === "string") baseUrl = parsed.baseUrl;
      if (!token && typeof parsed.token === "string") token = parsed.token;
    } catch {
      // absent/malformed — activity POSTs no-op; the sidecar + mirror still work.
    }
  }
  return baseUrl && token ? { baseUrl, token } : null;
}

/** Activity POSTs go out one at a time, in the order the stub emits them, as a real runtime's hooks run one after
 *  another: each is sent once the one before it has settled, and its 1.5 s bound starts when it's sent. Separate
 *  concurrent requests could reach the daemon out of order (a SessionStart landing after the turn's Stop), and a
 *  bound started before a long synchronous step (a compaction) could expire before the request was even sent.
 *  Fire-and-forget for the caller: it never blocks the script, and a failed POST doesn't stop the ones after it. */
export function orderedActivityPoster(url: string, token: string, fetchImpl: typeof fetch): (payload: Record<string, unknown>) => void {
  let previous: Promise<void> = Promise.resolve();
  return (payload) => {
    previous = previous.then(async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1500);
      try {
        await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch { /* best-effort: the next event still goes */ } finally { clearTimeout(timeout); }
    });
  };
}

/** The loud stderr line both the stub runner AND the shipped precompact hook emit when
 *  OPENRIG_TEST_CLOCK_NOW is active. A leaked test-clock var silently FREEZES production
 *  timestamps; this makes any leak visible in seat logs (safety, per review-r1's
 *  escalation). MUST stay byte-identical to the literal in precompact-hook.mjs. */
export const STUB_CLOCK_ANNOUNCEMENT = "OPENRIG_TEST_CLOCK_NOW active — timestamps are injected";

export async function runStubRunner(args: StubRunnerArgs): Promise<void> {
  // Discard input after the terminal echoes it, so repeated sends cannot fill its unread input queue.
  process.stdin.resume();
  // PRD §5 (no wall-clock in the stub's OWN behavior): the runner's own stamps honor
  // the same A3-R3 injectable clock the compaction assets use — OPENRIG_TEST_CLOCK_NOW
  // (an ISO instant) when set, real wall-clock otherwise (absent = production).
  const injectedClock = process.env.OPENRIG_TEST_CLOCK_NOW;
  if (typeof injectedClock === "string" && injectedClock.trim().length > 0) {
    // eslint-disable-next-line no-console
    console.error(STUB_CLOCK_ANNOUNCEMENT); // loud-on-active; absence stays silent (production)
  }
  const nowIso = () => {
    const injected = process.env.OPENRIG_TEST_CLOCK_NOW;
    return typeof injected === "string" && injected.trim().length > 0 ? injected : new Date().toISOString();
  };
  try {
    writeSidecar(args.cwd, { ready: true, launchId: args.launchId, updatedAt: nowIso() });
    // eslint-disable-next-line no-console
    console.log(`${STUB_RUNNER_READY_MARKER} session=${args.sessionName} posture=${args.posture}`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`${STUB_RUNNER_ERROR_MARKER} ${(err as Error).message}`);
    process.exitCode = 1;
    return;
  }

  // R1: LOAD the seat's behavior script (scenario-resolved in cwd, else the built-in
  // default) and EXECUTE its steps against the real IO seam. `emit compaction` fires
  // the exact shipped precompact seam (arch R3: TRIGGER, never fabricate). A broken
  // scenario script fails LOUDLY on the pane rather than silently no-opping.
  const openrigHome = resolveRunnerHome(process.env);
  // The stub compacts its OWN authored transcript (never a foreign one discovered
  // under ~/.claude/projects) — authored below from the resolved script.
  const transcriptPath = nodePath.join(args.cwd, ".openrig", "stub", "transcript.jsonl");
  const identity: StubActivityIdentity = { sessionName: args.sessionName, nodeId: process.env.OPENRIG_NODE_ID };
  const endpoint = resolveStubActivityEndpoint(process.env);
  const postInOrder = endpoint && typeof fetch === "function"
    ? orderedActivityPoster(new URL("/api/activity/hooks", endpoint.baseUrl).toString(), endpoint.token, fetch)
    : null;
  const io: StubRunnerIO = {
    // eslint-disable-next-line no-console
    mirrorLine: (line) => console.log(line),
    fireCompaction: () => fireCompaction({
      hookScriptPath: resolveStubHookScriptPath(),
      sessionName: args.sessionName,
      openrigHome,
      cwd: args.cwd,
      transcriptPath,
      injectClockNow: process.env.OPENRIG_TEST_CLOCK_NOW,
    }),
    fireRestore: () => fireRestore({
      bridgeScriptPath: resolveStubRestoreBridgePath(),
      sessionName: args.sessionName,
      // Same authored transcript the compaction seam recorded on the marker — the identity
      // the bridge's R5 premise gate matches to deliver (drive it through, never weaken it).
      transcriptPath,
      openrigHome,
      cwd: args.cwd,
      injectClockNow: process.env.OPENRIG_TEST_CLOCK_NOW,
    }),
    fireRefocus: () => fireRefocus(nodePath.resolve(import.meta.dirname, "../../assets/plugins/openrig-core/hooks/scripts/refocus.cjs"), args.cwd, process.env, args.launchId),
    postActivity: (payload) => postInOrder?.(payload),
    die: (code) => {
      // Record the honest exited sidecar so the daemon sees the seat die (never a stale
      // ready), print the EXIT marker, then terminate — no graceful idle, no Stop.
      try {
        writeSidecar(args.cwd, { ready: false, launchId: args.launchId, exited: { code, at: nowIso() }, updatedAt: nowIso() });
      } catch { /* best-effort on the way out */ }
      // eslint-disable-next-line no-console
      console.log(STUB_RUNNER_EXIT_MARKER);
      process.exit(code);
    },
    now: nowIso,
  };
  // SessionStart signals the seat came up (running); it precedes the turn's events.
  io.postActivity(stubActivityPayload(identity, "SessionStart", null, nowIso()));
  try {
    const script = resolveStubScript(args.cwd, {
      readFile: (p) => nodeFs.readFileSync(p, "utf-8"),
      exists: (p) => nodeFs.existsSync(p),
    });
    // Author the seat's own transcript BEFORE executing, so `emit compaction`
    // fires the real seam over the stub's scripted conversation, not a foreign one.
    nodeFs.mkdirSync(nodePath.dirname(transcriptPath), { recursive: true });
    nodeFs.writeFileSync(
      transcriptPath,
      buildStubTranscript(script, { sessionName: args.sessionName, cwd: args.cwd, sessionId: args.launchId }),
      "utf-8",
    );
    executeStubScript(script, io, identity);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`${STUB_RUNNER_ERROR_MARKER} script execution failed: ${(err as Error).message}`);
  }

  // Keep the Node event loop alive so the process IDLES as the pane's live
  // foreground process. The `await new Promise(()=>{})` below never resolves, but an
  // unresolved promise does NOT ref the loop — nor do signal listeners — so without a
  // ref'd handle the loop drains and the runner exits immediately after READY; the
  // daemon then sees the pane fall back to a shell and readiness fails (F1). This
  // timer never fires (its callback is a no-op); it exists only to ref the loop.
  const keepAlive = setInterval(() => { /* ref the event loop until termination */ }, 1 << 30);

  // Record an honest exit on termination so the daemon's readiness never
  // false-greens a stopped seat off a stale ready sidecar.
  const recordExit = (code: number | null) => {
    clearInterval(keepAlive);
    try {
      writeSidecar(args.cwd, { ready: false, launchId: args.launchId, exited: { code, at: nowIso() }, updatedAt: nowIso() });
    } catch { /* best-effort on the way out */ }
    // eslint-disable-next-line no-console
    console.log(STUB_RUNNER_EXIT_MARKER);
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => { recordExit(0); process.exit(0); });
  }

  // Idle as the pane's live foreground process (held open by `keepAlive` above).
  // Resolves only on termination.
  await new Promise<void>(() => { /* held open until a signal fires */ });
}

// ── Self-invocation guard (Pi precedent) — run ONLY as the process entry. ──
const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return process.platform === "win32"
      ? nodeFs.realpathSync.native(fileURLToPath(import.meta.url)) === nodeFs.realpathSync.native(entry)
      : import.meta.url === pathToFileURL(entry).href;
  } catch { return false; }
})();

if (invokedDirectly) {
  runStubRunner(parseStubRunnerArgs(process.argv.slice(2))).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`${STUB_RUNNER_ERROR_MARKER} ${(err as Error).message}`);
    process.exit(1);
  });
}
